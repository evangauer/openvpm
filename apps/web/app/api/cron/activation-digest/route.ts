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

function pct(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

function armLine(
  label: string,
  totals: ActivationFunnel["totals"],
): string {
  return `${label} ${totals.signups} signup(s) → ${totals.reachedWorkspace} reached workspace → ${totals.activated} activated (${pct(totals.activationRate)}) → ${totals.paymentMethodCollected} payment method (${pct(totals.paymentMethodRate)})`;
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
<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;">
  <tr style="text-align:left;color:#6b7280;font-size:13px;">
    <th style="padding:4px 12px 4px 0;font-weight:500;">Signups</th>
    <th style="padding:4px 12px 4px 0;font-weight:500;">Reached workspace</th>
    <th style="padding:4px 12px 4px 0;font-weight:500;">Setup complete</th>
    <th style="padding:4px 12px 4px 0;font-weight:500;">Activated</th>
    <th style="padding:4px 12px 4px 0;font-weight:500;">First visit done</th>
    <th style="padding:4px 12px 4px 0;font-weight:500;">Payment method</th>
    <th style="padding:4px 12px 4px 0;font-weight:500;">First positive payment</th>
    <th style="padding:4px 0;font-weight:500;">Currently active</th>
  </tr>
  <tr style="font-size:20px;color:#111827;font-weight:600;">
    <td style="padding:2px 12px 2px 0;">${signups}</td>
    <td style="padding:2px 12px 2px 0;">${reachedWorkspace} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(reachedWorkspaceRate)}</span></td>
    <td style="padding:2px 12px 2px 0;">${setupCompleted} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(setupCompletionRate)}</span></td>
    <td style="padding:2px 12px 2px 0;">${activated} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(activationRate)}</span></td>
    <td style="padding:2px 12px 2px 0;">${firstVisitCompleted} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(firstVisitCompletionRate)}</span></td>
    <td style="padding:2px 12px 2px 0;">${paymentMethodCollected} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(paymentMethodRate)}</span></td>
    <td style="padding:2px 12px 2px 0;">${firstPositivePayment} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(positivePaymentRate)}</span></td>
    <td style="padding:2px 0;">${currentlyActive} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(currentlyActiveRate)}</span></td>
  </tr>
