/**
 * Runs the demo refresh on a throwaway database that has one row from a visitor
 * and one from another clinic in every table, then checks which rows are left.
 * A table added later is covered without touching this file.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { refreshDemo } from "./refresh-demo";
import * as schema from "./schema/index";
import { seedSampleClinic } from "./seed";

/**
 * Tables that hold nothing a visitor enters in the demo clinic. If a new table
 * fails this test, add it here only when that is true of it as well.
 */
const NOT_CLEARED = [
  "backup_runs",
  "community_checkins",
  "demo_accesses",
  "drug_interactions",
  "funnel_events",
  "growth_lead_emails",
  "growth_leads",
  "platform_email_identity",
  "platform_email_identity_aliases",
  "platform_email_preference_events",
  "platform_email_preferences",
  "practice_conversion_milestones",
  "practice_payment_accounts",
  "rate_limit_buckets",
  "sms_delivery_events",
  "telemetry_instances",
  "telemetry_settings",
  "verification_tokens",
];

const adminUrl = process.env.DATABASE_URL?.trim();
if (!adminUrl) throw new Error("DATABASE_URL is required");

const here = dirname(fileURLToPath(import.meta.url));
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const database = `openpims_refresh_demo_${suffix}`;
// The demo's tables belong to a limited role, not a superuser, so test as one.
const ownerRole = `openpims_refresh_owner_${suffix}`;
const ownerPassword = randomUUID();

const url = new URL(adminUrl);
url.pathname = `/${database}`;
const ownerUrl = new URL(url);
ownerUrl.username = ownerRole;
ownerUrl.password = ownerPassword;

const server = postgres(adminUrl, { max: 1 });
const clients: postgres.Sql[] = [];
function connect(to: URL): postgres.Sql {
  const client = postgres(to.href, { max: 1, onnotice: () => {} });
  clients.push(client);
  return client;
}

const visitor = randomUUID();
const otherClinic = randomUUID();

type Snapshot = Map<string, string[]>;

/** Every row of every table, as text. */
async function snapshot(sql: postgres.Sql): Promise<Snapshot> {
  const tables = await sql<{ name: string }[]>`
    select relname as name from pg_class
    where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1`;
  const rows: Snapshot = new Map();
  for (const { name } of tables) {
    const found = await sql.unsafe<{ row: string }[]>(
      `select to_jsonb(t)::text as row from "${name}" t order by 1`,
    );
    rows.set(name, found.map(({ row }) => row));
  }
  return rows;
}

const mentioning = (rows: Snapshot, id: string) =>
  [...rows].flatMap(([table, found]) =>
    found.filter((row) => row.includes(id)).map((row) => `${table} ${row}`),
  );

/** One row in every table. They all share an id, so the links between them hold. */
async function addRowToEveryTable(sql: postgres.Sql, practiceId: string, id: string) {
  const tables = await sql<
    { name: string; columns: { name: string; type: string; category: string }[] }[]
  >`
    select c.relname as name, json_agg(json_build_object(
      'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'category', t.typcategory
    )) as columns
    from pg_class c
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    join pg_type t on t.oid = a.atttypid
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
      and c.relname <> 'practices' and a.attgenerated = ''
      and (t.typname in ('uuid', 'text', 'varchar') or (a.attnotnull and not a.atthasdef))
    group by 1`;
  const enums = await sql<{ type: string; first: string }[]>`
    select format_type(enumtypid, null) as type, (array_agg(enumlabel order by enumsortorder))[1] as first
    from pg_enum group by enumtypid`;
  const value = (column: { name: string; type: string; category: string }) => {
    if (column.name === "practice_id") return practiceId;
    if (column.category === "E") return enums.find(({ type }) => type === column.type)!.first;
    if (column.category === "S" || column.type === "uuid") return id;
    return { N: "1", D: "now", B: "false", I: "127.0.0.1" }[column.category] ?? "{}";
  };
  for (const { name, columns } of tables) {
    await sql.unsafe(`insert into "${name}" (${columns.map((c) => `"${c.name}"`).join(", ")})
      values (${columns.map((c) => `'${value(c)}'::${c.type}`).join(", ")}) on conflict do nothing`);
  }
}

