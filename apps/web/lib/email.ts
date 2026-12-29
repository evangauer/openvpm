import { Resend } from "resend";
import {
  openvpmBrand,
  renderWelcomeEmail,
  renderNewsletterEmail,
  renderSetupRecoveryEmail,
  renderTrialEndingEmail,
  renderPaymentReceiptEmail,
  renderFirstMonthRenewalEmail,
  renderPaymentFailedEmail,
  renderFirstClinicWinEmail,
  renderCheckoutRecoveryEmail,
  renderDemoFollowupEmail,
  renderTeamInviteEmail,
  renderTrialWinbackEmail,
  renderComebackOfferEmail,
  renderAdoptionEmail,
  renderNpsSurveyEmail,
  renderBuildFollowupEmail,
  renderToolUpdateEmail,
  type AdoptionTip,
  type ComebackOfferAudience,
  type TrialUsage,
} from "@openpims/email";
import { greetingName } from "@/lib/account-name";
import { emailHtml, mailableName, type EmailHtml } from "@/lib/email-html";
import {
  createEmailPreferenceLinks,
  emailPreferenceRecipientHash,
} from "@/lib/email-preferences";
import type { RenewalTerms } from "@/lib/billing/first-month-offer";
import { billingEnforced, TRIAL_DAYS } from "@/lib/billing/plans";
import { PREVIEW_HOURS } from "@/lib/billing/preview";
import {
  STOP_REASON_LABELS,
  STOP_REASONS,
  type CheckoutRecoveryStep,
} from "@/lib/growth/checkout-recovery";
import { growthSender } from "@/lib/growth/sender";
import {
  demoToolCopy,
  type DemoFollowupStep,
} from "@/lib/growth/demo-followup";
import {
  buildCloudSignupUrl,
  CLINIC_FIT_WEBSITE_URL,
} from "@/lib/funnel-analytics";
import { createStopReasonToken } from "@/lib/growth/stop-reason-token";
import { createNpsToken } from "@/lib/growth/nps-token";
import { createBuildResumeToken } from "@/lib/build/progress";
import type { BuildFollowupStep } from "@/lib/build/followup";
import {
  BUILD_SYSTEM_LABELS,
  type BuildSavedState,
} from "@/lib/build/catalog";
import {
  TRIAL_WINBACK_REASONS,
  type AdoptionGap,
  type TrialWinbackStep,
} from "@/lib/growth/customer-lifecycle";
import {
  defaultEmailFrom,
  emailDemoMode,
  emailEnv,
  nonBlankEmailValue,
} from "@/lib/email-env";

// ---------------------------------------------------------------------------
// Resend client – initialised lazily so the module can be imported even when
// RESEND_API_KEY is not set (local dev / CI).
// ---------------------------------------------------------------------------
let resend: Resend | null = null;

function getResend(): Resend | null {
  if (resend) return resend;
  const apiKey = emailEnv("RESEND_API_KEY");
  if (!apiKey) return null;
  resend = new Resend(apiKey);
  return resend;
}

export const EMAIL_SEND_TIMEOUT_MS = 10_000;

type ResendEmailSendOptions = NonNullable<
  Parameters<Resend["emails"]["send"]>[1]
> & {
  signal?: AbortSignal;
};

export type EmailProviderOutcome =
  | "accepted"
  | "definite_failure"
  | "outcome_unknown";
export type EmailProvider = "resend" | "console";

export interface EmailProviderEvidence {
  success: boolean;
  provider: EmailProvider;
  id?: string;
  error?: string;
  outcome: EmailProviderOutcome;
  failureCode?:
    | "provider_not_configured"
    | "provider_rejected"
    | "provider_unavailable"
    | "send_timeout"
    | "provider_exception"
    | "missing_provider_id"
    | "idempotency_conflict";
  /** HTTP status of a provider error answer, when there was one. */
  providerStatus?: number;
  /** The provider will not send to this address, so a retry cannot help. */
  recipientRefused?: true;
}

function emailSendTimeoutMessage(): string {
  return `Email send timed out after ${EMAIL_SEND_TIMEOUT_MS}ms`;
}

/**
 * Whether the provider refused the recipient address itself, such as a
 * made-up example.com address. Resend names the field only in the message.
 * Match exactly that, because its answers about our own sender or domain
 * setup use the same error name and must stay loud and retryable.
 */
function isRecipientRefusal(error: {
  name?: string;
  message?: string;
  statusCode?: number | null;
}): boolean {
  return (
    error.name === "validation_error" &&
    (error.statusCode === 400 || error.statusCode === 422) &&
    /^invalid `to` field\b/i.test(error.message?.trim() ?? "")
  );
}

// ---------------------------------------------------------------------------
// Shared layout helpers
// ---------------------------------------------------------------------------

