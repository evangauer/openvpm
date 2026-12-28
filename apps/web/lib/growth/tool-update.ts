import { sql } from "drizzle-orm";
import { db, type Database } from "@openpims/db/client";
import { rowsFromExecute } from "@/lib/db/execute-rows";
import { sendToolUpdateEmail } from "@/lib/email";
import { withSystem } from "@/lib/tenant-db";
import { sendLeadEmail } from "./lead-email";
import { normalizeLeadEmail, requestUpdates } from "./leads";

/**
 * News of a new tool, once, to people who left their email on the website to
 * hear about them. It starts going out at TOOL_UPDATE_AT; blank keeps it off.
 * TOOL_UPDATE_PREVIEW_TO gets it straight away, to check in a real inbox first.
 */
export const TOOL_UPDATE_AT_ENV = "TOOL_UPDATE_AT";
export const TOOL_UPDATE_PREVIEW_TO_ENV = "TOOL_UPDATE_PREVIEW_TO";

/**
 * The tool the email is about. For the next one, write a new email and change
 * this name, so people who got this email can get that one too.
 */
const TOOL = "visit-forms";
const SEQUENCE = "tool-update";
const DEDUPE_BASE = `lead:${SEQUENCE}:${TOOL}:`;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Time for a long list, or a failed send, to catch up. Nothing goes out later. */
const SEND_WINDOW_DAYS = 14;
/** Email providers can cap an account's daily sends, and password resets need room too. */
const DAILY_LIMIT = 40;
/** A short pause between sends, to stay under the provider's rate limit. */
const SEND_GAP_MS = 600;

export function toolUpdateAt(): Date | null {
  const at = new Date(process.env[TOOL_UPDATE_AT_ENV]?.trim() ?? "");
  return Number.isNaN(at.getTime()) ? null : at;
}

function previewAddress(): string | null {
  return (
    normalizeLeadEmail(process.env[TOOL_UPDATE_PREVIEW_TO_ENV] ?? "") || null
  );
}

interface Person {
  leadId: string;
  email: string;
  hasAccount: boolean;
}

/**
 * People who asked before the email's date and haven't had it, or one of them
 * to check again. Asking after the date means waiting for the next tool.
 */
async function peopleWaiting(
  tx: Database,
  at: Date,
  previewTo: string | null,
  leadId?: string,
): Promise<Person[]> {
  return rowsFromExecute<Person>(
    await tx.execute(sql`
      select l.id as "leadId", l.email,
        exists (
          select 1 from users u
          where lower(u.email) = l.email and u.deleted_at is null
        ) as "hasAccount"
      from growth_leads l
      where l.deleted_at is null
        and l.paused_at is null
        and l.updates_requested_at is not null
        and (
          l.updates_requested_at < ${at.toISOString()}::timestamptz
          or l.email = ${previewTo}
        )
        and not exists (
          select 1 from growth_lead_emails e
          where e.dedupe_key = ${DEDUPE_BASE} || l.id::text
            and e.status <> 'pending'
        )
        ${leadId ? sql`and l.id = ${leadId}::uuid` : sql``}
      order by l.updates_requested_at, l.id
    `),
  );
}

async function emailsSent(now: Date) {
  const dayAgo = new Date(now.getTime() - DAY_MS).toISOString();
  const [row] = rowsFromExecute<{ total: number; lastDay: number }>(
    await withSystem(db, (tx) =>
      tx.execute(sql`
        select count(*)::int as "total",
          count(*) filter (where created_at > ${dayAgo}::timestamptz)::int
            as "lastDay"
        from growth_lead_emails
        where dedupe_key like ${`${DEDUPE_BASE}%`} and status = 'sent'
      `),
    ),
  );
  return row ?? { total: 0, lastDay: 0 };
}

export async function sendToolUpdates(now: Date, dailyLimit = DAILY_LIMIT) {
  const tally = { due: 0, sent: 0, deduped: 0, suppressed: 0, failed: 0 };
  const at = toolUpdateAt();
  if (!at) return tally;

  const previewTo = previewAddress();
  if (previewTo) {
    await withSystem(db, (tx) =>
      requestUpdates(tx, {
        email: previewTo,
        anonymousId: null,
        disclosureVersion: "tool-updates-v1",
        requestedAt: now,
      }),
    );
  }

  const age = now.getTime() - at.getTime();
  const open = age >= 0 && age < SEND_WINDOW_DAYS * DAY_MS;
  // A clinic with an account already has the tool, and gets its own emails.
  const isDue = (person: Person) =>
    person.email === previewTo || (open && !person.hasAccount);

  const people = await withSystem(db, (tx) => peopleWaiting(tx, at, previewTo));
  const due = people.filter(isDue);
  tally.due = due.length;
  const before = await emailsSent(now);
  const room = dailyLimit - before.lastDay;

  for (const [index, person] of due.entries()) {
    // Only real attempts count, so people who opted out never hold up the rest.
    if (tally.sent + tally.failed >= room) break;
    if (index > 0) {
      await new Promise((resolve) => setTimeout(resolve, SEND_GAP_MS));
    }
    const dedupeKey = `${DEDUPE_BASE}${person.leadId}`;
    const outcome = await sendLeadEmail({
      leadId: person.leadId,
      to: person.email,
      sequence: SEQUENCE,
      step: 1,
      dedupeKey,
      stillEligible: async (tx) => {
        const [current] = await peopleWaiting(tx, at, previewTo, person.leadId);
        return !!current && isDue(current);
      },
      send: () =>
        sendToolUpdateEmail({ to: person.email, idempotencyKey: dedupeKey }),
    });
    if (outcome.sent) tally.sent++;
    else if (outcome.suppressed) tally.suppressed++;
    else if (outcome.deduped) tally.deduped++;
    else tally.failed++;
  }

  // Counts only, so the plan and the result can be read from the logs.
  console.info(
    "[tool-update]",
    JSON.stringify({
      tool: TOOL,
      at: at.toISOString(),
      waiting: people.filter((person) => !person.hasAccount).length,
      haveAccount: people.filter((person) => person.hasAccount).length,
      thisRun: tally,
      sentSoFar: before.total + tally.sent,
    }),
  );
  return tally;
}
