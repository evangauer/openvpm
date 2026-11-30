import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  careReminders,
  clients,
  communications,
  emailSuppressions,
  patients,
  practices,
  users,
} from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { formatDateInputForTimeZone } from "@/lib/date-input";
import {
  clinicalDateInput,
  clinicalTextInput,
} from "@/lib/records/clinical-inputs";
import { sendCareReminder } from "@/lib/email";
import { sendCareReminderSms } from "@/lib/sms";
import {
  emailSuppressionSendBlockMessage,
  normalizeEmailSuppressionAddress,
} from "@/lib/email-suppression";
import { assertOutboundEmailAllowed } from "@/lib/outbound-email-security";
import { withDurableSmsCommunication } from "@/lib/messaging/durable-sms-communication";
import {
  lockPracticeForExternalSideEffects,
  RECOVERY_HOLD_BLOCK_MESSAGE,
} from "@/lib/recovery-hold";
import { createRouter, protectedProcedure, requireRole } from "../trpc";
import {
  careReminderDeliveryContext,
  careReminderDeliveryDecision,
  careReminderDeliveryPreview,
  loadCareReminderCandidate,
} from "@/lib/care-reminder-preview";

const manageProcedure = protectedProcedure.use(
  requireRole("admin", "veterinarian", "technician", "front_desk"),
);
const reminderTitleInput = clinicalTextInput("Reminder title", 255);
const reminderNotesInput = z
  .string()
  .trim()
  .max(4000, "Reminder notes must be at most 4,000 characters.")
  .optional()
  .transform((value) => value || undefined);
const expectedUpdatedAtInput = z.string().datetime();
const careReminderDismisser = alias(users, "care_reminder_dismisser");
const careReminderAssignee = alias(users, "care_reminder_assignee");
function nextReminderTimestamp(current: Date) {
  return new Date(Math.max(Date.now(), current.getTime() + 1));
}
async function lockReminderPractice(db: Database, practiceId: string) {
  if (!(await lockPracticeForExternalSideEffects(db, practiceId))) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: RECOVERY_HOLD_BLOCK_MESSAGE,
    });
  }
  return activePractice(db, practiceId);
}
const outreachInput = z.object({
  reminderId: z.string().guid(),
  channel: z.enum(["email", "sms"]),
  requestId: z.string().guid(),
  previewFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});
const dismissalInput = z
  .object({
    items: z
      .array(
        z.object({
          id: z.string().guid(),
          expectedUpdatedAt: expectedUpdatedAtInput,
        }),
      )
      .min(1)
      .max(100),
    dismissed: z.boolean(),
    reason: z.string().trim().max(500).optional(),
  })
  .superRefine((input, ctx) => {
    if (input.dismissed && (!input.reason || input.reason.length < 3)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reason"],
        message: "Explain why these reminders are invalid.",
      });
    }
    if (
      new Set(input.items.map((item) => item.id)).size !== input.items.length
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["items"],
        message: "Choose each reminder at most once.",
      });
    }
  });

async function activePractice(
  db: Pick<Database, "select">,
  practiceId: string,
) {
  const [practice] = await db
    .select({ id: practices.id, timezone: practices.timezone })
    .from(practices)
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)))
    .limit(1);
  if (!practice) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Practice not found" });
  }
  return practice;
}

function careReminderOutreachDedupeKey(
  practiceId: string,
  channel: "email" | "sms",
  requestId: string,
): string {
  return `${channel}:care-reminder:${practiceId}:${requestId}`;
}

