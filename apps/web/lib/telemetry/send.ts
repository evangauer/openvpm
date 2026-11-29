import { eq, sql } from "drizzle-orm";
import type { Database } from "@openpims/db/client";
import { telemetrySettings } from "@openpims/db";
import { runAfterResponse } from "@/lib/after-response";
import { rowsFromExecute } from "@/lib/db/execute-rows";
import { withSystem } from "@/lib/tenant-db";
import { telemetryAvailability } from "./config";

/**
 * Self-hosted installations may not run scheduled jobs, so the daily ping is
 * driven by ordinary use: each server process looks at most once an hour,
 * after an authenticated request has been answered, and a database claim
 * keeps the whole installation to one attempt per 24 hours.
 */
export const TELEMETRY_CHECK_INTERVAL_MS = 60 * 60 * 1000;
export const TELEMETRY_REQUEST_TIMEOUT_MS = 10_000;

let nextCheckAt = 0;

export function resetTelemetryScheduleForTests(): void {
  nextCheckAt = 0;
}

export type TelemetrySendResult = "not_due" | "sent" | "failed";

/**
 * Claim today's attempt, then build and send the ping. The claim succeeds
 * only when sharing is on and no attempt was made in the last 24 hours, so a
 * failed send waits for the next day rather than retrying.
 */
export async function sendTelemetryIfDue(
  database: Database,
  options: { endpoint: string; fetchImpl?: typeof fetch },
): Promise<TelemetrySendResult> {
  const claimed = await withSystem(database, async (tx) =>
    rowsFromExecute<{ id: string }>(
      await tx.execute(sql`
        update telemetry_settings
        set last_attempt_at = now(), updated_at = now()
        where singleton
          and sharing_enabled
          and (last_attempt_at is null
            or last_attempt_at <= now() - interval '24 hours')
        returning id
      `),
    ),
  );
  if (claimed.length === 0) return "not_due";

  let sent = false;
  try {
    // Loaded on demand: the snapshot code is only needed once a day.
    const { buildLocalTelemetryPayload } = await import("./collect");
    const { payload } = await buildLocalTelemetryPayload(database);
    const response = await (options.fetchImpl ?? fetch)(options.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "OpenVPM-Telemetry/1",
      },
      body: JSON.stringify(payload),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(TELEMETRY_REQUEST_TIMEOUT_MS),
    });
    sent = response.ok;
  } catch {
    sent = false;
  }

  await withSystem(database, (tx) =>
    tx
      .update(telemetrySettings)
      .set(
        sent
          ? { lastSentAt: new Date(), lastStatus: "sent" }
          : { lastStatus: "failed" },
      )
      .where(eq(telemetrySettings.singleton, true)),
  );
  return sent ? "sent" : "failed";
}

/**
 * Called on authenticated activity. Returns immediately on OpenVPM Cloud,
 * when TELEMETRY_DISABLED is set, or when this process checked within the
 * hour; otherwise the check runs after the response.
 */
export function scheduleTelemetryCheck(
  database: Database,
  now: number = Date.now(),
): void {
  if (now < nextCheckAt) return;
  nextCheckAt = now + TELEMETRY_CHECK_INTERVAL_MS;
  const availability = telemetryAvailability();
  if (!availability.available) return;
  runAfterResponse("telemetry", async () => {
    await sendTelemetryIfDue(database, { endpoint: availability.endpoint });
  });
}
