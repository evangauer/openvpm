import { sql } from "drizzle-orm";
import type { Database } from "@openpims/db/client";
import { telemetryInstances } from "@openpims/db";
import { withSystem } from "@/lib/tenant-db";
import type { TelemetryPing } from "./payload";

/**
 * Upsert one validated ping. The first ping sets first_seen_at; later pings
 * refresh the snapshot and last_seen_at. Nothing about the sender (address,
 * headers) is stored.
 */
export async function recordTelemetryPing(
  database: Database,
  ping: TelemetryPing,
): Promise<void> {
  const snapshot = {
    schemaVersion: ping.schemaVersion,
    appVersion: ping.app.version,
    appCommit: ping.app.commit,
    nodeVersion: ping.runtime.node,
    country: ping.country,
    counts: ping.counts,
    modules: ping.modules,
  };
  await withSystem(database, (tx) =>
    tx
      .insert(telemetryInstances)
      .values({ instanceId: ping.instanceId.toLowerCase(), ...snapshot })
      .onConflictDoUpdate({
        target: telemetryInstances.instanceId,
        set: {
          ...snapshot,
          lastSeenAt: sql`now()`,
          pingCount: sql`${telemetryInstances.pingCount} + 1`,
          updatedAt: sql`now()`,
        },
      }),
  );
}