export const careRemindersRouter = createRouter({
  list: protectedProcedure
    .input(
      z
        .object({
          status: z
            .enum(["open", "completed", "dismissed", "snoozed", "all"])
            .default("open"),
          due: z.enum(["all", "overdue", "upcoming"]).default("all"),
          patientId: z.string().guid().optional(),
          limit: z.number().int().min(1).max(1000).default(500),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const practice = await activePractice(ctx.db, ctx.practiceId);
      const today = formatDateInputForTimeZone(
        new Date(),
        practice.timezone ?? null,
      );
      const status = input?.status ?? "open";
      const due = input?.due ?? "all";
      const conditions = [
        eq(careReminders.practiceId, ctx.practiceId),
        eq(patients.practiceId, ctx.practiceId),
        eq(clients.practiceId, ctx.practiceId),
        isNull(careReminders.deletedAt),
        isNull(patients.deletedAt),
        isNull(clients.deletedAt),
      ];
      if (status !== "all")
        conditions.push(
          eq(careReminders.status, status === "snoozed" ? "open" : status),
        );
      const awake = or(
        isNull(careReminders.snoozedUntil),
        lte(careReminders.snoozedUntil, today),
      );
      if (status === "open") conditions.push(awake!);
      if (status === "snoozed")
        conditions.push(gt(careReminders.snoozedUntil, today));
      if (due === "overdue") conditions.push(lte(careReminders.dueDate, today));
      if (due === "upcoming") conditions.push(gt(careReminders.dueDate, today));
      if (input?.patientId) {
        conditions.push(eq(careReminders.patientId, input.patientId));
      }

      const items = await ctx.db
        .select({
          id: careReminders.id,
          patientId: careReminders.patientId,
          patientName: patients.name,
          patientStatus: patients.status,
          species: patients.species,
          clientId: clients.id,
          clientName: sql<string>`${clients.firstName} || ' ' || ${clients.lastName}`,
          clientEmail: clients.email,
          clientPhone: clients.phone,
          clientSmsConsent: clients.smsConsent,
          smsConsentAt: clients.smsConsentAt,
          smsConsentSource: clients.smsConsentSource,
          smsConsentDisclosure: clients.smsConsentDisclosure,
          preferredContactMethod: clients.preferredContactMethod,
          emailSuppressionReason: emailSuppressions.reason,
          title: careReminders.title,
          notes: careReminders.notes,
          dueDate: careReminders.dueDate,
          snoozedUntil: careReminders.snoozedUntil,
          assignedTo: careReminders.assignedTo,
          assignedToName: careReminderAssignee.name,
          status: careReminders.status,
          imported: sql<boolean>`${careReminders.externalSource} is not null`,
          completedAt: careReminders.completedAt,
          dismissedAt: careReminders.dismissedAt,
          dismissalReason: careReminders.dismissalReason,
          dismissedByName: careReminderDismisser.name,
          createdAt: careReminders.createdAt,
          updatedAt: careReminders.updatedAt,
        })
        .from(careReminders)
        .innerJoin(patients, eq(careReminders.patientId, patients.id))
        .innerJoin(clients, eq(patients.clientId, clients.id))
        .leftJoin(
          careReminderDismisser,
          and(
            eq(careReminders.dismissedBy, careReminderDismisser.id),
            eq(careReminderDismisser.practiceId, ctx.practiceId),
          ),
        )
        .leftJoin(
          emailSuppressions,
          and(
            eq(emailSuppressions.practiceId, ctx.practiceId),
            sql`${emailSuppressions.email} = lower(trim(${clients.email}))`,
            isNull(emailSuppressions.deletedAt),
          ),
        )
        .leftJoin(
          careReminderAssignee,
          and(
            eq(careReminders.assignedTo, careReminderAssignee.id),
            eq(careReminderAssignee.practiceId, ctx.practiceId),
          ),
        )
        .where(and(...conditions))
        .orderBy(
          status === "completed"
            ? desc(careReminders.completedAt)
            : status === "dismissed"
              ? desc(careReminders.dismissedAt)
              : asc(careReminders.dueDate),
          asc(careReminders.id),
        )
        .limit(input?.limit ?? 500);

      const [counts] = await ctx.db
        .select({
          open: sql<number>`count(*) filter (where ${careReminders.status} = 'open' and ${awake})::int`,
          overdue: sql<number>`count(*) filter (where ${careReminders.status} = 'open' and ${awake} and ${careReminders.dueDate} <= ${today})::int`,
          upcoming: sql<number>`count(*) filter (where ${careReminders.status} = 'open' and ${awake} and ${careReminders.dueDate} > ${today})::int`,
          snoozed: sql<number>`count(*) filter (where ${careReminders.status} = 'open' and ${careReminders.snoozedUntil} > ${today})::int`,
          completed: sql<number>`count(*) filter (where ${careReminders.status} = 'completed')::int`,
          dismissed: sql<number>`count(*) filter (where ${careReminders.status} = 'dismissed')::int`,
        })
        .from(careReminders)
        .innerJoin(
          patients,
          and(
            eq(careReminders.patientId, patients.id),
            eq(patients.practiceId, ctx.practiceId),
            isNull(patients.deletedAt),
          ),
        )
        .innerJoin(
          clients,
          and(
            eq(patients.clientId, clients.id),
            eq(clients.practiceId, ctx.practiceId),
            isNull(clients.deletedAt),
          ),
        )
        .where(
          and(
            eq(careReminders.practiceId, ctx.practiceId),
            isNull(careReminders.deletedAt),
          ),
        );

      const deliveryContext = await careReminderDeliveryContext(
        ctx.db,
        ctx.practiceId,
        items.map((item) => item.clientPhone),
      );
      return {
        today,
        counts: counts ?? {
          open: 0,
          overdue: 0,
          upcoming: 0,
          snoozed: 0,
          completed: 0,
          dismissed: 0,
        },
        items: items.map((item) => ({
          ...item,
          texting: careReminderDeliveryDecision(
            {
              ...item,
              reminderId: item.id,
              practiceId: ctx.practiceId,
              smsConsent: item.clientSmsConsent,
              lastContactedAt: null,
            },
            "sms",
            deliveryContext,
          ),
        })),
      };
    }),

  assignees: manageProcedure.query(async ({ ctx }) => {
    await activePractice(ctx.db, ctx.practiceId);
    return ctx.db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(users)
      .where(
        and(
          eq(users.practiceId, ctx.practiceId),
          isNull(users.deletedAt),
          inArray(users.role, [
            "admin",
            "veterinarian",
            "technician",
            "front_desk",
          ]),
        ),
      )
      .orderBy(asc(users.name), asc(users.id));
  }),

  update: manageProcedure
    .input(
      z.object({
        id: z.string().guid(),
        expectedUpdatedAt: expectedUpdatedAtInput,
        title: reminderTitleInput,
        notes: reminderNotesInput,
        dueDate: clinicalDateInput("Due date"),
        assignedTo: z.string().guid().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        await lockReminderPractice(tx as unknown as Database, ctx.practiceId);
        const [current] = await tx
          .select({
            id: careReminders.id,
            status: careReminders.status,
            updatedAt: careReminders.updatedAt,
            assignedTo: careReminders.assignedTo,
          })
          .from(careReminders)
          .innerJoin(
            patients,
            and(
              eq(patients.id, careReminders.patientId),
              eq(patients.practiceId, ctx.practiceId),
              isNull(patients.deletedAt),
            ),
          )
          .innerJoin(
            clients,
            and(
              eq(clients.id, patients.clientId),
              eq(clients.practiceId, ctx.practiceId),
              isNull(clients.deletedAt),
            ),
          )
          .where(
            and(
              eq(careReminders.id, input.id),
              eq(careReminders.practiceId, ctx.practiceId),
              isNull(careReminders.deletedAt),
            ),
          )
          .limit(1)
          .for("update", { of: careReminders });
        if (!current)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Care reminder not found",
          });
        if (current.status !== "open")
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Reopen this reminder before editing it.",
          });
        if (
          current.updatedAt.getTime() !==
          new Date(input.expectedUpdatedAt).getTime()
        )
          throw new TRPCError({
            code: "CONFLICT",
            message: "This reminder changed. Refresh before editing it.",
          });
        if (input.assignedTo && input.assignedTo !== current.assignedTo) {
          const [assignee] = await tx
            .select({ id: users.id })
            .from(users)
            .where(
              and(
                eq(users.id, input.assignedTo),
                eq(users.practiceId, ctx.practiceId),
                isNull(users.deletedAt),
                inArray(users.role, [
                  "admin",
                  "veterinarian",
                  "technician",
                  "front_desk",
                ]),
              ),
            )
            .limit(1)
            .for("share");
          if (!assignee)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Choose an active staff member from this clinic.",
            });
        }
        const [updated] = await tx
          .update(careReminders)
          .set({
            title: input.title,
            notes: input.notes ?? null,
            dueDate: input.dueDate,
            assignedTo: input.assignedTo,
            updatedAt: nextReminderTimestamp(current.updatedAt),
          })
          .where(
            and(
              eq(careReminders.id, current.id),
              eq(careReminders.practiceId, ctx.practiceId),
            ),
          )
          .returning();
        return updated!;
      }),
    ),

  snooze: manageProcedure
    .input(
      z.object({
        id: z.string().guid(),
        expectedUpdatedAt: expectedUpdatedAtInput,
        until: clinicalDateInput("Snooze until").nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        const practice = await lockReminderPractice(
          tx as unknown as Database,
          ctx.practiceId,
        );
        const today = formatDateInputForTimeZone(new Date(), practice.timezone);
        if (input.until && input.until <= today)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Choose a future date or resume this reminder now.",
          });
        const [current] = await tx
          .select({
            id: careReminders.id,
            status: careReminders.status,
            updatedAt: careReminders.updatedAt,
          })
          .from(careReminders)
          .innerJoin(
            patients,
            and(
              eq(patients.id, careReminders.patientId),
              eq(patients.practiceId, ctx.practiceId),
              isNull(patients.deletedAt),
            ),
          )
          .innerJoin(
            clients,
            and(
              eq(clients.id, patients.clientId),
              eq(clients.practiceId, ctx.practiceId),
              isNull(clients.deletedAt),
            ),
          )
          .where(
            and(
              eq(careReminders.id, input.id),
              eq(careReminders.practiceId, ctx.practiceId),
              isNull(careReminders.deletedAt),
            ),
          )
          .limit(1)
          .for("update", { of: careReminders });
        if (!current)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Care reminder not found",
          });
        if (current.status !== "open")
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Only open reminders can be snoozed.",
          });
        if (
          current.updatedAt.getTime() !==
          new Date(input.expectedUpdatedAt).getTime()
        )
          throw new TRPCError({
            code: "CONFLICT",
            message: "This reminder changed. Refresh before snoozing it.",
          });
        const [updated] = await tx
          .update(careReminders)
          .set({
            snoozedUntil: input.until,
            updatedAt: nextReminderTimestamp(current.updatedAt),
          })
          .where(
            and(
              eq(careReminders.id, current.id),
              eq(careReminders.practiceId, ctx.practiceId),
            ),
          )
          .returning();
        return updated!;
      }),
    ),

  create: manageProcedure
    .input(
      z.object({
        patientId: z.string().guid(),
        title: reminderTitleInput,
        notes: reminderNotesInput,
        dueDate: clinicalDateInput("Due date"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await lockReminderPractice(ctx.db, ctx.practiceId);
      const [patient] = await ctx.db
        .select({ id: patients.id })
        .from(patients)
        .innerJoin(
          clients,
          and(
            eq(clients.id, patients.clientId),
            eq(clients.practiceId, ctx.practiceId),
            isNull(clients.deletedAt),
          ),
        )
        .where(
          and(
            eq(patients.id, input.patientId),
            eq(patients.practiceId, ctx.practiceId),
            isNull(patients.deletedAt),
          ),
        )
        .limit(1);
      if (!patient) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Patient not found",
        });
      }
      const [reminder] = await ctx.db
        .insert(careReminders)
        .values({
          practiceId: ctx.practiceId,
          patientId: input.patientId,
          title: input.title,
          notes: input.notes ?? null,
          dueDate: input.dueDate,
          createdBy: ctx.user.id,
        })
        .returning();
      return reminder!;
    }),

  previewOutreach: manageProcedure
    .input(
      z.object({
        reminderId: z.string().guid(),
        channel: z.enum(["email", "sms"]),
      }),
    )
    .query(async ({ ctx, input }) => {
      const reminder = await loadCareReminderCandidate(
        ctx.db,
        ctx.practiceId,
        input.reminderId,
      );
      const context = await careReminderDeliveryContext(
        ctx.db,
        ctx.practiceId,
        [reminder.clientPhone],
      );
      return careReminderDeliveryPreview(reminder, input.channel, context);
    }),

  sendOutreach: manageProcedure
    .input(outreachInput)
    .mutation(async ({ ctx, input }) => {
      const outcome = await ctx.db.transaction(async (tx) => {
        const db = tx as unknown as Database;
        if (!(await lockPracticeForExternalSideEffects(db, ctx.practiceId))) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: RECOVERY_HOLD_BLOCK_MESSAGE,
          });
        }

        // Serialize deliberate sends without holding a reminder/patient/client
        // row across the separate SMS dispatcher transaction.
        await db.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`care-reminder-outreach:${ctx.practiceId}:${input.reminderId}`}, 0))`,
        );
        const reminder = await loadCareReminderCandidate(
          db,
          ctx.practiceId,
          input.reminderId,
          input.channel === "email" ? "delivery" : false,
        );
        const context = await careReminderDeliveryContext(db, ctx.practiceId, [
          reminder.clientPhone,
        ]);
        const preview = careReminderDeliveryPreview(
          reminder,
          input.channel,
          context,
        );
        if (preview.fingerprint !== input.previewFingerprint)
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This reminder or recipient changed. Refresh the preview and review it before sending.",
          });
        if (!preview.eligible)
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: preview.reason ?? "This reminder cannot be sent.",
          });
        const { clientName } = reminder;
        const { subject, content, dueLabel: dueDate } = preview;
        const dedupeKey = careReminderOutreachDedupeKey(
          ctx.practiceId,
          input.channel,
          input.requestId,
        );
        const email = normalizeEmailSuppressionAddress(reminder.clientEmail);
        if (input.channel === "email") {
          if (!email)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Client does not have an email address on file",
            });
          if (reminder.emailSuppressionReason)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: emailSuppressionSendBlockMessage(
                reminder.emailSuppressionReason,
              ),
            });
          await assertOutboundEmailAllowed({
            practiceId: ctx.practiceId,
            practiceCreatedAt: ctx.user.practiceCreatedAt,
            userId: ctx.user.id,
            userEmailVerifiedAt: ctx.user.emailVerifiedAt,
            practiceInPreview: ctx.user.practiceInPreview,
            ip: ctx.ip,
            operation: "care_reminder",
          });
        }

        const insertCommunication = async (
          db: Pick<Database, "insert" | "select">,
        ) => {
          const [inserted] = await db
            .insert(communications)
            .values({
              practiceId: ctx.practiceId,
              clientId: reminder.clientId,
              channel: input.channel,
              direction: "outbound",
              subject: input.channel === "email" ? subject : null,
              content,
              status: "pending",
              dedupeKey,
              careReminderDelivery: {
                reminderId: reminder.reminderId,
                patientId: reminder.patientId,
                recipient: preview.recipient!,
                previewFingerprint: preview.fingerprint,
              },
            })
            .onConflictDoNothing({ target: communications.dedupeKey })
            .returning();
          if (inserted) return { communication: inserted, replayed: false };

          const [existing] = await db
            .select()
            .from(communications)
            .where(
              and(
                eq(communications.practiceId, ctx.practiceId),
                eq(communications.dedupeKey, dedupeKey),
                eq(communications.clientId, reminder.clientId),
                eq(communications.channel, input.channel),
                eq(communications.direction, "outbound"),
                isNull(communications.deletedAt),
              ),
            )
            .limit(1);
          if (!existing) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Reminder request ID is already in use.",
            });
          }
          if (
            existing.careReminderDelivery?.previewFingerprint !==
              preview.fingerprint ||
            existing.careReminderDelivery?.recipient !== preview.recipient ||
            existing.content !== content ||
            (existing.subject ?? null) !==
              (input.channel === "email" ? subject : null)
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Reminder request ID was already used for different reminder data.",
            });
          }
          return { communication: existing, replayed: true };
        };

        // Both email and SMS claims survive a lost response or outer rollback.
        // A fresh operation cannot supersede an unresolved provider outcome.
        const prior = await withDurableSmsCommunication(
          ctx.practiceId,
          async (durable) =>
            durable
              .select()
              .from(communications)
              .where(
                and(
                  eq(communications.practiceId, ctx.practiceId),
                  eq(communications.direction, "outbound"),
                  sql`${communications.careReminderDelivery}->>'reminderId' = ${reminder.reminderId}`,
                  isNull(communications.deletedAt),
                ),
              )
              .orderBy(desc(communications.createdAt)),
        );
        const exactOperation = prior.find((row) => row.dedupeKey === dedupeKey);
        if (
          exactOperation &&
          exactOperation.careReminderDelivery?.previewFingerprint !==
            preview.fingerprint
        )
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This operation was already used for a different recipient or reminder revision. Review its inbox result before starting another send.",
          });
        const unresolved = prior.find(
          (row) =>
            row.status === "pending" ||
            row.reminderOutcome === "outcome_unknown",
        );
        if (unresolved)
          return {
            success: false as const,
            outcome: "outcome_unknown" as const,
            error:
              "A reminder send is still processing or its provider outcome is unknown. Check the inbox and ask support to reconcile it before resending.",
          };
        const accepted = prior.find(
          (row) =>
            row.careReminderDelivery?.previewFingerprint ===
              preview.fingerprint &&
            ["sent", "delivered", "read"].includes(row.status),
        );
        if (accepted)
          return {
            success: true as const,
            channel: input.channel,
            replayed: true,
            recordedOnly:
              accepted.providerMessageId?.startsWith("dev-console") ?? false,
          };
        const claim = await withDurableSmsCommunication(
          ctx.practiceId,
          insertCommunication,
        );
        const communication = claim.communication;
        if (claim.replayed)
          return {
            success: false as const,
            outcome: "definite_failure" as const,
            error:
              "This reminder delivery failed. Review the preview before retrying.",
          };

        const result =
          input.channel === "email"
            ? await sendCareReminder({
                to: email!,
                clientName,
                patientName: reminder.patientName,
                reminderTitle: reminder.title,
                dueDate,
                practiceName: context.practice.name,
                practicePhone: context.practice.phone ?? undefined,
                practiceAddress: context.practice.address ?? undefined,
                idempotencyKey: dedupeKey,
              })
            : await sendCareReminderSms({
                to: reminder.clientPhone!,
                patientName: reminder.patientName,
                reminderTitle: reminder.title,
                dueDate,
                practiceName: context.practice.name,
                practicePhone: context.practice.phone ?? undefined,
                practiceId: ctx.practiceId,
                locationId: context.sender!.locationId,
                clientId: reminder.clientId,
                communicationId: communication.id,
                sourceId: reminder.reminderId,
                idempotencyKey: dedupeKey,
              });

        const ambiguous =
          !result.success && result.outcome === "outcome_unknown";
        const project = (db: Pick<Database, "update">) =>
          db
            .update(communications)
            .set({
              status: result.success
                ? "sent"
                : ambiguous
                  ? "pending"
                  : "failed",
              reminderOutcome: ambiguous ? "outcome_unknown" : null,
              providerMessageId: result.success
                ? "sid" in result
                  ? result.sid
                  : result.id
                : undefined,
            })
            .where(
              and(
                eq(communications.id, communication.id),
                eq(communications.practiceId, ctx.practiceId),
                eq(communications.status, "pending"),
                isNull(communications.deletedAt),
              ),
            );
        await withDurableSmsCommunication(ctx.practiceId, project);
        if (!result.success)
          return {
            success: false as const,
            outcome: ambiguous
              ? ("outcome_unknown" as const)
              : ("definite_failure" as const),
            error: ambiguous
              ? "The provider outcome is unknown. Do not resend until support reconciles the inbox record."
              : (result.error ?? "Could not send care reminder"),
          };
        return {
          success: true as const,
          channel: input.channel,
          replayed: false,
          recordedOnly: "provider" in result && result.provider === "console",
        };
      });
      return outcome;
    }),

  setCompleted: manageProcedure
    .input(
      z.object({
        id: z.string().guid(),
        completed: z.boolean(),
        expectedUpdatedAt: expectedUpdatedAtInput,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return ctx.db.transaction(async (tx) => {
        await lockReminderPractice(tx as unknown as Database, ctx.practiceId);
        const [current] = await tx
          .select({
            id: careReminders.id,
            status: careReminders.status,
            updatedAt: careReminders.updatedAt,
          })
          .from(careReminders)
          .where(
            and(
              eq(careReminders.id, input.id),
              eq(careReminders.practiceId, ctx.practiceId),
              isNull(careReminders.deletedAt),
            ),
          )
          .limit(1)
          .for("update");
        if (!current) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Care reminder not found",
          });
        }
        const targetStatus = input.completed ? "completed" : "open";
        if (current.status === "dismissed") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Restore this dismissed reminder before completing it.",
          });
        }
        if (current.status === targetStatus) return current;
        if (
          current.updatedAt.getTime() !==
          new Date(input.expectedUpdatedAt).getTime()
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This reminder changed. Refresh before updating it.",
          });
        }
        const now = nextReminderTimestamp(current.updatedAt);
        const [updated] = await tx
          .update(careReminders)
          .set({
            status: targetStatus,
            snoozedUntil: null,
            completedAt: input.completed ? now : null,
            completedBy: input.completed ? ctx.user.id : null,
            updatedAt: now,
          })
          .where(
            and(
              eq(careReminders.id, current.id),
              eq(careReminders.practiceId, ctx.practiceId),
              isNull(careReminders.deletedAt),
            ),
          )
          .returning();
        if (!updated) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This reminder changed. Refresh before updating it.",
          });
        }
        return updated;
      });
    }),

  setDismissed: manageProcedure
    .input(dismissalInput)
    .mutation(async ({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        await lockReminderPractice(tx as unknown as Database, ctx.practiceId);
        const ids = input.items.map((item) => item.id);
        const expectedById = new Map(
          input.items.map((item) => [
            item.id,
            new Date(item.expectedUpdatedAt).getTime(),
          ]),
        );
        const current = await tx
          .select({
            id: careReminders.id,
            status: careReminders.status,
            updatedAt: careReminders.updatedAt,
          })
          .from(careReminders)
          .where(
            and(
              inArray(careReminders.id, ids),
              eq(careReminders.practiceId, ctx.practiceId),
              isNull(careReminders.deletedAt),
            ),
          )
          .orderBy(asc(careReminders.id))
          .for("update");
        if (
          current.length !== ids.length ||
          current.some(
            (row) =>
              row.updatedAt.getTime() !== expectedById.get(row.id) ||
              row.status !== (input.dismissed ? "open" : "dismissed"),
          )
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "One or more reminders changed. Refresh before updating them.",
          });
        }
        const now = new Date(
          Math.max(
            Date.now(),
            ...current.map((row) => row.updatedAt.getTime() + 1),
          ),
        );
        const updated = await tx
          .update(careReminders)
          .set({
            status: input.dismissed ? "dismissed" : "open",
            snoozedUntil: null,
            dismissedAt: input.dismissed ? now : null,
            dismissedBy: input.dismissed ? ctx.user.id : null,
            dismissalReason: input.dismissed ? input.reason! : null,
            completedAt: null,
            completedBy: null,
            updatedAt: now,
          })
          .where(
            and(
              inArray(careReminders.id, ids),
              eq(careReminders.practiceId, ctx.practiceId),
              eq(careReminders.status, input.dismissed ? "open" : "dismissed"),
              isNull(careReminders.deletedAt),
            ),
          )
          .returning({ id: careReminders.id });
        if (updated.length !== ids.length) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "One or more reminders changed. Refresh before updating them.",
          });
        }
        return { id: updated[0]!.id, ids: updated.map((row) => row.id) };
      }),
    ),
});
