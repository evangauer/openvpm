import {
  activationProgress,
  CLINIC_FUNNEL_DEFINITIONS,
  formatFunnelRate as pct,
  signupPaths,
} from "@/lib/admin/funnel-summary";
import { NextResponse } from "next/server";
import { db } from "@openpims/db/client";
import { cronAuthError } from "@/lib/cron-auth";
import { sendEmail } from "@/lib/email";
import { alertOps } from "@/lib/alerts";
import { reportCronHeartbeat } from "@/lib/cron-heartbeat";
import { platformAdminEmails } from "@/lib/platform-admin";
import {
  computeActivationFunnel,
  type ActivationFunnel,
} from "@/lib/admin/activation-funnel";
import {
  computeJourneyFunnel,
  type JourneyFunnel,
} from "@/lib/admin/journey-funnel";
import { loadClinicPilotQueue } from "@/lib/admin/clinic-pilots";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Weekly trial-funnel digest for the founder/operators: signups -> setup ->
// activated -> payment method collected -> first positive payment for the past
// 7 and 30 days. Current subscription state is shown separately.
// Reporting only — it must never 500-loop, so failures alert ops and still
// return a non-throwing response.
export async function GET(request: Request) {
  const authError = cronAuthError(request);
  if (authError) return authError;

  try {
    const recipients = platformAdminEmails();
    if (recipients.length === 0) {
      await reportCronHeartbeat({
        job: "activation-digest",
        status: "ok",
        detail: "No platform admin emails configured; digest skipped",
        metrics: { recipients: 0, sent: 0, failed: 0 },
      });
      return NextResponse.json({ recipients: 0, sent: 0, failed: 0 });
    }

    const [week, month, journeyWeek, journeyMonth, pilots] = await Promise.all([
      computeActivationFunnel(db, 7),
      computeActivationFunnel(db, 30),
      computeJourneyFunnel(db, 7),
      computeJourneyFunnel(db, 30),
      loadClinicPilotQueue(db),
    ]);

    const subject = `OpenVPM trial funnel: ${week.totals.signups} signups, ${week.totals.activated} activated this week`;
    const html = digestHtml(week, month, journeyWeek, journeyMonth, pilots);

    let sent = 0;
    let failed = 0;
    for (const to of recipients) {
      const result = await sendEmail({ to, subject, html });
      if (result.success) {
        sent++;
      } else {
        failed++;
      }
    }

    if (failed > 0) {
      void alertOps(
        "Activation digest had send failures",
        `${failed} of ${recipients.length} digest emails failed to send.`,
      );
    }

    await reportCronHeartbeat({
      job: "activation-digest",
      status: failed > 0 ? "degraded" : "ok",
      detail: `${sent} sent, ${failed} failed`,
      metrics: { recipients: recipients.length, sent, failed },
    });

    return NextResponse.json({ recipients: recipients.length, sent, failed });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void alertOps("Activation digest cron failed", message);
    await reportCronHeartbeat({
      job: "activation-digest",
      status: "failed",
      detail: message,
    });
    // Deliberately not a 5xx: a broken digest should alert ops, not retry-loop.
    return NextResponse.json({ ok: false, error: "Activation digest failed" });
  }
}

function armLine(
  label: string,
  totals: ActivationFunnel["totals"],
): string {
  return `${label} ${totals.signups} signup(s) → ${totals.reachedWorkspace} reached workspace → ${totals.activated} activated (${pct(totals.activationRate)}) → ${totals.paymentMethodCollected} payment method (${pct(totals.paymentMethodRate)})`;
}

function metricTable(rows: [string, number, number?][]): string {
  return `<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:14px;">
    ${rows.map(([label, count, rate]) => `<tr style="border-bottom:1px solid #e5e7eb;">
      <th scope="row" style="padding:6px 0;text-align:left;font-weight:500;color:#374151;">${label}</th>
      <td style="padding:6px;text-align:right;font-weight:600;">${count}</td>
      <td style="padding:6px 0;text-align:right;color:#4b5563;">${rate === undefined ? "—" : pct(rate)}</td>
    </tr>`).join("")}
  </table>`;
}

