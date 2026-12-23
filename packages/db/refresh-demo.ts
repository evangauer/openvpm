/**
 * Puts a public demo back to the sample clinic `pnpm db:seed` makes: everything
 * visitors entered is deleted for good, and the schedule is filled in again
 * around today.
 *
 *   pnpm db:refresh-demo            rehearse: run every step, then undo it all
 *   pnpm db:refresh-demo --apply    keep the result
 *
 * It touches only the clinic whose staff use the sample's reserved
 * @neighborhoodvet.example.com addresses, in one transaction, so a failure
 * leaves the demo as it was. GitHub shows the log of a public repository to
 * everyone: print counts, never anything a visitor typed.
 */
import { config } from "dotenv";
config({ path: "../../.env" });
import { realpathSync } from "fs";
import { setTimeout as wait } from "timers/promises";
import { fileURLToPath } from "url";
import { sql, TransactionRollbackError } from "drizzle-orm";
import { db as defaultDb, type Database } from "./client";
import { seedSampleClinic } from "./seed";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
/** For each table, the SQL condition that picks one clinic's rows. */
type ClinicRows = Map<string, (row: string) => string>;

const SAMPLE_STAFF = "%@neighborhoodvet.example.com";

/** Not typed by visitors, and nothing the sample data could bring back. */
const KEPT_TABLES = new Set([
  "demo_accesses",
  "funnel_events",
  "practice_conversion_milestones",
  "practice_payment_accounts",
]);

/** A lock we gave up waiting for, a deadlock, or a visitor's row landing midway. */
const TRY_AGAIN = new Set(["55P03", "40P01", "23503"]);
const ATTEMPTS = 5;
const RETRY_AFTER_MS = 15_000;

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Asks the database itself which tables hold clinic data, so a table added
 * later is cleared too. Detail tables such as invoice lines and sign-in tokens
 * have no clinic column: their rows belong to the clinic of the row they link to.
 */
async function findClinicRows(tx: Transaction, practiceId: string): Promise<ClinicRows> {
  const tables = await tx.execute<{ name: string; has_clinic: boolean }>(sql`
    select c.relname as name, a.attname is not null as has_clinic
    from pg_class c
    left join pg_attribute a
      on a.attrelid = c.oid and a.attname = 'practice_id' and not a.attisdropped
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
      and c.relname <> 'practices'
    order by 1`);
  const links = await tx.execute<{
    child: string;
    parent: string;
    columns: [child: string, parent: string][];
  }>(sql`
    select child.relname as child, parent.relname as parent, (
      select json_agg(json_build_array(c.attname, p.attname))
      from unnest(l.conkey, l.confkey) as pair(child_column, parent_column)
      join pg_attribute c on c.attrelid = l.conrelid and c.attnum = pair.child_column
      join pg_attribute p on p.attrelid = l.confrelid and p.attnum = pair.parent_column
    ) as columns
    from pg_constraint l
    join pg_class child on child.oid = l.conrelid
    join pg_class parent on parent.oid = l.confrelid
    where l.contype = 'f' and l.connamespace = 'public'::regnamespace
    order by 1, 2, l.conname`);

  const clinicRows: ClinicRows = new Map();
  const candidates = tables.filter(({ name }) => !KEPT_TABLES.has(name));
  for (const { name, has_clinic } of candidates) {
    if (has_clinic) clinicRows.set(name, (row) => `${row}.practice_id = '${practiceId}'`);
  }
  let known: number;
  do {
    known = clinicRows.size;
    const parents: ClinicRows = new Map(clinicRows);
    for (const { name } of candidates) {
      const up = links.filter((link) => link.child === name && parents.has(link.parent));
      if (parents.has(name) || up.length === 0) continue;
      clinicRows.set(name, (row) => {
        const linked = up.map(({ parent, columns }, i) => {
          const above = `${row}_${i}`;
          const match = columns.map(
            ([own, theirs]) => `${above}.${quote(theirs)} = ${row}.${quote(own)}`,
          );
          return `exists (select 1 from ${quote(parent)} ${above}
            where ${match.join(" and ")} and ${parents.get(parent)!(above)})`;
        });
        return `(${linked.join(" or ")})`;
      });
    }
  } while (clinicRows.size > known);
  return clinicRows;
}

async function countRows(tx: Transaction, clinicRows: ClinicRows): Promise<Map<string, number>> {
  const counts = await tx.execute<{ name: string; rows: number }>(
    sql.raw(
      [...clinicRows]
        .map(
          ([name, mine]) =>
            `select '${name}' as name, count(*)::int as rows from ${quote(name)} r where ${mine("r")}`,
        )
        .join(" union all "),
    ),
  );
  return new Map(counts.filter(({ rows }) => rows > 0).map(({ name, rows }) => [name, rows]));
}

