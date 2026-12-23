import { TRPCError } from "@trpc/server";
import { unstable_noStore as noStore } from "next/cache";
import { db } from "@openpims/db/client";
import { createRouter, protectedProcedure } from "../trpc";
import { isPlatformAdmin } from "@/lib/platform-admin";
import { loadCommunityCheckins } from "@/lib/community/checkins";
import { loadPlatformActivity } from "@/lib/admin/platform-activity";
import { loadSelfHostedInstanceSummary } from "@/lib/admin/self-hosted-instances";

/**
 * Platform-operator reads (PLATFORM_ADMIN_EMAILS), same gate as the admin
 * router. The metadata lets these queries skip the unused tenant transaction
 * so they never hold a pooled connection while opening their system scope.
 */
const operatorReadProcedure = protectedProcedure
  .meta({ platformAdminRead: true })
  .use(async ({ ctx, next }) => {
    if (!isPlatformAdmin(ctx.session?.user?.email)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Platform admin access only.",
      });
    }
    return next();
  });

/**
 * Operator-only adoption reporting. Kept apart from the main admin router so
 * each view can evolve on its own. Every read opens its own system scope.
 */
export const platformActivityRouter = createRouter({
  /** Weekly/monthly active staff and practices, signups by country. */
  activity: operatorReadProcedure.query(() => {
    noStore();
    return loadPlatformActivity(db);
  }),

  /** Voluntary responses, independent of installation statistics. */
  communityCheckins: operatorReadProcedure.query(() => {
    noStore();
    return loadCommunityCheckins(db);
  }),

  /** Opted-in self-hosted installations seen in the last 30 days. */
  selfHostedInstances: operatorReadProcedure.query(() => {
    noStore();
    return loadSelfHostedInstanceSummary(db);
  }),
});