function emailLayout(
  practiceName: string,
  body: EmailHtml,
  footer?: EmailHtml,
): string {
  return emailHtml`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${practiceName}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f5;">
    <tr>
      <td align="center" style="padding:24px 16px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1);">
          <!-- Header -->
          <tr>
            <td style="background-color:#0d9488;padding:24px 32px;">
              <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:600;letter-spacing:-0.01em;">${practiceName}</h1>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:32px;">
              ${body}
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="padding:24px 32px;background-color:#f9fafb;border-top:1px solid #e5e7eb;">
              ${footer ?? emailHtml`<p style="margin:0;color:#6b7280;font-size:13px;line-height:1.5;">This email was sent by ${practiceName}. If you received this in error, please disregard it.</p>`}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.toString();
}

function practiceFooter(opts: {
  practiceName: string;
  practicePhone?: string;
  practiceAddress?: string;
}): EmailHtml {
  const contact = [opts.practicePhone, opts.practiceAddress]
    .filter((line) => line)
    .map((line) => emailHtml`<br/>${line}`);
  return emailHtml`<p style="margin:0;color:#6b7280;font-size:13px;line-height:1.6;">${opts.practiceName}${contact}</p>`;
}

function atPhone(practicePhone: string | undefined): EmailHtml | null {
  return practicePhone
    ? emailHtml` at <strong>${practicePhone}</strong>`
    : null;
}

function ctaButton(label: string, url: string): EmailHtml {
  return emailHtml`<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0;">
  <tr>
    <td style="background-color:#0d9488;border-radius:6px;">
      <a href="${url}" target="_blank" style="display:inline-block;padding:12px 28px;color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;">${label}</a>
    </td>
  </tr>
</table>`;
}

// ---------------------------------------------------------------------------
// Core send function
// ---------------------------------------------------------------------------

interface EmailDispatchOptions {
  to: string;
  subject: string;
  html: string;
  from?: string;
  replyTo?: string;
  headers?: Record<string, string>;
  tags?: Array<{ name: string; value: string }>;
  idempotencyKey?: string;
  redactRecipientInLogs?: boolean;
}

async function dispatchEmail(
  options: EmailDispatchOptions,
): Promise<EmailProviderEvidence> {
  const demoMode = emailDemoMode();
  // Demo/QA environments must remain non-delivering even when Preview inherits
  // a real provider key from the hosted project configuration.
  const client = demoMode ? null : getResend();
  const provider: EmailProvider =
    client || (billingEnforced() && !demoMode) ? "resend" : "console";
  const from = defaultEmailFrom(options.from);
  const replyTo = nonBlankEmailValue(options.replyTo);

  if (!client) {
    if (billingEnforced() && !demoMode) {
      return {
        success: false,
        provider,
        error: "Email provider is not configured for hosted sending.",
        outcome: "definite_failure",
        failureCode: "provider_not_configured",
      };
    }

    // Development fallback – log to console instead of sending
    console.log("──────────────────────────────────────────");
    console.log(
      "[Email] No RESEND_API_KEY configured – logging email to console",
    );
    console.log(
      `  To:      ${options.redactRecipientInLogs ? "[redacted auth recipient]" : options.to}`,
    );
    console.log(`  From:    ${from}`);
    console.log(`  Subject: ${options.subject}`);
    console.log("  HTML:    (omitted – check server logs for full content)");
    console.log("──────────────────────────────────────────");
    return {
      success: true,
      provider,
      id: options.idempotencyKey
        ? `dev-console:${options.idempotencyKey}`.slice(0, 128)
        : "dev-console",
      outcome: "accepted",
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), EMAIL_SEND_TIMEOUT_MS);

  try {
    const sendOptions: ResendEmailSendOptions = {
      signal: controller.signal,
    };
    const { data, error } = await client.emails.send(
      {
        from,
        to: options.to,
        subject: options.subject,
        html: options.html,
        ...(replyTo ? { replyTo } : {}),
        ...(options.headers ? { headers: options.headers } : {}),
        ...(options.tags ? { tags: options.tags } : {}),
      },
      {
        ...sendOptions,
        ...(options.idempotencyKey
          ? { idempotencyKey: options.idempotencyKey }
          : {}),
      },
    );

    if (error) {
      console.error(
        "[Email] Resend error:",
        options.redactRecipientInLogs
          ? "auth verification provider rejection"
          : error,
      );
      const timedOut = controller.signal.aborted;
      // An idempotency conflict means an earlier request with this key exists
      // (or is still running), so the email may already have been sent.
      const idempotencyConflict =
        error.name === "invalid_idempotent_request" ||
        error.name === "concurrent_idempotent_requests";
      // Only a changed payload under a reused key means "can't be resent
      // safely"; a concurrent request is still in flight and will settle.
      const payloadConflict = error.name === "invalid_idempotent_request";
      // The SDK turns network errors, unreadable success bodies, and gateway
      // failures into an error result instead of throwing. Without a 4xx
      // answer the request may have been accepted, so only a 4xx (including
      // 429, which Resend rejects before sending) is a definite failure.
      const statusCode = (error as { statusCode?: number | null }).statusCode;
      const noDefiniteAnswer =
        typeof statusCode !== "number" || statusCode >= 500 || statusCode < 400;
      return {
        success: false,
        provider,
        ...(typeof statusCode === "number" ? { providerStatus: statusCode } : {}),
        error: timedOut ? emailSendTimeoutMessage() : error.message,
        outcome:
          timedOut || idempotencyConflict || noDefiniteAnswer
            ? "outcome_unknown"
            : "definite_failure",
        failureCode: timedOut
          ? "send_timeout"
          : payloadConflict
            ? "idempotency_conflict"
            : idempotencyConflict
              ? "provider_unavailable"
            : noDefiniteAnswer
              ? "provider_unavailable"
              : "provider_rejected",
        ...(isRecipientRefusal(error) ? { recipientRefused: true } : {}),
      };
    }

    if (!data?.id) {
      return {
        success: false,
        provider,
        error: "Email provider response did not include a message id.",
        outcome: "outcome_unknown",
        failureCode: "missing_provider_id",
      };
    }

    return { success: true, provider, id: data.id, outcome: "accepted" };
  } catch (err) {
    const message = controller.signal.aborted
      ? emailSendTimeoutMessage()
      : err instanceof Error
        ? err.message
        : "Unknown email error";
    console.error(
      "[Email] Exception:",
      options.redactRecipientInLogs
        ? "auth verification provider exception"
        : message,
    );
    return {
      success: false,
      provider,
      error: message,
      outcome: "outcome_unknown",
      failureCode: controller.signal.aborted
        ? "send_timeout"
        : "provider_exception",
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Resolve the durable provider identity before reserving a tracked attempt.
 * Hosted mode without credentials still models Resend (as a definite
 * configuration failure); only the explicit local/demo fallback is console.
 */
export function verificationEmailProvider(): EmailProvider {
  if (emailDemoMode()) return "console";
  if (getResend()) return "resend";
  return billingEnforced() ? "resend" : "console";
}

export type SendOutcome = {
  success: boolean;
  id?: string;
  error?: string;
  /** Set when the provider refused the address itself. See above. */
  recipientRefused?: true;
};

export async function sendEmail(
  options: EmailDispatchOptions,
): Promise<SendOutcome> {
  const { success, id, error, recipientRefused } = await dispatchEmail(options);
  return {
    success,
    ...(id ? { id } : {}),
    ...(error ? { error } : {}),
    ...(recipientRefused ? { recipientRefused } : {}),
  };
}

// ---------------------------------------------------------------------------
// Appointment reminder
// ---------------------------------------------------------------------------

export async function sendAppointmentReminder(data: {
  to: string;
  clientName: string;
  patientName: string;
  appointmentDate: string;
  appointmentTime: string;
  practiceName: string;
  practicePhone?: string;
  practiceAddress?: string;
  /** Stable per send attempt, so a replayed request never emails twice. */
  idempotencyKey: string;
}): Promise<{
  success: boolean;
  id?: string;
  error?: string;
  outcome: EmailProviderOutcome;
  /**
   * The provider refused this idempotency key: an earlier request under it
   * exists (or is still running) and may have sent the email.
   */
  idempotencyConflict?: boolean;
}> {
  const clientName = mailableName(data.clientName, "there");
  const patientName = mailableName(data.patientName, "your pet");
  const body = emailHtml`
    <p style="margin:0 0 16px;color:#111827;font-size:15px;line-height:1.6;">Hi ${clientName},</p>
    <p style="margin:0 0 24px;color:#111827;font-size:15px;line-height:1.6;">This is a friendly reminder about an upcoming appointment for <strong>${patientName}</strong>.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background-color:#f0fdfa;border:1px solid #ccfbf1;border-radius:8px;margin-bottom:24px;">
      <tr>
        <td style="padding:20px 24px;">
          <p style="margin:0 0 4px;color:#6b7280;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">Date</p>
          <p style="margin:0 0 16px;color:#0f172a;font-size:18px;font-weight:600;">${data.appointmentDate}</p>
          <p style="margin:0 0 4px;color:#6b7280;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">Time</p>
          <p style="margin:0;color:#0f172a;font-size:18px;font-weight:600;">${data.appointmentTime}</p>
        </td>
      </tr>
    </table>
    <p style="margin:0 0 8px;color:#111827;font-size:15px;line-height:1.6;">If you need to cancel or reschedule, please call us${atPhone(data.practicePhone)} as soon as possible.</p>
    <p style="margin:24px 0 0;color:#111827;font-size:15px;line-height:1.6;">We look forward to seeing you and ${patientName}!</p>
  `;

  const footer = practiceFooter({
    practiceName: data.practiceName,
    practicePhone: data.practicePhone,
    practiceAddress: data.practiceAddress,
  });

  const html = emailLayout(data.practiceName, body, footer);

  // Callers must know when the provider may have accepted the email, so the
  // reminder is never retried after a timeout or idempotency conflict.
  const result = await dispatchEmail({
    to: data.to,
    subject: `Appointment Reminder for ${patientName} – ${data.appointmentDate}`,
    html,
    idempotencyKey: data.idempotencyKey,
  });

  return {
    success: result.success,
    id: result.id,
    error: result.error,
    ...(result.failureCode === "idempotency_conflict"
      ? { idempotencyConflict: true }
      : {}),
    // A 429 rejects this request only. It says nothing about an earlier
    // request under the same key, so calling it a failure would invite a
    // retry under a new key; a retry under this same key is safe.
    outcome:
      result.outcome === "definite_failure" && result.providerStatus === 429
        ? "outcome_unknown"
        : result.outcome,
  };
}

// ---------------------------------------------------------------------------
// Vaccination reminder
// ---------------------------------------------------------------------------

export async function sendVaccinationReminder(data: {
  to: string;
  clientName: string;
  patientName: string;
  vaccineName: string;
  dueDate: string;
  practiceName: string;
  practicePhone?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const clientName = mailableName(data.clientName, "there");
  const patientName = mailableName(data.patientName, "your pet");
  const body = emailHtml`
    <p style="margin:0 0 16px;color:#111827;font-size:15px;line-height:1.6;">Hi ${clientName},</p>
    <p style="margin:0 0 24px;color:#111827;font-size:15px;line-height:1.6;">It's time to schedule <strong>${patientName}</strong>'s <strong>${data.vaccineName}</strong> vaccination.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background-color:#fffbeb;border:1px solid #fef3c7;border-radius:8px;margin-bottom:24px;">
      <tr>
        <td style="padding:20px 24px;">
          <p style="margin:0 0 4px;color:#6b7280;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">Vaccine</p>
          <p style="margin:0 0 16px;color:#0f172a;font-size:18px;font-weight:600;">${data.vaccineName}</p>
          <p style="margin:0 0 4px;color:#6b7280;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">Due Date</p>
          <p style="margin:0;color:#0f172a;font-size:18px;font-weight:600;">${data.dueDate}</p>
        </td>
      </tr>
    </table>
    <p style="margin:0 0 16px;color:#111827;font-size:15px;line-height:1.6;">Please contact us${atPhone(data.practicePhone)} to schedule an appointment for ${patientName}.</p>
    ${ctaButton("Schedule Your Pet's Appointment", `tel:${data.practicePhone || ""}`)}
    <p style="margin:0;color:#6b7280;font-size:13px;line-height:1.5;">Keeping vaccinations up to date is important for your pet's health and safety.</p>
  `;

  const footer = practiceFooter({
    practiceName: data.practiceName,
    practicePhone: data.practicePhone,
  });

  const html = emailLayout(data.practiceName, body, footer);

  const result = await sendEmail({
    to: data.to,
    subject: `Vaccination Reminder: ${data.vaccineName} for ${patientName}`,
    html,
  });

  return { success: result.success, id: result.id, error: result.error };
}

// ---------------------------------------------------------------------------
// Care reminder
// ---------------------------------------------------------------------------

export async function sendCareReminder(data: {
  to: string;
  clientName: string;
  patientName: string;
  reminderTitle: string;
  dueDate: string;
  practiceName: string;
  practicePhone?: string;
  practiceAddress?: string;
  idempotencyKey: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const clientName = mailableName(data.clientName, "there");
  const patientName = mailableName(data.patientName, "your pet");
  const body = emailHtml`
    <p style="margin:0 0 16px;color:#111827;font-size:15px;line-height:1.6;">Hi ${clientName},</p>
    <p style="margin:0 0 24px;color:#111827;font-size:15px;line-height:1.6;">This is a reminder from our veterinary team about <strong>${patientName}</strong>.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background-color:#f0fdfa;border:1px solid #ccfbf1;border-radius:8px;margin-bottom:24px;">
      <tr>
        <td style="padding:20px 24px;">
          <p style="margin:0 0 4px;color:#6b7280;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">Reminder</p>
          <p style="margin:0 0 16px;color:#0f172a;font-size:18px;font-weight:600;">${data.reminderTitle}</p>
          <p style="margin:0 0 4px;color:#6b7280;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">Reminder Date</p>
          <p style="margin:0;color:#0f172a;font-size:18px;font-weight:600;">${data.dueDate}</p>
        </td>
      </tr>
    </table>
    <p style="margin:0;color:#111827;font-size:15px;line-height:1.6;">Please contact us${atPhone(data.practicePhone)} if you have questions or would like to schedule.</p>
  `;

  const html = emailLayout(
    data.practiceName,
    body,
    practiceFooter({
      practiceName: data.practiceName,
      practicePhone: data.practicePhone,
      practiceAddress: data.practiceAddress,
    }),
  );
  const result = await sendEmail({
    to: data.to,
    subject: `Care Reminder for ${patientName}`,
    html,
    idempotencyKey: data.idempotencyKey,
  });
  return { success: result.success, id: result.id, error: result.error };
}

// ---------------------------------------------------------------------------
// Invoice email
// ---------------------------------------------------------------------------

export async function sendInvoiceEmail(data: {
  to: string;
  clientName: string;
  patientName?: string;
  invoiceTotal: string;
  dueDate?: string;
  portalUrl?: string;
  practiceName: string;
  practicePhone?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const clientName = mailableName(data.clientName, "there");
  const patientLine = data.patientName
    ? emailHtml` for <strong>${mailableName(data.patientName, "your pet")}</strong>`
    : null;

  const dueDateBlock = data.dueDate
    ? emailHtml`<p style="margin:0 0 4px;color:#6b7280;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">Due Date</p>
       <p style="margin:0;color:#0f172a;font-size:16px;font-weight:600;">${data.dueDate}</p>`
    : null;

  const body = emailHtml`
    <p style="margin:0 0 16px;color:#111827;font-size:15px;line-height:1.6;">Hi ${clientName},</p>
    <p style="margin:0 0 24px;color:#111827;font-size:15px;line-height:1.6;">Here is your invoice${patientLine} from ${data.practiceName}.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background-color:#f0fdf4;border:1px solid #dcfce7;border-radius:8px;margin-bottom:24px;">
      <tr>
        <td style="padding:20px 24px;">
          <p style="margin:0 0 4px;color:#6b7280;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">Amount Due</p>
          <p style="margin:0${data.dueDate ? " 0 16px" : ""};color:#0f172a;font-size:28px;font-weight:700;">${data.invoiceTotal}</p>
          ${dueDateBlock}
        </td>
      </tr>
    </table>
    ${data.portalUrl ? ctaButton("View in Portal", data.portalUrl) : null}
    <p style="margin:0;color:#111827;font-size:15px;line-height:1.6;">If you have any questions about this invoice, please contact us${atPhone(data.practicePhone)}.</p>
  `;

  const footer = practiceFooter({
    practiceName: data.practiceName,
    practicePhone: data.practicePhone,
  });

  const html = emailLayout(data.practiceName, body, footer);

  const result = await sendEmail({
    to: data.to,
    subject: `Invoice from ${data.practiceName} – ${data.invoiceTotal}`,
    html,
  });

  return { success: result.success, id: result.id, error: result.error };
}

// ---------------------------------------------------------------------------
// Client payment receipt (practice-branded, sent to the pet owner)
// ---------------------------------------------------------------------------

export async function sendClientPaymentReceiptEmail(data: {
  to: string;
  clientName: string;
  patientName?: string;
  amountPaid: string;
  balanceRemaining: string;
  fullyPaid: boolean;
  practiceName: string;
  practicePhone?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const clientName = mailableName(data.clientName, "there");
  const patientLine = data.patientName
    ? emailHtml` for <strong>${mailableName(data.patientName, "your pet")}</strong>`
    : null;
  const balanceBlock = data.fullyPaid
    ? emailHtml`<p style="margin:0;color:#0f172a;font-size:14px;font-weight:600;">This invoice is paid in full.</p>`
    : emailHtml`<p style="margin:0 0 4px;color:#6b7280;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">Remaining Balance</p>
       <p style="margin:0;color:#0f172a;font-size:16px;font-weight:600;">${data.balanceRemaining}</p>`;

  const body = emailHtml`
    <p style="margin:0 0 16px;color:#111827;font-size:15px;line-height:1.6;">Hi ${clientName},</p>
    <p style="margin:0 0 24px;color:#111827;font-size:15px;line-height:1.6;">We got your payment${patientLine}. Thank you!</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background-color:#f0fdf4;border:1px solid #dcfce7;border-radius:8px;margin-bottom:24px;">
      <tr>
        <td style="padding:20px 24px;">
          <p style="margin:0 0 4px;color:#6b7280;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">Amount Paid</p>
          <p style="margin:0 0 16px;color:#0f172a;font-size:28px;font-weight:700;">${data.amountPaid}</p>
          ${balanceBlock}
        </td>
      </tr>
    </table>
    <p style="margin:0;color:#111827;font-size:15px;line-height:1.6;">Keep this email for your records. If anything looks wrong, please contact us${atPhone(data.practicePhone)}.</p>
  `;

  const footer = practiceFooter({
    practiceName: data.practiceName,
    practicePhone: data.practicePhone,
  });

  const html = emailLayout(data.practiceName, body, footer);

  const result = await sendEmail({
    to: data.to,
    subject: `Payment received – ${data.practiceName}`,
    html,
  });

  return { success: result.success, id: result.id, error: result.error };
}

// ---------------------------------------------------------------------------
// Account: email verification + password reset (hosted auth)
// ---------------------------------------------------------------------------

// Nobody has shown yet that these addresses are theirs, or that whoever typed
// them knows the reader. So nothing the account holder typed goes in here, not
// even a name.
interface VerificationEmailData {
  to: string;
  verifyUrl: string;
}

function verificationEmailContent(data: VerificationEmailData) {
  const body = emailHtml`
    <p style="margin:0 0 16px;color:#111827;font-size:15px;line-height:1.6;">Hi there,</p>
    <p style="margin:0 0 8px;color:#111827;font-size:15px;line-height:1.6;">Welcome to OpenVPM! Please confirm your email address to secure your workspace and keep important account messages deliverable.</p>
    ${ctaButton("Confirm email", data.verifyUrl)}
    <p style="margin:0;color:#6b7280;font-size:13px;line-height:1.5;">This link expires in 24 hours. If you didn't create an OpenVPM account, you can ignore this email.</p>
  `;
  const html = emailLayout("OpenVPM", body);
  return { subject: "Verify your OpenVPM email", html };
}

export async function sendVerificationEmail(
  data: VerificationEmailData,
): Promise<{ success: boolean; id?: string; error?: string }> {
  const content = verificationEmailContent(data);
  return sendEmail({
    to: data.to,
    ...content,
  });
}

/** Provider-evidence variant used only by the durable auth-email dispatcher. */
export async function sendVerificationEmailWithProviderEvidence(
  data: VerificationEmailData & {
    attemptId: string;
    idempotencyKey: string;
  },
): Promise<EmailProviderEvidence> {
  const content = verificationEmailContent(data);
  return dispatchEmail({
    to: data.to,
    ...content,
    idempotencyKey: data.idempotencyKey,
    redactRecipientInLogs: true,
    tags: [
      { name: "openvpm_attempt_id", value: data.attemptId },
      { name: "openvpm_email_kind", value: "auth_verification" },
    ],
  });
}

export async function sendPasswordResetEmail(data: {
  to: string;
  resetUrl: string;
}): Promise<{ success: boolean }> {
  const body = emailHtml`
    <p style="margin:0 0 16px;color:#111827;font-size:15px;line-height:1.6;">Hi there,</p>
    <p style="margin:0 0 8px;color:#111827;font-size:15px;line-height:1.6;">We received a request to reset your OpenVPM password. Click below to choose a new one.</p>
    ${ctaButton("Reset my password", data.resetUrl)}
    <p style="margin:0;color:#6b7280;font-size:13px;line-height:1.5;">This link expires in 1 hour. If you didn't request a password reset, you can safely ignore this email — your password won't change.</p>
  `;
  const html = emailLayout("OpenVPM", body);
  const result = await sendEmail({
    to: data.to,
    subject: "Reset your OpenVPM password",
    html,
  });
  return { success: result.success };
}

export async function sendStaffInviteEmail(data: {
  to: string;
  inviterName: string;
  practiceName: string;
  inviteUrl: string;
  idempotencyKey?: string;
}): Promise<{ success: boolean }> {
  const inviterName = mailableName(data.inviterName, "A colleague");
  const practiceName = mailableName(data.practiceName, "your clinic");
  const body = emailHtml`
    <p style="margin:0 0 8px;color:#111827;font-size:15px;line-height:1.6;"><strong>${inviterName}</strong> has invited you to join <strong>${practiceName}</strong> on OpenVPM.</p>
    <p style="margin:0 0 8px;color:#111827;font-size:15px;line-height:1.6;">Accept the invite below to set your password and activate your account.</p>
    ${ctaButton("Accept invite", data.inviteUrl)}
    <p style="margin:0;color:#6b7280;font-size:13px;line-height:1.5;">This link expires in 72 hours. If you weren't expecting this invitation, you can safely ignore this email.</p>
  `;
  const html = emailLayout(practiceName, body);
  const result = await sendEmail({
    to: data.to,
    subject: `You're invited to join ${practiceName} on OpenVPM`,
    html,
    idempotencyKey: data.idempotencyKey,
  });
  return { success: result.success };
}