function funnelSection(title: string, funnel: ActivationFunnel): string {
  const {
    signups,
    reachedWorkspace,
    setupCompleted,
    activated,
    firstVisitCompleted,
    paymentMethodCollected,
    firstPositivePayment,
    currentlyActive,
    reachedWorkspaceRate,
    setupCompletionRate,
    activationRate,
    firstVisitCompletionRate,
    paymentMethodRate,
    positivePaymentRate,
    currentlyActiveRate,
  } = funnel.totals;
  return `<h2 style="margin:24px 0 8px;font-size:16px;color:#111827;">${title}</h2>
${metricTable([
  ["Signups", signups],
  ["Reached workspace", reachedWorkspace, signups ? reachedWorkspaceRate : undefined],
  ["Setup complete", setupCompleted, signups ? setupCompletionRate : undefined],
  ["Activated", activated, signups ? activationRate : undefined],
  ["First visit done", firstVisitCompleted, signups ? firstVisitCompletionRate : undefined],
  ["Payment method", paymentMethodCollected, signups ? paymentMethodRate : undefined],
  ["First positive payment", firstPositivePayment, paymentMethodCollected ? positivePaymentRate : undefined],
  ["Currently active", currentlyActive, signups ? currentlyActiveRate : undefined],
])}
<p style="margin:8px 0 0;color:#374151;font-size:13px;line-height:1.5;"><strong>Where signups stop:</strong> ${activationProgress(funnel)}</p>
<p style="margin:8px 0 0;color:#374151;font-size:13px;line-height:1.5;"><strong>Preview before card:</strong> ${armLine("preview", funnel.signupArms.preview)} · ${armLine("card first", funnel.signupArms.control)} · not in the experiment ${funnel.signupArms.unassigned.signups} signup(s).</p>
<p style="margin:8px 0 0;color:#374151;font-size:13px;line-height:1.5;"><strong>Jurisdiction cohorts:</strong> US ${funnel.jurisdictionCohorts.confirmedUs.signups} signup(s) → ${funnel.jurisdictionCohorts.confirmedUs.activated} activated (${pct(funnel.jurisdictionCohorts.confirmedUs.activationRate)}) · non-US ${funnel.jurisdictionCohorts.confirmedNonUs.signups} → ${funnel.jurisdictionCohorts.confirmedNonUs.activated} (${pct(funnel.jurisdictionCohorts.confirmedNonUs.activationRate)}) · historical unknown ${funnel.jurisdictionCohorts.unknown.signups} → ${funnel.jurisdictionCohorts.unknown.activated} (${pct(funnel.jurisdictionCohorts.unknown.activationRate)}).</p>
<p style="margin:8px 0 0;color:#374151;font-size:13px;line-height:1.5;"><strong>First real visit → billing setup:</strong> ${funnel.firstVisitBillingConversion.convertedWithin24Hours}/${funnel.firstVisitBillingConversion.opportunities} within 24h (${pct(funnel.firstVisitBillingConversion.conversionWithin24HoursRate)}) · ${funnel.firstVisitBillingConversion.convertedWithin72Hours}/${funnel.firstVisitBillingConversion.opportunities} within 72h (${pct(funnel.firstVisitBillingConversion.conversionWithin72HoursRate)}) · ${funnel.firstVisitBillingConversion.alreadyConnectedAtVisit} already connected at first visit. Only first visits at least 72 hours old are included.</p>
<p style="margin:8px 0 0;color:#6b7280;font-size:13px;line-height:1.5;">Evidence quality: ${funnel.dataQuality.legacyBusinessStageRows} excluded legacy stage row(s) · ${funnel.dataQuality.unknownPaymentMethodPractices} clinic(s) with unknown payment-method evidence · ${funnel.dataQuality.unknownPositivePaymentPractices} clinic(s) with unknown positive-payment evidence · ${funnel.dataQuality.missingRegistrationMilestones} missing registration projection(s) · ${funnel.dataQuality.missingActivationMilestones} missing activation projection(s) · ${funnel.dataQuality.unprojectedStripeEvidence} unprojected Stripe evidence row(s) · ${funnel.dataQuality.unmappedStripeEvidence} unmapped Stripe evidence row(s). Unknown is not zero and receives no synthetic date.</p>`;
}

