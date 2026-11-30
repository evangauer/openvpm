import { NextResponse } from "next/server";
import { reconcileUnmeteredUsage } from "@/lib/billing/usage";
import { syncSubscriptionsMissingOverage } from "@/lib/billing/subscription-sync";
import { cronAuthError } from "@/lib/cron-auth";
import { alertOps } from "@/lib/alerts";
import { reportCronHeartbeat } from "@/lib/cron-heartbeat";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request) {
  const authError = cronAuthError(request);
  if (authError) return authError;

  try {
    // Existing subscriptions pick up the overage prices before their usage
    // is sent, so overage from this run can be billed.
    let subscriptions = { attempted: 0, synced: 0 };
    try {
      subscriptions = await syncSubscriptionsMissingOverage({ limit: 25 });
    } catch (error) {
      // Never let the rollout step stop overage that is ready to send.
      console.error("[usage-reconcile] overage item sync failed", error);
    }
    const result = await reconcileUnmeteredUsage({ limit: 250 });
    const failed = Math.max(
      0,
      result.attempted - result.metered - result.skipped
    );
    const status = failed > 0 ? "degraded" : "ok";
    const skippedDetail =
      result.skipped > 0 ? `; ${result.skipped} skipped` : "";
    const recoveredDetail =
      result.smsRecovered > 0
        ? `; ${result.smsRecovered} missing text usage row(s) recovered`
        : "";
    const subscriptionDetail =
      subscriptions.attempted > 0
        ? `; overage prices attached to ${subscriptions.synced} of ${subscriptions.attempted} subscription(s)`
        : "";
    const detail = `${result.metered} of ${result.attempted} usage records metered${skippedDetail}${recoveredDetail}${subscriptionDetail}`;

    if (failed > 0) {
      void alertOps(
        "Usage reconciliation incomplete",
        `${failed} of ${result.attempted} usage records were not metered.`
      );
    }

    await reportCronHeartbeat({
      job: "usage-reconcile",
      status,
      detail,
      metrics: { ...result, failed },
    });
    return NextResponse.json({ ...result, failed });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void alertOps("Usage reconciliation failed", message);
    await reportCronHeartbeat({
      job: "usage-reconcile",
      status: "failed",
      detail: message,
    });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
