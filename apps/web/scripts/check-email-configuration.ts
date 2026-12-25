import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import postgres from "postgres";
import { emailPreferenceIdentityKeyFingerprint } from "../lib/email-preferences";

const help = `Run from apps/web with DIAGNOSE_DATABASE_URL set to the database being checked.
pnpm email-identity:diagnose --candidate FIRST_CONFIG --candidate SECOND_CONFIG
Supply names of environment variables containing known deployment keys.
The report identifies matches by position, starting at 1. No changes are made.`;

type Inventory = {
  currentKey: string | null;
  previousKey: string | null;
  rotating: boolean;
  preferences: number;
  optOuts: number;
  archived: number;
  events: number;
  aliases: number;
  unrelatedPreferences: number;
  unrelatedEvents: number;
  unrelatedAliases: number;
};

export function readDeploymentKeys(names: string[], env: NodeJS.Dict<string>) {
  if (!names.length || new Set(names).size !== names.length) {
    throw new Error("Provide distinct configuration names.");
  }
  return names.map((name) => {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || name === "DIAGNOSE_DATABASE_URL") {
      throw new Error("Expected an environment variable name.");
    }
    // Passing undefined to the application helper would read the runtime key.
    const value = env[name];
    const key =
      value && emailPreferenceIdentityKeyFingerprint({ identitySecret: value });
    if (!key) throw new Error("Missing or invalid configuration.");
    return key;
  });
}

export function summarizeConfiguration(data: Inventory, keys: string[]) {
  const { currentKey, previousKey, rotating } = data;
  // Allowlist report fields so future query columns cannot leak into output.
  const counts = {
    preferences: data.preferences,
    optOuts: data.optOuts,
    archived: data.archived,
    events: data.events,
    aliases: data.aliases,
    unrelatedPreferences: data.unrelatedPreferences,
    unrelatedEvents: data.unrelatedEvents,
    unrelatedAliases: data.unrelatedAliases,
  };
  const matches = (key: string | null) =>
    keys.flatMap((value, i) => (value === key ? [i + 1] : []));
  const currentMatches = matches(currentKey);
  const previousMatches = matches(previousKey);
  const hasHistory =
    counts.preferences + counts.archived + counts.events + counts.aliases > 0;
  const needsReview =
    counts.unrelatedPreferences > 0 ||
    counts.unrelatedEvents > 0 ||
    counts.unrelatedAliases > 0 ||
    counts.optOuts > counts.preferences ||
    rotating !== Boolean(previousKey) ||
    (previousKey !== null && previousKey === currentKey) ||
    (!currentKey && (hasHistory || previousKey !== null));

  function outcome() {
    if (needsReview) return "review_required";
    if (!currentKey) return "registry_empty";
    if (rotating) return "rotation_in_progress";
    if (currentMatches.length) return "candidate_matches";
    return hasHistory ? "no_match_with_history" : "no_match_no_history";
  }

  return { outcome: outcome(), currentMatches, previousMatches, counts };
}

// Use a dedicated connection. Neither the application bootstrap nor its
// first-use registration path may run during an inspection.
async function inspect(url: string): Promise<Inventory | null> {
  const db = postgres(url, {
    max: 1,
    prepare: false,
    connect_timeout: 10,
    onnotice: () => {},
  });
  try {
    return await db.begin(
      "isolation level repeatable read read only",
      async (transaction) => {
        // TransactionSql omits the tagged-template signature in postgres-js.
        const query = transaction as unknown as postgres.Sql;
        const [scope] = await query<{ complete: boolean }[]>`
        select not (
          pg_catalog.row_security_active('public.platform_email_preferences')
          or pg_catalog.row_security_active('public.platform_email_identity_aliases')
          or pg_catalog.row_security_active('public.platform_email_identity')
          or pg_catalog.row_security_active('public.platform_email_preference_events')
        ) as complete`;
        if (scope?.complete !== true) return null;

        // Aggregate in PostgreSQL. No recipient hashes or addresses leave the database.
        // The left join keeps all counts available even when slot 1 is absent.
        const [row] = await query<Inventory[]>`
        select r.identity_key_fingerprint as "currentKey",
               r.previous_identity_key_fingerprint as "previousKey",
               r.rotation_started_at is not null as rotating,
               prefs.*, history.*, links.*
          from (values (1)) as slot(key_slot)
          left join public.platform_email_identity r using (key_slot)
          cross join lateral (
            select count(*) filter (where deleted_at is null)::int as preferences,
                   count(*) filter (where deleted_at is null and not marketing_enabled)::int as "optOuts",
                   count(*) filter (where deleted_at is not null)::int as archived,
                   count(*) filter (where
                     p.identity_key_fingerprint is distinct from r.identity_key_fingerprint and
                     p.identity_key_fingerprint is distinct from r.previous_identity_key_fingerprint
                   )::int as "unrelatedPreferences"
              from public.platform_email_preferences p
          ) prefs
          cross join lateral (
            select count(*)::int as events,
                   count(*) filter (where
                     e.identity_key_fingerprint is distinct from r.identity_key_fingerprint and
                     e.identity_key_fingerprint is distinct from r.previous_identity_key_fingerprint
                   )::int as "unrelatedEvents"
              from public.platform_email_preference_events e
          ) history
          cross join lateral (
            select count(*)::int as aliases,
                   count(*) filter (where
                     a.current_identity_key_fingerprint is distinct from r.identity_key_fingerprint or
                     a.previous_identity_key_fingerprint is distinct from r.previous_identity_key_fingerprint
                   )::int as "unrelatedAliases"
              from public.platform_email_identity_aliases a
          ) links`;
        return row ?? null;
      },
    );
  } finally {
    await db.end({ timeout: 3 });
  }
}

export async function checkConfiguration(
  args: string[],
  env: NodeJS.Dict<string>,
) {
  const { values } = parseArgs({
    args,
    options: {
      candidate: { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  const keys = readDeploymentKeys(values.candidate ?? [], env);
  const url = env.DIAGNOSE_DATABASE_URL;
  if (!url || !new URL(url).hostname || !/^postgres(ql)?:\/\//.test(url)) {
    throw new Error("An explicit database connection is required.");
  }
  const inventory = await inspect(url);
  if (!inventory) {
    console.error(
      "No report. Full visibility of email preferences could not be established.",
    );
    return 1;
  }
  const report = summarizeConfiguration(inventory, keys);
  console.log(JSON.stringify(report, null, 2));
  return report.outcome === "candidate_matches" ? 0 : 2;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  checkConfiguration(process.argv.slice(2), process.env).then(
    (status) => {
      process.exitCode = status;
    },
    () => {
      // Never forward parser or database errors. They can contain operator input.
      console.error(
        "No report. Check the database connection, permissions and candidate names.",
      );
      process.exitCode = 1;
    },
  );
}