try {
  await server.unsafe(`create role "${ownerRole}" login password '${ownerPassword}'`);
  await server.unsafe(`create database "${database}" owner "${ownerRole}"`);
  const admin = connect(url);
  const owner = connect(ownerUrl);
  const db = drizzle(owner, { schema });
  const report = console.log;
  console.log = () => {}; // the seed describes everything it makes

  await migrate(db, { migrationsFolder: join(here, "drizzle") });
  await owner.unsafe(readFileSync(join(here, "rls", "enable-rls.sql"), "utf8")).simple();
  await seedSampleClinic(db);
  const [clinic] = await admin<{ id: string; created_at: Date }[]>`select id, created_at from practices`;
  assert(clinic);
  const staff = await admin`select id, email, role, name from users order by email`;
  const [location] = await admin`select id from locations`;

  // What visitors and another clinic leave behind. The rows only have to exist,
  // so skip the rules about what may be written.
  const checks = await admin<{ drop: string }[]>`
    select format('alter table %s drop constraint %I', conrelid::regclass, conname) as drop
    from pg_constraint where contype = 'c' and connamespace = 'public'::regnamespace`;
  for (const { drop } of checks) await admin.unsafe(drop);
  await admin`set session_replication_role = replica`;
  await admin`insert into practices (id, name) values (${otherClinic}, 'Another Clinic')`;
  await addRowToEveryTable(admin, clinic.id, visitor);
  await addRowToEveryTable(admin, otherClinic, otherClinic);
  await admin`update practices set name = 'Renamed by a visitor', logo_url = 'visitor.png',
    settings = '{"brandColor": "red"}' where id = ${clinic.id}`;
  await admin`update users set name = 'Renamed', role = 'viewer', deleted_at = now(), session_version = 7
    where email = 'admin@neighborhoodvet.example.com'`;
  await admin`update locations set name = 'Renamed', is_primary = false where id = ${location!.id}`;
  await admin`set session_replication_role = origin`;

  const before = await snapshot(admin);
  const visitorRows = mentioning(before, visitor).length;
  assert(visitorRows > 100, `only ${visitorRows} tables got a visitor's row`);

  // A rehearsal goes through every step and changes nothing.
  await refreshDemo(db, { apply: false });
  assert.deepEqual(await snapshot(admin), before, "a rehearsal changed something");

  // Twice, because the second night starts from what the first one left.
  for (const night of ["first", "second"]) {
    await refreshDemo(db, { apply: true });
    const after = await snapshot(admin);

    const kept = new Set(mentioning(after, visitor).map((row) => row.split(" ")[0]));
    assert.deepEqual([...kept].sort(), NOT_CLEARED, `${night} night: tables with a visitor's row`);
    for (const table of NOT_CLEARED) {
      assert.deepEqual(after.get(table), before.get(table), `${night} night: ${table} changed`);
    }
    assert.deepEqual(
      mentioning(after, otherClinic),
      mentioning(before, otherClinic),
      `${night} night: another clinic's rows changed`,
    );

    // Same clinic, location, and staff, so open sessions keep working.
    const [restored] = await admin`select * from practices where id = ${clinic.id}`;
    assert.equal(restored!.name, "Neighborhood Veterinary");
    assert.equal(restored!.logo_url, null);
    assert.deepEqual(Object.keys(restored!.settings).sort(), ["onboardingCompletedAt", "onboardingState"]);
    assert.deepEqual(restored!.created_at, clinic.created_at);
    assert.deepEqual(
      [...(await admin`select id, email, role, name from users
        where practice_id = ${clinic.id} and deleted_at is null order by email`)],
      [...staff],
    );
    const [session] = await admin`select session_version from users
      where email = 'admin@neighborhoodvet.example.com'`;
    assert.equal(session!.session_version, 7);
    assert.deepEqual(
      [...(await admin`select id, name, is_primary from locations where practice_id = ${clinic.id}`)],
      [{ id: location!.id, name: "Main Clinic", is_primary: true }],
    );
    const [size] = await admin`select
      (select count(*)::int from clients where practice_id = ${clinic.id}) as clients,
      (select count(*)::int from patients where practice_id = ${clinic.id}) as patients`;
    assert.deepEqual({ ...size }, { clients: 25, patients: 40 });

    // A visitor finds visits on whichever day they look, and patients in today.
    const visits = await admin<{ start_time: Date; status: string }[]>`
      select start_time, status from appointments where practice_id = ${clinic.id}`;
    for (let day = -7; day <= 7; day += 1) {
      const date = new Date();
      date.setDate(date.getDate() + day);
      assert(
        visits.some((visit) => visit.start_time.toDateString() === date.toDateString()),
        `${night} night: no visits ${day} days from today`,
      );
    }
    assert.equal(visits.filter(({ status }) => ["checked_in", "in_exam"].includes(status)).length, 6);

    const [rules] = await admin`select count(*)::int as off from pg_trigger
      where not tgisinternal and tgenabled <> 'O'`;
    assert.equal(rules!.off, 0, `${night} night: a protection rule stayed off`);
  }

  // Anything that isn't clearly the one demo clinic is refused, untouched.
  const refreshed = await snapshot(admin);
  await admin`update practices set stripe_customer_id = 'cus_test' where id = ${clinic.id}`;
  await assert.rejects(refreshDemo(db, { apply: true }), /has a subscription/);
  await admin`update practices set stripe_customer_id = null where id = ${clinic.id}`;
  await admin`update users set email = 'someone@neighborhoodvet.example.com' where id = ${otherClinic}`;
  await assert.rejects(refreshDemo(db, { apply: true }), /found 2/);
  await admin`update users set email = ${otherClinic} where id = ${otherClinic}`;
  assert.deepEqual(await snapshot(admin), refreshed, "a refused refresh changed something");

  report(`Demo refresh passed: a visitor's rows are gone from ${visitorRows - NOT_CLEARED.length} tables,
and another clinic's rows are untouched.`);
} finally {
  for (const client of clients) await client.end();
  await server.unsafe(`drop database if exists "${database}" with (force)`);
  await server.unsafe(`drop role if exists "${ownerRole}"`);
  await server.end();
}