</table>
<p style="margin:8px 0 0;color:#374151;font-size:13px;line-height:1.5;"><strong>Where signups stop:</strong> ${signups - reachedWorkspace} never reached their workspace (stopped at the card or never signed in) · ${reachedWorkspace - activated} reached it but have not booked a real visit.</p>
<p style="margin:8px 0 0;color:#374151;font-size:13px;line-height:1.5;"><strong>Preview before card:</strong> ${armLine("preview", funnel.signupArms.preview)} · ${armLine("card first", funnel.signupArms.control)} · not in the experiment ${funnel.signupArms.unassigned.signups} signup(s).</p>
<p style="margin:8px 0 0;color:#374151;font-size:13px;line-height:1.5;"><strong>Jurisdiction cohorts:</strong> US ${funnel.jurisdictionCohorts.confirmedUs.signups} signup(s) → ${funnel.jurisdictionCohorts.confirmedUs.activated} activated (${pct(funnel.jurisdictionCohorts.confirmedUs.activationRate)}) · non-US ${funnel.jurisdictionCohorts.confirmedNonUs.signups} → ${funnel.jurisdictionCohorts.confirmedNonUs.activated} (${pct(funnel.jurisdictionCohorts.confirmedNonUs.activationRate)}) · historical unknown ${funnel.jurisdictionCohorts.unknown.signups} → ${funnel.jurisdictionCohorts.unknown.activated} (${pct(funnel.jurisdictionCohorts.unknown.activationRate)}).</p>
<p style="margin:8px 0 0;color:#374151;font-size:13px;line-height:1.5;"><strong>First real visit → billing setup:</strong> ${funnel.firstVisitBillingConversion.convertedWithin24Hours}/${funnel.firstVisitBillingConversion.opportunities} within 24h (${pct(funnel.firstVisitBillingConversion.conversionWithin24HoursRate)}) · ${funnel.firstVisitBillingConversion.convertedWithin72Hours}/${funnel.firstVisitBillingConversion.opportunities} within 72h (${pct(funnel.firstVisitBillingConversion.conversionWithin72HoursRate)}) · ${funnel.firstVisitBillingConversion.alreadyConnectedAtVisit} already connected at first visit. Only first visits at least 72 hours old are included.</p>
<p style="margin:8px 0 0;color:#6b7280;font-size:13px;line-height:1.5;">Evidence quality: ${funnel.dataQuality.legacyBusinessStageRows} excluded legacy stage row(s) · ${funnel.dataQuality.unknownPaymentMethodPractices} clinic(s) with unknown payment-method evidence · ${funnel.dataQuality.unknownPositivePaymentPractices} clinic(s) with unknown positive-payment evidence · ${funnel.dataQuality.missingRegistrationMilestones} missing registration projection(s) · ${funnel.dataQuality.missingActivationMilestones} missing activation projection(s) · ${funnel.dataQuality.unprojectedStripeEvidence} unprojected Stripe evidence row(s) · ${funnel.dataQuality.unmappedStripeEvidence} unmapped Stripe evidence row(s). Unknown is not zero and receives no synthetic date.</p>`;
}

function journeySection(title: string, funnel: JourneyFunnel): string {
  const {
    visitors,
    demos,
    signupProfileViewed,
    signupProfileCompleted,
    signupAccountViewed,
    signupSubmitted,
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
<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;">
  <tr style="text-align:left;color:#6b7280;font-size:13px;">
    <th style="padding:4px 12px 4px 0;font-weight:500;">Visit</th>
    <th style="padding:4px 12px 4px 0;font-weight:500;">Demo</th>
    <th style="padding:4px 12px 4px 0;font-weight:500;">Registered</th>
    <th style="padding:4px 12px 4px 0;font-weight:500;">Activated</th>
    <th style="padding:4px 12px 4px 0;font-weight:500;">Payment method</th>
    <th style="padding:4px 0;font-weight:500;">First positive payment</th>
  </tr>
  <tr style="font-size:20px;color:#111827;font-weight:600;">
    <td style="padding:2px 12px 2px 0;">${visitors}</td>
    <td style="padding:2px 12px 2px 0;">${demos} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(demoRate)}</span></td>
    <td style="padding:2px 12px 2px 0;">${registrations} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(registrationRate)}</span></td>
    <td style="padding:2px 12px 2px 0;">${activated} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(activationRate)}</span></td>
    <td style="padding:2px 12px 2px 0;">${paymentMethodCollected} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(paymentMethodRate)}</span></td>
    <td style="padding:2px 0;">${firstPositivePayment} <span style="font-size:13px;color:#6b7280;font-weight:400;">${pct(positivePaymentRate)}</span></td>
  </tr>
</table>
<p style="margin:8px 0 0;color:#374151;font-size:13px;line-height:1.5;"><strong>Registration form</strong> · ${signupProfileViewed} plan starts · ${signupProfileCompleted} plans built · ${signupAccountViewed} account forms · ${funnel.totals.registerSubmitted} tagged attempts.<br />
<strong>Builder</strong> · ${funnel.totals.builderViewed} visitors · ${funnel.totals.builderSubmitted} gate attempts.<br />
<strong>Both routes combined</strong> · ${signupSubmitted} visitors attempted signup · ${registrations} linked registrations. Visitors count once per measure, may try both routes and may lack a route tag on older events.</p>
<p style="margin:8px 0 0;color:#374151;font-size:13px;line-height:1.5;"><strong>After signup:</strong> ${funnel.afterSignup.checkoutReturnedSuccess} back from Checkout with a card · ${funnel.afterSignup.checkoutReturnedCancelled} cancelled Checkout · ${funnel.afterSignup.workspaceOpened} workspace(s) opened → first clinic day: ${funnel.afterSignup.firstVisitClients} owner(s) → ${funnel.afterSignup.firstVisitPatients} pet(s) → ${funnel.afterSignup.firstVisitAppointments} booking(s) · ${funnel.afterSignup.importsCommitted} import(s) saved · ${funnel.afterSignup.migrationReviewsRequested} migration review request(s). Browser events, one per visitor.</p>
<p style="margin:8px 0 0;color:#6b7280;font-size:13px;line-height:1.5;">Left before trying: ${funnel.totals.leftBeforeTrying} · Demo without signup: ${funnel.totals.demoAbandoned} · Signup without activation: ${funnel.totals.registrationAbandoned} · Activated without payment method: ${funnel.totals.activationAbandoned} · Payment method without positive payment after trial: ${funnel.totals.paymentAbandoned} · Client errors: ${funnel.totals.clientErrors}</p>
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
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1);">
          <tr>
            <td style="background-color:#0d9488;padding:24px 32px;">
              <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:600;letter-spacing:-0.01em;">OpenVPM trial funnel</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:32px;">
              ${journeySection("Production journey · past 7 days", journeyWeek)}
              ${journeySection("Production journey · past 30 days", journeyMonth)}
              ${funnelSection("Past 7 days", week)}
              ${funnelSection("Past 30 days", month)}
              ${pilotSection(pilots)}
              <p style="margin:24px 0 0;color:#6b7280;font-size:13px;line-height:1.5;">Reached workspace = the clinic used its workspace with a trial, subscription, or preview; registering alone does not count. Activated = added a real client and booked a real visit. First visit done = completed the clinical and billing closeout; its rate is measured from signups. Payment method = signed subscription Checkout completion with collection required and is also measured from signups because billing can be connected before activation. First positive payment = signed positive subscription invoice payment. Currently active is current billing state, not a historical milestone. Legacy business-stage rows are excluded; demo data never counts.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 32px;background-color:#f9fafb;border-top:1px solid #e5e7eb;">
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
