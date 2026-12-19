import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { backupRuns, practices } from "@openpims/db";
import { withTenant } from "@/lib/tenant-db";
import { disposableClinic } from "./helpers/disposable-clinic";

const integration =
  process.env.DISPOSABLE_RESTORE_DB_INTEGRATION === "1"
    ? describe
    : describe.skip;
const objects = new Map<string, Buffer>();
const heartbeat = vi.fn();
const alert = vi.fn();

vi.mock("@/lib/alerts", () => ({ alertOps: alert }));
vi.mock("@/lib/cron-heartbeat", () => ({ reportCronHeartbeat: heartbeat }));
vi.mock("@/lib/s3", () => ({
  replicaStorageRolloutEnabled: () => false,
  replicaStorageRequired: () => false,
  replicaStorageReadiness: () => ({ ready: false }),
  normalizeS3VersionId: () => undefined,
  uploadManagedFile: async (key: string, body: Buffer) => {
    objects.set(key, body);
    return {};
  },
  readPrimaryObject: async (key: string) => ({
    status: "available",
    body: objects.get(key),
  }),
}));

integration("Scheduled backup history", () => {
  it("retains verified attempts, missing days and failed writes with tenant isolation", async () => {
    const fixture = await disposableClinic();
    const secret = randomUUID();
    vi.stubEnv("CRON_SECRET", secret);
    vi.doMock("@openpims/db/client", () => ({ db: fixture.db }));
    try {
      const { GET } = await import("../../app/api/cron/backup/route");
      const run = () =>
        GET(
          new Request("https://example.invalid/api/cron/backup", {
            headers: { authorization: "Bearer " + secret },
          }),
        );
      const [clinic] = await fixture.ownerDb
        .insert(practices)
        .values([
          { name: "Synthetic first clinic", timezone: "UTC" },
          { name: "Synthetic second clinic", timezone: "UTC" },
        ])
        .returning();
      const day = new Date();
      day.setUTCDate(day.getUTCDate() - 1);
      day.setUTCHours(12, 0, 0, 0);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(day);
      expect((await run()).status).toBe(200);
      expect(objects.size).toBe(2);
      const storage = await import("@/lib/s3");
      vi.spyOn(storage, "readPrimaryObject").mockRejectedValueOnce(
        new Error("synthetic-private-error"),
      );
      vi.setSystemTime(day.getTime() + 1000);
      expect((await run()).status).toBe(200);
      expect(
        JSON.stringify([alert.mock.calls, heartbeat.mock.calls]),
      ).not.toContain(clinic!.id);
      expect(
        JSON.stringify([alert.mock.calls, heartbeat.mock.calls]),
      ).not.toContain("synthetic-private-error");
      expect(
        await withTenant(fixture.db, clinic!.id, (tx) =>
          tx.select().from(backupRuns),
        ),
      ).toEqual([]);
      const query = readFileSync(
        "../../packages/db/queries/backup-history.sql",
        "utf8",
      );
      expect(
        await withTenant(fixture.db, clinic!.id, (tx) =>
          tx.execute(sql.raw(query)),
        ),
      ).toHaveLength(0);
      const results = await fixture.owner.unsafe(query);
      expect(results.slice(0, 2)).toMatchObject([
        { status: "degraded", primary_verified: 1, primary_failed: 1 },
        { status: "ok", primary_verified: 2, primary_failed: 0 },
      ]);
      expect(results.slice(2).map((r) => r.status)).toEqual(
        Array(13).fill("missing"),
      );
      await fixture.owner.unsafe(
        "revoke insert on backup_runs from openpims_app",
      );
      expect((await run()).status).toBe(500);
      expect(heartbeat).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: "failed" }),
      );
      expect(await fixture.ownerDb.select().from(backupRuns)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.doUnmock("@openpims/db/client");
      vi.restoreAllMocks();
      objects.clear();
      await fixture.close();
    }
  }, 180_000);
});
