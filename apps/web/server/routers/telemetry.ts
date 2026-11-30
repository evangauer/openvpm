import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@openpims/db/client";
import { telemetrySettings } from "@openpims/db";
import { createRouter, protectedProcedure, requireRole } from "../trpc";
import { withSystem } from "@/lib/tenant-db";
import {
  buildLocalTelemetryPayload,
  ensureTelemetrySettings,
} from "@/lib/telemetry/collect";
import { telemetryAvailability } from "@/lib/telemetry/config";

const adminProcedure = protectedProcedure.use(requireRole("admin"));

/**
 * "Share anonymous usage statistics" for self-hosted installations. The
 * setting belongs to the whole installation; any practice administrator on
 * it can see the exact payload and turn sharing on or off.
 */
export const telemetryRouter = createRouter({
  settings: adminProcedure.query(async () => {
    const availability = telemetryAvailability();
    if (!availability.available) {
      return {
        available: false as const,
        reason: availability.reason,
      };
    }
    const { settings, payload } = await buildLocalTelemetryPayload(db);
    return {
      available: true as const,
      endpoint: availability.endpoint,
      enabled: settings.sharingEnabled,
      changedAt: settings.sharingChangedAt,
      lastSentAt: settings.lastSentAt,
      lastStatus: settings.lastStatus,
      preview: payload,
    };
  }),

  setEnabled: adminProcedure
    .input(z.object({ enabled: z.boolean() }).strict())
    .mutation(async ({ input }) => {
      const availability = telemetryAvailability();
      if (!availability.available) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            availability.reason === "cloud"
              ? "OpenVPM Cloud does not send usage statistics."
              : "Usage statistics are turned off for this installation.",
        });
      }
      await withSystem(db, async (tx) => {
        await ensureTelemetrySettings(tx);
        await tx
          .update(telemetrySettings)
          .set({ sharingEnabled: input.enabled, sharingChangedAt: new Date() })
          .where(eq(telemetrySettings.singleton, true));
      });
      return { enabled: input.enabled };
    }),
});