async function emptyClinic(tx: Transaction, practiceId: string): Promise<Map<string, number>> {
  const clinicRows = await findClinicRows(tx, practiceId);
  // Staff and locations are filled in again under the same ids.
  const cleared: ClinicRows = new Map(clinicRows);
  cleared.delete("users");
  cleared.delete("locations");
  const removed = await countRows(tx, cleared);
  if (removed.size === 0) return removed;

  // Records such as signed notes and ledgers refuse to be deleted. Pause those
  // rules inside this transaction only; undoing it brings them back as well.
  const rules = (
    await tx.execute<{ table_name: string; rule: string }>(sql`
      select c.relname as table_name, t.tgname as rule
      from pg_trigger t join pg_class c on c.oid = t.tgrelid
      where c.relnamespace = 'public'::regnamespace and not t.tgisinternal
        and t.tgenabled = 'O' and t.tgtype & 8 <> 0 -- active, and fires on delete
      order by 1, 2`)
  ).filter((rule) => removed.has(rule.table_name));
  const switchRules = (action: "disable" | "enable") =>
    tx.execute(
      sql.raw(`do $$ begin
        ${rules.map((r) => `alter table ${quote(r.table_name)} ${action} trigger ${quote(r.rule)};`).join("\n")}
      end $$`),
    );

  await switchRules("disable");
  // One statement, because links between tables are checked when it ends. The
  // order the tables are cleared in then doesn't matter.
  const deletes = [...removed.keys()].map(
    (name, i) => `d${i} as (delete from ${quote(name)} r where ${cleared.get(name)!("r")})`,
  );
  await tx.execute(sql.raw(`with ${deletes.join(",\n")} select 1`));
  await tx.execute(sql`set constraints all immediate`);
  await switchRules("enable");

  const left = await countRows(tx, cleared);
  if (left.size > 0) throw new Error(`Rows were left behind in ${[...left.keys()].join(", ")}.`);
  return removed;
}

async function refresh(tx: Transaction) {
  await tx.execute(sql`set local lock_timeout = '10s'`);
  await tx.execute(sql`set local statement_timeout = '60s'`);

  // Holding the clinic's row makes anything visitors save now wait its turn.
  const clinics = await tx.execute<{ id: string; pays: boolean }>(sql`
    select id, stripe_customer_id is not null or stripe_subscription_id is not null as pays
    from practices
    where id in (select practice_id from users where email like ${SAMPLE_STAFF})
    for update`);
  const [clinic] = clinics;
  if (!clinic || clinics.length > 1) {
    throw new Error(`Expected one sample clinic in this database and found ${clinics.length}.`);
  }
  if (clinic.pays) throw new Error("The sample clinic has a subscription, so this is not a demo.");

  const staff = await tx.execute<{ id: string; email: string }>(sql`
    select id, email from users where practice_id = ${clinic.id} and email like ${SAMPLE_STAFF}`);
  const [firstLocation] = await tx.execute<{ id: string }>(sql`
    select id from locations where practice_id = ${clinic.id} order by created_at, id limit 1`);

  const removed = await emptyClinic(tx, clinic.id);
  const sample = await seedSampleClinic(tx, {
    existing: {
      practiceId: clinic.id,
      locationId: firstLocation?.id,
      userIdByEmail: new Map(staff.map(({ id, email }) => [email, id])),
    },
    everyDay: true,
    dayProgressHour: 11,
  });
  const extraStaff = await tx.execute(sql`
    delete from users where practice_id = ${clinic.id} and id not in ${sample.userIds} returning 1`);
  const extraLocations = await tx.execute(sql`
    delete from locations where practice_id = ${clinic.id} and id <> ${sample.locationId} returning 1`);
  return removed.set("users", extraStaff.length).set("locations", extraLocations.length);
}

type DatabaseError = Error & {
  code?: string;
  table_name?: string;
  constraint_name?: string;
};

/** The database's own error, without the query and values wrapped around it. */
function rootError(error: unknown): DatabaseError {
  let root = error;
  while (root instanceof Error && root.cause) root = root.cause;
  return root instanceof Error ? root : new Error(String(root));
}

/** Returns how many rows were removed from each table. */
export async function refreshDemo(
  db: Database,
  { apply }: { apply: boolean },
): Promise<Map<string, number>> {
  let removed = new Map<string, number>();
  for (let attempt = 1; ; attempt += 1) {
    try {
      await db.transaction(async (tx) => {
        removed = await refresh(tx);
        if (!apply) tx.rollback();
      });
      return removed;
    } catch (error) {
      if (error instanceof TransactionRollbackError) return removed;
      const { code = "" } = rootError(error);
      if (!TRY_AGAIN.has(code) || attempt === ATTEMPTS) throw error;
      console.log(`The demo was busy (${code}). Trying again.`);
      await wait(RETRY_AFTER_MS);
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const apply = process.argv.includes("--apply");
  refreshDemo(defaultDb, { apply })
    .then((removed) => {
      const total = [...removed.values()].reduce((sum, rows) => sum + rows, 0);
      console.log(`Rows removed before filling in the sample again: ${total}`);
      for (const [table, rows] of removed) if (rows) console.log(`  ${table}: ${rows}`);
      console.log(
        apply
          ? "\nThe demo is back to the sample clinic."
          : "\nRehearsal only: every change was undone. Add --apply to keep the result.",
      );
      process.exit(0);
    })
    .catch((error) => {
      const { message, code, table_name, constraint_name } = rootError(error);
      console.error("The demo was left as it was:", message);
      if (code) console.error({ code, table_name, constraint_name });
      process.exit(1);
    });
}
