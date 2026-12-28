import { alertOps } from "@/lib/alerts";
import { billingEnforced } from "@/lib/billing/plans";
import { cronAuthError } from "@/lib/cron-auth";
import { reportCronHeartbeat } from "@/lib/cron-heartbeat";
import { errorReason } from "@/lib/db/error-reason";
import { sendToolUpdates, toolUpdateAt } from "@/lib/growth/tool-update";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Runs hourly, so the email starts within an hour of the time it is set for. */
export async function GET(request: Request) {
  const authError = cronAuthError(request);
  if (authError) return authError;
  if (!billingEnforced() || !toolUpdateAt()) {
    await reportCronHeartbeat({
      job: "tool-update",
      status: "ok",
      detail: "Campaign disabled",
      metrics: { sent: 0 },
    });
    return Response.json({ disabled: true, sent: 0 });
  }
  try {
    const tally = await sendToolUpdates(new Date());
    await reportCronHeartbeat({
      job: "tool-update",
      status: tally.failed > 0 ? "degraded" : "ok",
      metrics: tally,
    });
    return Response.json(tally);
  } catch (error) {
    const message = errorReason(error);
    console.error("[tool-update] failed:", message);
    void alertOps("Tool update cron failed", message);
    await reportCronHeartbeat({
      job: "tool-update",
      status: "failed",
      detail: message,
    });
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}
