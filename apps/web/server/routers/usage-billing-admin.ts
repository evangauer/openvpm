import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { unstable_noStore as noStore } from "next/cache";
import { db } from "@openpims/db/client";
import { createRouter, protectedProcedure } from "../trpc";
import { isPlatformAdmin } from "@/lib/platform-admin";
import {
  loadUsageBillingReport,
  USAGE_BILLING_WINDOWS,
  type UsageBillingWindow,
} from "@/lib/admin/usage-billing";

/**
 * Platform-operator reads (PLATFORM_ADMIN_EMAILS), same gate as the admin
 * router. The metadata lets these queries skip the unused tenant transaction.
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

/** Operator-only usage billing reporting, kept apart from the admin router. */
export const usageBillingAdminRouter = createRouter({
  report: operatorReadProcedure
    .input(
      z
        .object({
          days: z
            .number()
            .int()
            .refine((days): days is UsageBillingWindow =>
              (USAGE_BILLING_WINDOWS as readonly number[]).includes(days),
            )
            .default(30),
        })
        .strict()
        .optional(),
    )
    .query(({ input }) => {
      noStore();
      return loadUsageBillingReport(db, {
        windowDays: (input?.days ?? 30) as UsageBillingWindow,
      });
    }),
});
