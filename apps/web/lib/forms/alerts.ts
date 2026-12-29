import { and, eq, isNull } from "drizzle-orm";
import { formSubmissions, practices } from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { appBaseUrl } from "@/lib/app-url";
import { runWithoutWaiting } from "@/lib/after-response";
import { mailableName } from "@/lib/email-html";
import { sendFormAlertEmail } from "@/lib/email";
import { rateLimit } from "@/lib/rate-limit";
import { withSystem } from "@/lib/tenant-db";
import { isValidEmail } from "@/lib/utils";

/**
 * Email the clinic when an owner sends a form online, so a form sent on a
 * weekend isn't left unseen until someone opens Forms. The email says which
 * form arrived and links to it; the answers stay in OpenVPM.
 */

/** The key in `practices.settings`. Absent means on. */
export const FORM_ALERTS_SETTING = "formAlertEmails";

/**
 * At most 10 alert emails per clinic per hour. A busy morning stays well under
 * it (and each email is still useful), while a bot or a form shared somewhere
 * unexpected can't fill the clinic's mailbox: past the limit the clinic stops
 * getting one email per form until the hour is up, and the inbox still has
 * every submission. The window is fixed, so emails resume on their own once
 * it quiets down, and the last email before the pause says so.
 */
export const FORM_ALERT_LIMIT = { limit: 10, windowMs: 60 * 60 * 1000 };

export function formAlertsEnabled(settings: unknown): boolean {
  if (!settings || typeof settings !== "object") return true;
  return (settings as Record<string, unknown>)[FORM_ALERTS_SETTING] !== false;
}

export type FormAlertSkip = "not_online" | "turned_off" | "no_address" | "recovery_hold";

/**
 * Whether a saved submission should email the clinic, and to whom. Only forms
 * owners send online alert: booking requests already reach the communications
 * inbox, and staff add paper forms themselves.
 */
export function formAlertRecipient(input: {
  source: string;
  settings: unknown;
  email: string | null;
  recoveryHold: boolean;
}): { send: true; to: string } | { send: false; reason: FormAlertSkip } {
  if (input.source !== "link") return { send: false, reason: "not_online" };
  if (input.recoveryHold) return { send: false, reason: "recovery_hold" };
  if (!formAlertsEnabled(input.settings)) return { send: false, reason: "turned_off" };
  const to = input.email?.trim() ?? "";
  if (!to || !isValidEmail(to)) return { send: false, reason: "no_address" };
  return { send: true, to };
}

export interface FormAlertContent {
  subject: string;
  /** Plain paragraphs, already worded for the clinic. */
  paragraphs: string[];
  buttonLabel: string;
  url: string;
  footnote: string;
}

function formatWhen(when: Date, timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  };
  try {
    return new Intl.DateTimeFormat("en-US", { ...options, timeZone }).format(when);
  } catch {
    return new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(when);
  }
}

/**
 * The alert itself. It takes only the form's name, when it arrived and where
 * to open it: no answers, owner or pet details ever reach the email.
 */
export function formAlertContent(input: {
  submission: { id: string; formName: string; submittedAt: Date };
  timeZone: string;
  baseUrl: string;
  /** This is the last alert before the hourly limit pauses them. */
  lastBeforePause?: boolean;
}): FormAlertContent {
  const { id, submittedAt } = input.submission;
  // The clinic's address may not be confirmed yet, so this can reach a stranger.
  const formName = mailableName(input.submission.formName, "");
  const paragraphs = [
    `An owner sent ${formName ? `“${formName}”` : "a form"} online on ${formatWhen(submittedAt, input.timeZone)}.`,
    "It's waiting in Forms → Inbox until someone files it to a client.",
  ];
  if (input.lastBeforePause)
    paragraphs.push(
      "Several forms have come in this hour, so we'll hold these emails until it quiets down. Every form still arrives in the inbox.",
    );
  return {
    subject: formName ? `New form: ${formName}` : "New form",
    paragraphs,
    buttonLabel: "Open the form",
    url: `${input.baseUrl}/forms/submissions/${id}`,
    footnote:
      "Answers stay in OpenVPM and aren't included in email. Administrators can turn these emails off in Forms → Your forms.",
  };
}

export type FormAlertOutcome = "sent" | "failed" | "throttled" | "not_found" | FormAlertSkip;

/** Email the clinic about one saved submission, if it should be. Never throws for a skip. */
export async function sendFormAlert(
  db: Database,
  input: { practiceId: string; submissionId: string },
): Promise<FormAlertOutcome> {
  const [found] = await withSystem(db, (tx) =>
    tx
      .select({
        submission: {
          id: formSubmissions.id,
          formName: formSubmissions.formName,
          source: formSubmissions.source,
          submittedAt: formSubmissions.submittedAt,
        },
        practice: {
          name: practices.name,
          email: practices.email,
          timezone: practices.timezone,
          settings: practices.settings,
          recoveryHold: practices.recoveryHold,
        },
      })
      .from(formSubmissions)
      .innerJoin(practices, and(eq(practices.id, formSubmissions.practiceId), isNull(practices.deletedAt)))
      .where(
        and(
          eq(formSubmissions.id, input.submissionId),
          eq(formSubmissions.practiceId, input.practiceId),
          isNull(formSubmissions.deletedAt),
        ),
      )
      .limit(1),
  );
  if (!found) return "not_found";
  const recipient = formAlertRecipient({
    source: found.submission.source,
    settings: found.practice.settings,
    email: found.practice.email,
    recoveryHold: found.practice.recoveryHold,
  });
  if (!recipient.send) return recipient.reason;

  // Counted only for alerts that would go out, so a clinic with alerts off
  // or without an address never uses up its allowance.
  const throttle = await rateLimit({ key: `forms-alert:practice:${input.practiceId}`, ...FORM_ALERT_LIMIT });
  if (!throttle.success) return "throttled";

  const content = formAlertContent({
    submission: found.submission,
    timeZone: found.practice.timezone,
    baseUrl: appBaseUrl(),
    lastBeforePause: throttle.remaining === 0,
  });
  const result = await sendFormAlertEmail({
    to: recipient.to,
    practiceName: found.practice.name,
    content,
    // The provider drops a repeat of the same submission's alert.
    idempotencyKey: `form-alert:${found.submission.id}`,
  });
  return result.success ? "sent" : "failed";
}

/**
 * Called once the owner's send has committed. The owner doesn't wait for the
 * email, and it goes out even if they close the page right away. A failure is
 * logged without details; it never reaches the owner or undoes their send.
 */
export function queueFormAlert(db: Database, input: { practiceId: string; submissionId: string }): void {
  runWithoutWaiting("forms-alert", async () => {
    const outcome = await sendFormAlert(db, input);
    if (outcome === "failed") console.error("[forms-alert] email not sent");
  });
}