function journeySection(title: string, funnel: JourneyFunnel): string {
  const {
    visitors,
    demos,
    registrations,
    activated,
    paymentMethodCollected,
    firstPositivePayment,
    demoRate,
    registrationRate,
    activationRate,
    paymentMethodRate,
    positivePaymentRate,
  } = funnel.totals;
  return `<h2 style="margin:24px 0 8px;font-size:16px;color:#111827;">${title}</h2>
${metricTable([
  ["Visit", visitors],
  ["Demo", demos, visitors ? demoRate : undefined],
  ["Registered", registrations, visitors ? registrationRate : undefined],
  ["Activated", activated, registrations ? activationRate : undefined],
  ["Payment method", paymentMethodCollected, registrations ? paymentMethodRate : undefined],
  ["First positive payment", firstPositivePayment, paymentMethodCollected ? positivePaymentRate : undefined],
])}
${signupPaths(funnel.totals).map(([label, detail]) =>
  `<p style="margin:8px 0 0;font-size:13px;line-height:1.5;"><strong>${label}</strong> · ${detail}</p>`
).join("")}
<p style="font-size:12px;color:#6b7280;">Demo and registration rates use all visitors. Activation and payment method rates use registrations. First payment uses collected methods. Each visitor counts once per step. Paths can overlap. Search and AI assistant counts require a tagged first visit.</p>
<p style="margin:8px 0 0;color:#374151;font-size:13px;line-height:1.5;"><strong>Browser activity during this period, including older clinics</strong> · ${funnel.afterSignup.checkoutReturnedSuccess} successful Checkout returns · ${funnel.afterSignup.checkoutReturnedCancelled} cancelled Checkout · ${funnel.afterSignup.workspaceOpened} workspace(s) opened → first clinic day: ${funnel.afterSignup.firstVisitClients} owner(s) → ${funnel.afterSignup.firstVisitPatients} pet(s) → ${funnel.afterSignup.firstVisitAppointments} booking(s) · ${funnel.afterSignup.importsCommitted} import(s) saved · ${funnel.afterSignup.migrationReviewsRequested} migration review request(s). Browser events, one per visitor.</p>
<p style="margin:8px 0 0;color:#6b7280;font-size:13px;line-height:1.5;">${funnel.days <= 7 ? "Abandonment pending the seven-day observation period" : `Left before trying: ${funnel.totals.leftBeforeTrying} · Demo without signup: ${funnel.totals.demoAbandoned} · Signup without activation: ${funnel.totals.registrationAbandoned} · Activated without payment method: ${funnel.totals.activationAbandoned} · Payment method without positive payment after trial: ${funnel.totals.paymentAbandoned}`} · Client errors: ${funnel.totals.clientErrors}</p>
<p style="margin:4px 0 0;color:#6b7280;font-size:13px;line-height:1.5;">Attribution quality: ${funnel.totals.historicalUnattributedRegistrations} historical/unknown registration(s) · ${funnel.totals.repairableAttributionGaps} captured-ID telemetry gap(s).</p>`;
}

type ClinicPilotQueue = Awaited<ReturnType<typeof loadClinicPilotQueue>>;

function pilotSection(pilots: ClinicPilotQueue, now = new Date()): string {
  const active = pilots.filter(
    (pilot) => !["completed", "closed"].includes(pilot.stage),
  );
  const overdue = active.filter(
    (pilot) =>
      pilot.nextReviewAt && pilot.nextReviewAt.getTime() < now.getTime(),
  );
  return `<h2 style="margin:24px 0 8px;font-size:16px;color:#111827;">Supported clinic cohort</h2>
<p style="margin:0 0 8px;color:#6b7280;font-size:13px;line-height:1.5;">${pilots.length} enrolled · ${pilots.filter((pilot) => pilot.decision === "eligible").length} eligible · ${pilots.filter((pilot) => pilot.decision === "approved").length} approved · ${active.length} active · ${pilots.filter((pilot) => pilot.evidence.firstVisitCompletedAt).length} first visit observed · ${pilots.filter((pilot) => pilot.evidence.distinctClinicDays >= 5).length} five clinic days observed · ${pilots.filter((pilot) => pilot.evidence.paymentMethodCollectedAt).length} payment method · ${pilots.filter((pilot) => pilot.evidence.firstPositivePaymentAt).length} first positive payment · ${overdue.length} overdue review(s) · ${pilots.reduce((sum, pilot) => sum + pilot.blockerCodes.length, 0)} open blocker code(s).</p>
<p style="margin:8px 0 0;color:#6b7280;font-size:13px;line-height:1.5;">Open Platform Admin for the restricted clinic-level queue. Operator stages do not replace canonical product or payment evidence. This digest is aggregate-only: it contains no clinic names, contact addresses, participant messages, free-form notes, or blocker detail.</p>`;
}

function digestHtml(
  week: ActivationFunnel,
  month: ActivationFunnel,
  journeyWeek: JourneyFunnel,
  journeyMonth: JourneyFunnel,
  pilots: ClinicPilotQueue,
): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpenVPM trial funnel</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f5;">
    <tr>
      <td align="center" style="padding:24px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1);">
          <tr>
            <td style="background-color:#0d9488;padding:20px;">
              <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:600;letter-spacing:-0.01em;">OpenVPM trial funnel</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:20px;">
              ${journeySection("Production journey · past 7 days", journeyWeek)}
              ${journeySection("Production journey · past 30 days", journeyMonth)}
              ${funnelSection("Past 7 days", week)}
              ${funnelSection("Past 30 days", month)}
              ${pilotSection(pilots)}
              <p style="margin:24px 0 0;color:#6b7280;font-size:13px;line-height:1.5;">${CLINIC_FUNNEL_DEFINITIONS} Legacy business-stage rows are excluded; demo data never counts.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:20px;background-color:#f9fafb;border-top:1px solid #e5e7eb;">
              <p style="margin:0;color:#6b7280;font-size:13px;line-height:1.5;">Weekly digest from the OpenVPM activation cron. Full detail is on the platform admin page.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