// ---------------------------------------------------------------------------
// Lifecycle emails (branded via @openpims/email — React Email)
// ---------------------------------------------------------------------------

/** Welcome email sent when a practice signs up (hosted trial). */
export async function sendWelcomeEmail(data: {
  to: string;
  practiceName: string;
  trialDays?: number;
  billingRequired?: boolean;
  /** Set when the clinic starts in a preview before adding a card. */
  previewEndsAt?: Date | null;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const brand = openvpmBrand();
  const recipientHash = emailPreferenceRecipientHash(data.to);
  if (!recipientHash) {
    return {
      success: false,
      error: "Email preference signing is not configured.",
    };
  }
  const preferenceLinks = createEmailPreferenceLinks({
    kind: "recipient",
    id: recipientHash,
  });
  if (!preferenceLinks) {
    return {
      success: false,
      error: "Email preference signing is not configured.",
    };
  }
  const { subject, html } = await renderWelcomeEmail({
    brand,
    practiceName: mailableName(data.practiceName, "your clinic"),
    trialDays: data.trialDays ?? 14,
    billingRequired: data.billingRequired,
    previewDays: data.previewEndsAt ? PREVIEW_HOURS / 24 : null,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendEmail({
    to: data.to,
    subject,
    html,
    replyTo: brand.supportEmail,
    headers: {
      "List-Unsubscribe": `<${preferenceLinks.oneClickUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  });
}

/** Stage-specific setup recovery. Optional platform email with a hard send cap. */
export async function sendSetupRecoveryEmail(data: {
  to: string;
  practiceName: string;
  stepTitle: string;
  nextAction: string;
  attemptNumber: 1 | 2;
  resumeUrl?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const brand = openvpmBrand();
  const recipientHash = emailPreferenceRecipientHash(data.to);
  if (!recipientHash) {
    return {
      success: false,
      error: "Email preference signing is not configured.",
    };
  }
  const preferenceLinks = createEmailPreferenceLinks({
    kind: "recipient",
    id: recipientHash,
  });
  if (!preferenceLinks) {
    return {
      success: false,
      error: "Email preference signing is not configured.",
    };
  }
  const { subject, html } = await renderSetupRecoveryEmail({
    brand,
    practiceName: mailableName(data.practiceName, "your clinic"),
    stepTitle: data.stepTitle,
    nextAction: data.nextAction,
    attemptNumber: data.attemptNumber,
    resumeUrl: new URL(data.resumeUrl ?? "/?setup=resume", brand.appUrl).href,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendEmail({
    to: data.to,
    subject,
    html,
    replyTo: brand.supportEmail,
    headers: {
      "List-Unsubscribe": `<${preferenceLinks.oneClickUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  });
}

/**
 * Personal follow-up for a clinic that registered but never started its
 * trial. Sent from a named person with replies going to a real inbox.
 */
export async function sendCheckoutRecoveryEmail(data: {
  to: string;
  practiceId: string;
  practiceName: string;
  adminName: string | null;
  step: CheckoutRecoveryStep;
  /** Still inside the preview before card: invite back into the workspace. */
  previewActive?: boolean;
  idempotencyKey: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const brand = openvpmBrand();
  const recipientHash = emailPreferenceRecipientHash(data.to);
  const preferenceLinks = recipientHash
    ? createEmailPreferenceLinks({ kind: "recipient", id: recipientHash })
    : null;
  if (!preferenceLinks) {
    return {
      success: false,
      error: "Email preference signing is not configured.",
    };
  }
  const token = createStopReasonToken(data.practiceId);
  if (!token) {
    return { success: false, error: "Feedback link signing is not configured." };
  }
  const feedbackUrl = new URL("/feedback/stop-reason", brand.appUrl);
  feedbackUrl.searchParams.set("token", token);
  const reasonLinks = STOP_REASONS.map((reason) => {
    const url = new URL(feedbackUrl);
    url.searchParams.set("reason", reason);
    return { label: STOP_REASON_LABELS[reason], url: url.toString() };
  });
  const sender = growthSender(brand.supportEmail);
  const { subject, html } = await renderCheckoutRecoveryEmail({
    brand,
    step: data.step,
    practiceName: mailableName(data.practiceName, "your clinic"),
    greetingName: greetingName(data.adminName, data.to),
    senderName: sender.name,
    trialDays: TRIAL_DAYS,
    resumeUrl: data.previewActive
      ? brand.appUrl
      : `${brand.appUrl}/settings?tab=billing`,
    reasonLinks,
    feedbackUrl: feedbackUrl.toString(),
    bookingUrl: sender.bookingUrl,
    previewActive: data.previewActive ?? false,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendEmail({
    to: data.to,
    subject,
    html,
    from: sender.from,
    replyTo: sender.replyTo,
    headers: {
      "List-Unsubscribe": `<${preferenceLinks.oneClickUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    idempotencyKey: data.idempotencyKey,
  });
}

/**
 * Follow-up for someone who tried the hosted demo. Signup links carry the
 * visitor's anonymous funnel id so a resulting registration is attributed to
 * the demo and to this email.
 */
export async function sendDemoFollowupEmail(data: {
  to: string;
  step: DemoFollowupStep;
  topTool: string | null;
  anonymousId: string | null;
  idempotencyKey: string;
}): Promise<SendOutcome> {
  const brand = openvpmBrand();
  const recipientHash = emailPreferenceRecipientHash(data.to);
  const preferenceLinks = recipientHash
    ? createEmailPreferenceLinks({ kind: "recipient", id: recipientHash })
    : null;
  if (!preferenceLinks) {
    return {
      success: false,
      error: "Email preference signing is not configured.",
    };
  }
  const sender = growthSender(brand.supportEmail);
  const { subject, html } = await renderDemoFollowupEmail({
    brand,
    step: data.step,
    senderName: sender.name,
    tool: demoToolCopy(data.topTool),
    trialDays: TRIAL_DAYS,
    signupUrl: buildCloudSignupUrl({
      appOrigin: brand.appUrl,
      source: "demo",
      medium: "email",
      campaign: `demo_followup_${data.step}`,
      visitorId: data.anonymousId,
    }),
    bookingUrl: sender.bookingUrl,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendEmail({
    to: data.to,
    subject,
    html,
    from: sender.from,
    replyTo: sender.replyTo,
    headers: {
      "List-Unsubscribe": `<${preferenceLinks.oneClickUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    idempotencyKey: data.idempotencyKey,
  });
}

/** Trial-ending nudge (T-7 / T-3 / T-1). Promotional → carries unsubscribe. */
export async function sendTrialEndingEmail(data: {
  to: string;
  practiceName: string;
  daysLeft: number;
  trialEndDate: string;
  monthlyPrice?: string;
  billingUrl?: string;
  billingConnected?: boolean;
  /** Real trial activity for a personal recap; omitted when unavailable. */
  usage?: TrialUsage | null;
  idempotencyKey?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const brand = openvpmBrand();
  const billingUrl = data.billingUrl ?? `${brand.appUrl}/settings?tab=billing`;
  const recipientHash = emailPreferenceRecipientHash(data.to);
  if (!recipientHash) {
    return {
      success: false,
      error: "Email preference signing is not configured.",
    };
  }
  const preferenceLinks = createEmailPreferenceLinks({
    kind: "recipient",
    id: recipientHash,
  });
  if (!preferenceLinks) {
    return {
      success: false,
      error: "Email preference signing is not configured.",
    };
  }
  const { subject, html } = await renderTrialEndingEmail({
    brand,
    practiceName: mailableName(data.practiceName, "your clinic"),
    daysLeft: data.daysLeft,
    trialEndDate: data.trialEndDate,
    monthlyPrice: data.monthlyPrice ?? "$99",
    billingUrl,
    billingConnected: data.billingConnected,
    usage: data.usage ?? null,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendEmail({
    to: data.to,
    subject,
    html,
    replyTo: brand.supportEmail,
    headers: {
      "List-Unsubscribe": `<${preferenceLinks.oneClickUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    idempotencyKey: data.idempotencyKey,
  });
}

/** First-real-visit celebration and optional billing handoff. */
export async function sendFirstClinicWinEmail(data: {
  to: string;
  practiceName: string;
  trialEndDate: string;
  billingUrl?: string;
  idempotencyKey: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const brand = openvpmBrand();
  const billingUrl = data.billingUrl ?? `${brand.appUrl}/settings?tab=billing`;
  const recipientHash = emailPreferenceRecipientHash(data.to);
  if (!recipientHash) {
    return {
      success: false,
      error: "Email preference signing is not configured.",
    };
  }
  const preferenceLinks = createEmailPreferenceLinks({
    kind: "recipient",
    id: recipientHash,
  });
  if (!preferenceLinks) {
    return {
      success: false,
      error: "Email preference signing is not configured.",
    };
  }
  const { subject, html } = await renderFirstClinicWinEmail({
    brand,
    practiceName: mailableName(data.practiceName, "your clinic"),
    trialEndDate: data.trialEndDate,
    billingUrl,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendEmail({
    to: data.to,
    subject,
    html,
    replyTo: brand.supportEmail,
    headers: {
      "List-Unsubscribe": `<${preferenceLinks.oneClickUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    idempotencyKey: data.idempotencyKey,
  });
}

/** Receipt sent on a successful subscription payment. */
export async function sendPaymentReceiptEmail(data: {
  to: string;
  practiceName: string;
  amount: string;
  periodLabel: string;
  invoiceUrl?: string;
  /** The first charge at the regular price, on a first-month receipt. */
  nextCharge?: RenewalTerms;
  idempotencyKey?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const brand = openvpmBrand();
  const { subject, html } = await renderPaymentReceiptEmail({
    brand,
    practiceName: mailableName(data.practiceName, "your clinic"),
    amount: data.amount,
    periodLabel: data.periodLabel,
    invoiceUrl: data.invoiceUrl,
    billingUrl: `${brand.appUrl}/settings?tab=billing`,
    nextCharge: data.nextCharge,
  });
  return sendEmail({
    to: data.to,
    subject,
    html,
    replyTo: brand.supportEmail,
    idempotencyKey: data.idempotencyKey,
  });
}

/** Billing notice sent before a low first month renews at the regular price. */
export async function sendFirstMonthRenewalEmail(data: {
  to: string;
  practiceName: string;
  renewal: RenewalTerms;
  finalReminder?: boolean;
  idempotencyKey: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const brand = openvpmBrand();
  const { subject, html } = await renderFirstMonthRenewalEmail({
    brand,
    practiceName: mailableName(data.practiceName, "your clinic"),
    amount: data.renewal.amount,
    renewalDate: data.renewal.date,
    breakdown: data.renewal.breakdown,
    billingUrl: `${brand.appUrl}/settings?tab=billing`,
    finalReminder: data.finalReminder,
  });
  return sendEmail({
    to: data.to,
    subject,
    html,
    replyTo: brand.supportEmail,
    idempotencyKey: data.idempotencyKey,
  });
}

/** Dunning email sent on a failed subscription payment. */
export async function sendPaymentFailedEmail(data: {
  to: string;
  practiceName: string;
  amount: string;
  nextRetryDate?: string;
  billingUrl?: string;
  idempotencyKey?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const brand = openvpmBrand();
  const billingUrl = data.billingUrl ?? `${brand.appUrl}/settings?tab=billing`;
  const { subject, html } = await renderPaymentFailedEmail({
    brand,
    practiceName: mailableName(data.practiceName, "your clinic"),
    amount: data.amount,
    nextRetryDate: data.nextRetryDate,
    billingUrl,
  });
  return sendEmail({
    to: data.to,
    subject,
    html,
    replyTo: brand.supportEmail,
    idempotencyKey: data.idempotencyKey,
  });
}

// ---------------------------------------------------------------------------
// Customer lifecycle: team invite, trial win-back, come-back offer, adoption, NPS
// ---------------------------------------------------------------------------

/**
 * A retried email has to be identical, or the provider refuses it as a changed
 * message and a second copy can go out a day later. These links never expire,
 * so they can all carry one date.
 */
const PREFERENCE_LINK_DATE = new Date("2026-01-01T00:00:00Z");

function recipientPreferenceLinks(to: string) {
  const recipientHash = emailPreferenceRecipientHash(to);
  return recipientHash
    ? createEmailPreferenceLinks(
        { kind: "recipient", id: recipientHash },
        { now: PREFERENCE_LINK_DATE },
      )
    : null;
}

const PREFERENCES_UNAVAILABLE: SendOutcome = {
  success: false,
  error: "Email preference signing is not configured.",
};

/** Send a personal growth note from the named sender with one-click unsubscribe. */
function sendGrowthNote(
  data: { to: string; idempotencyKey: string },
  rendered: { subject: string; html: string },
  preferenceLinks: { oneClickUrl: string },
  sender: ReturnType<typeof growthSender>,
): Promise<SendOutcome> {
  return sendEmail({
    to: data.to,
    subject: rendered.subject,
    html: rendered.html,
    from: sender.from,
    replyTo: sender.replyTo,
    headers: {
      "List-Unsubscribe": `<${preferenceLinks.oneClickUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    idempotencyKey: data.idempotencyKey,
  });
}

export async function sendTeamInviteNudgeEmail(data: {
  to: string;
  practiceName: string;
  adminName: string | null;
  appointments: number;
  idempotencyKey: string;
}): Promise<SendOutcome> {
  const brand = openvpmBrand();
  const preferenceLinks = recipientPreferenceLinks(data.to);
  if (!preferenceLinks) return PREFERENCES_UNAVAILABLE;
  const sender = growthSender(brand.supportEmail);
  const rendered = await renderTeamInviteEmail({
    brand,
    practiceName: mailableName(data.practiceName, "your clinic"),
    greetingName: greetingName(data.adminName, data.to),
    senderName: sender.name,
    appointments: data.appointments,
    inviteUrl: `${brand.appUrl}/settings?tab=staff`,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendGrowthNote(data, rendered, preferenceLinks, sender);
}

export async function sendTrialWinbackEmail(data: {
  to: string;
  practiceId: string;
  practiceName: string;
  adminName: string | null;
  step: TrialWinbackStep;
  usageSummary: string | null;
  idempotencyKey: string;
}): Promise<SendOutcome> {
  const brand = openvpmBrand();
  const preferenceLinks = recipientPreferenceLinks(data.to);
  if (!preferenceLinks) return PREFERENCES_UNAVAILABLE;
  let reasonLinks: Array<{ label: string; url: string }> = [];
  if (data.step === 2) {
    const token = createStopReasonToken(data.practiceId);
    if (!token) {
      return { success: false, error: "Feedback link signing is not configured." };
    }
    const feedbackUrl = new URL("/feedback/stop-reason", brand.appUrl);
    feedbackUrl.searchParams.set("token", token);
    reasonLinks = TRIAL_WINBACK_REASONS.map((reason) => {
      const url = new URL(feedbackUrl);
      url.searchParams.set("reason", reason);
      return { label: STOP_REASON_LABELS[reason], url: url.toString() };
    });
  }
  const sender = growthSender(brand.supportEmail);
  const rendered = await renderTrialWinbackEmail({
    brand,
    step: data.step,
    practiceName: mailableName(data.practiceName, "your clinic"),
    greetingName: greetingName(data.adminName, data.to),
    senderName: sender.name,
    usageSummary: data.usageSummary,
    reactivateUrl: `${brand.appUrl}/settings?tab=billing`,
    reasonLinks,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendGrowthNote(data, rendered, preferenceLinks, sender);
}

export async function sendComebackOfferEmail(data: {
  to: string;
  practiceName: string;
  adminName: string | null;
  audience: ComebackOfferAudience;
  when: string;
  newSinceThen: boolean;
  idempotencyKey: string;
}): Promise<SendOutcome> {
  const brand = openvpmBrand();
  const preferenceLinks = recipientPreferenceLinks(data.to);
  if (!preferenceLinks) return PREFERENCES_UNAVAILABLE;
  const sender = growthSender(brand.supportEmail);
  const rendered = await renderComebackOfferEmail({
    brand,
    audience: data.audience,
    practiceName: mailableName(data.practiceName, "your clinic"),
    greetingName: greetingName(data.adminName, data.to),
    senderName: sender.name,
    when: data.when,
    newSinceThen: data.newSinceThen,
    billingUrl: `${brand.appUrl}/settings?tab=billing`,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendGrowthNote(data, rendered, preferenceLinks, sender);
}

const ADOPTION_TIPS: Record<
  AdoptionGap,
  Omit<AdoptionTip, "url"> & { path: string }
> = {
  reminders: {
    title: "Appointment reminders",
    body: "Clients get an email or text before each visit, which cuts no-shows without anyone picking up the phone.",
    linkLabel: "Turn on reminders",
    path: "/settings?tab=messaging",
  },
  team: {
    title: "Your team",
    body: "Staff accounts are free and unlimited, and the shared schedule and whiteboard only pay off when everyone is in them.",
    linkLabel: "Invite your team",
    path: "/settings?tab=staff",
  },
  portal: {
    title: "The client portal",
    body: "Every client has a private link to see their pets, visits, and invoices, so fewer calls come to the front desk.",
    linkLabel: "Share a portal link",
    path: "/clients",
  },
};

export async function sendAdoptionEmail(data: {
  to: string;
  practiceName: string;
  adminName: string | null;
  gaps: AdoptionGap[];
  idempotencyKey: string;
}): Promise<SendOutcome> {
  const brand = openvpmBrand();
  const preferenceLinks = recipientPreferenceLinks(data.to);
  if (!preferenceLinks) return PREFERENCES_UNAVAILABLE;
  if (data.gaps.length === 0) {
    return { success: false, error: "No adoption tips to send." };
  }
  const sender = growthSender(brand.supportEmail);
  const rendered = await renderAdoptionEmail({
    brand,
    practiceName: mailableName(data.practiceName, "your clinic"),
    greetingName: greetingName(data.adminName, data.to),
    senderName: sender.name,
    tips: data.gaps.map((gap) => {
      const { path, ...tip } = ADOPTION_TIPS[gap];
      return { ...tip, url: `${brand.appUrl}${path}` };
    }),
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendGrowthNote(data, rendered, preferenceLinks, sender);
}

export async function sendNpsSurveyEmail(data: {
  to: string;
  practiceId: string;
  practiceName: string;
  adminName: string | null;
  survey: string;
  idempotencyKey: string;
}): Promise<SendOutcome> {
  const brand = openvpmBrand();
  const preferenceLinks = recipientPreferenceLinks(data.to);
  if (!preferenceLinks) return PREFERENCES_UNAVAILABLE;
  const token = createNpsToken(data.practiceId, data.survey);
  if (!token) {
    return { success: false, error: "Feedback link signing is not configured." };
  }
  const surveyUrl = new URL("/feedback/nps", brand.appUrl);
  surveyUrl.searchParams.set("token", token);
  const scoreUrls = Array.from({ length: 11 }, (_, score) => {
    const url = new URL(surveyUrl);
    url.searchParams.set("score", String(score));
    return url.toString();
  });
  const sender = growthSender(brand.supportEmail);
  const rendered = await renderNpsSurveyEmail({
    brand,
    practiceName: mailableName(data.practiceName, "your clinic"),
    greetingName: greetingName(data.adminName, data.to),
    senderName: sender.name,
    scoreUrls,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendGrowthNote(data, rendered, preferenceLinks, sender);
}

/**
 * Follow-up for someone who saved "Build your clinic" and left. The link
 * restores their saved build; signups from it are attributed to the step.
 */
export async function sendBuildFollowupEmail(data: {
  to: string;
  leadId: string;
  step: BuildFollowupStep;
  state: BuildSavedState;
  anonymousId: string | null;
  idempotencyKey: string;
}): Promise<SendOutcome> {
  const brand = openvpmBrand();
  const preferenceLinks = recipientPreferenceLinks(data.to);
  if (!preferenceLinks) return PREFERENCES_UNAVAILABLE;
  const token = createBuildResumeToken(data.leadId);
  if (!token) {
    return { success: false, error: "Resume link signing is not configured." };
  }
  const resume = new URL("/start", brand.appUrl);
  resume.searchParams.set("resume", token);
  resume.searchParams.set("utm_source", "email");
  resume.searchParams.set("utm_medium", "email");
  resume.searchParams.set("utm_campaign", `build_followup_${data.step}`);
  if (data.anonymousId) resume.searchParams.set("funnel_id", data.anonymousId);
  const sender = growthSender(brand.supportEmail);
  const system = data.state.currentSystem;
  const rendered = await renderBuildFollowupEmail({
    brand,
    step: data.step,
    clinicName: mailableName(data.state.clinicName, "Your clinic"),
    brandColor: data.state.brandColor,
    currentSystem:
      !system || system === "paper" || system === "other"
        ? null
        : BUILD_SYSTEM_LABELS[system],
    senderName: sender.name,
    resumeUrl: resume.toString(),
    bookingUrl: sender.bookingUrl,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendGrowthNote(data, rendered, preferenceLinks, sender);
}

/** Confirmed newsletter subscribers have their own consent and unsubscribe path. */
export async function sendNewsletterEmail(data: {
  to: string; step: 0 | 1 | 2 | 3; token?: string;
  interest: "general" | "offline" | "labs" | "migration";
  anonymousId: string | null; idempotencyKey: string;
}): Promise<SendOutcome> {
  const brand = openvpmBrand();
  const preferenceLinks = recipientPreferenceLinks(data.to);
  if (!preferenceLinks) return PREFERENCES_UNAVAILABLE;
  if (data.step === 0 && !data.token) return { success: false, error: "Confirmation link missing." };
  const url = data.step === 0 ? new URL("/newsletter/confirm", brand.appUrl)
    : data.step === 1 ? new URL("https://demo.openvpm.com/login")
    : data.step === 2 ? new URL(CLINIC_FIT_WEBSITE_URL)
    : new URL("/start", brand.appUrl);
  // A fragment keeps the confirmation capability out of request URLs and referrers.
  if (data.step === 0) url.hash = new URLSearchParams({ token: data.token! }).toString();
  else {
    url.searchParams.set("utm_source", "email");
    url.searchParams.set("utm_medium", "email");
    url.searchParams.set("utm_campaign", `newsletter_welcome_${data.step}`);
    if (data.anonymousId) url.searchParams.set("funnel_id", data.anonymousId);
  }
  const sender = growthSender(brand.supportEmail);
  const rendered = await renderNewsletterEmail({ brand, step: data.step, interest: data.interest,
    senderName: sender.name, actionUrl: url.toString(), unsubscribeUrl: preferenceLinks.preferencesUrl });
  return sendGrowthNote(data, rendered, preferenceLinks, sender);
}

/** News of a new tool, to someone who asked on the website to hear about them. */
export async function sendToolUpdateEmail(data: {
  to: string;
  idempotencyKey: string;
}): Promise<SendOutcome> {
  const brand = openvpmBrand();
  const preferenceLinks = recipientPreferenceLinks(data.to);
  if (!preferenceLinks) return PREFERENCES_UNAVAILABLE;
  const sender = growthSender(brand.supportEmail);
  const rendered = await renderToolUpdateEmail({
    brand,
    senderName: sender.name,
    unsubscribeUrl: preferenceLinks.preferencesUrl,
  });
  return sendGrowthNote(data, rendered, preferenceLinks, sender);
}

// ---------------------------------------------------------------------------
// Hosted usage warnings (80% and 100% of a usage allowance or trial cap)
// ---------------------------------------------------------------------------

function emailParagraphs(paragraphs: string[]): EmailHtml[] {
  return paragraphs.map(
    (paragraph) =>
      emailHtml`<p style="margin:0 0 12px;color:#111827;font-size:15px;line-height:1.6;">${paragraph}</p>`,
  );
}

export interface UsageWarningEmailContent {
  subject: string;
  /** Plain paragraphs, already worded for the clinic. */
  paragraphs: string[];
}

/** One email to a clinic admin when a usage allowance reaches 80% or 100%. */
export async function sendUsageWarningEmail(data: {
  to: string;
  content: UsageWarningEmailContent;
  idempotencyKey?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const brand = openvpmBrand();
  const body = emailHtml`${emailParagraphs(data.content.paragraphs)}${ctaButton("See usage", `${brand.appUrl}/settings?tab=billing`)}
    <p style="margin:0;color:#6b7280;font-size:13px;line-height:1.5;">You receive this because you are an administrator of this clinic on OpenVPM Cloud.</p>`;
  return sendEmail({
    to: data.to,
    subject: data.content.subject,
    html: emailLayout("OpenVPM", body),
    replyTo: brand.supportEmail,
    idempotencyKey: data.idempotencyKey,
  });
}


// ---------------------------------------------------------------------------
// Visit form alerts (to the clinic, when an owner sends a form online)
// ---------------------------------------------------------------------------

/**
 * One email to the clinic that an owner sent a form. The content carries no
 * answers or owner details; see `formAlertContent` in `@/lib/forms/alerts`.
 */
export async function sendFormAlertEmail(data: {
  to: string;
  practiceName: string;
  content: {
    subject: string;
    paragraphs: string[];
    buttonLabel: string;
    url: string;
    footnote: string;
  };
  idempotencyKey?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const body = emailHtml`${emailParagraphs(data.content.paragraphs)}${ctaButton(data.content.buttonLabel, data.content.url)}`;
  const footer = emailHtml`<p style="margin:0;color:#6b7280;font-size:13px;line-height:1.5;">${data.content.footnote}</p>`;
  return sendEmail({
    to: data.to,
    subject: data.content.subject,
    html: emailLayout(mailableName(data.practiceName, "OpenVPM"), body, footer),
    idempotencyKey: data.idempotencyKey,
  });
}
