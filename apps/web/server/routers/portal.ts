import { loadOwnerInvoice } from "@/lib/billing/owner-invoice";
import { appointmentClientRequestSql } from "@/lib/booking/request-origin";
import { ownerInvoicePatientVisible } from "@/lib/billing/owner-invoice-access";
import { invoiceLocaleSql } from "@/lib/billing/invoice-locale";
import { loadOwnerShare, lastOwnerShare } from "@/lib/owner-documents/service";
import { ownerDocumentShares } from "@openpims/db";
import { submitOwnerRequest } from "@/lib/portal/owner-requests";
import { ownerRequests } from "@openpims/db";
import { bookingIntakeSubmissions } from "@openpims/db";
import { bookingIntakeAnswers } from "@/lib/booking/request-policy";
import { z } from "zod";
import { eq, and, isNull, desc, sql, ne } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { createRouter, portalProcedure, publicProcedure } from "../trpc";
import {
  clients,
  patients,
  patientWeights,
  patientAllergies,
  vaccinationRecords,
  prescriptions,
  appointments,
  appointmentTypes,
  invoiceAdjustments,
  invoices,
  communications,
  practices,
  locations,
  bookingPages,
  clinicalRecordCorrections,
} from "@openpims/db";
import { users } from "@openpims/db";
import { rateLimit } from "@/lib/rate-limit";
import {
  appointmentCreatedWebhookPayload,
  dispatchAppointmentWebhookAfterCommit,
} from "@/lib/appointment-webhooks";
import { recordActivationAfterAppointmentCreated } from "@/lib/funnel-events-server";
import {
  assertSlotWithinPortalBookingHours,
  buildRequestedSlot,
  filterFutureOpenSlots,
  PORTAL_BOOKING_MAX_DURATION_MINUTES,
  PORTAL_BOOKING_MIN_DURATION_MINUTES,
  PORTAL_BOOKING_REASON_MAX_LENGTH,
  portalBookingWindow,
} from "@/lib/portal/booking";
import {
  findOpenSlotsAcrossWindows,
  intersectAvailabilityWindows,
  slotFitsAvailability,
} from "@/lib/scheduling/availability";
import { providerCoverageForDate } from "@/lib/scheduling/provider-availability";
import { billingEnforced, hasHostedFullAccess } from "@/lib/billing/plans";
import { getChargeableStripeConnectAccountId } from "@/lib/billing/payment-accounts";
import { clinicalDateInput } from "@/lib/records/clinical-inputs";
import {
  PORTAL_ACCESS_TOKEN_MAX_LENGTH,
  portalRateLimitKey,
} from "@/lib/portal/tokens";
import {
  centsToMoney,
  invoiceBalanceCents,
  moneyToCents,
} from "@/lib/billing/invoice-balance";
import {
  INVOICE_PAYMENT_TOKEN_MAX_LENGTH,
  verifyInvoicePaymentToken,
} from "@/lib/billing/invoice-payment-tokens";
import { COMMUNICATION_CONTENT_MAX_LENGTH } from "@/lib/communications/policy";
import { latestAssignedToForClient } from "@/lib/communications/assignment";
import { stripeConfigured } from "@/lib/stripe-config";
import { not, inArray, lt, gt } from "drizzle-orm";
import { gte, or } from "drizzle-orm";
import { formatDateInputForTimeZone } from "@/lib/date-input";
import {
  listActiveAppointmentLocations,
  resolveAppointmentLocation,
  takeAppointmentSchedulingLock,
} from "@/lib/scheduling/location";
import { normalizePortalBrandColor } from "@/lib/portal/branding";

import { parseBookingPageConfig, bookingWindowForDate, isDateWithinBookingWindow, minimumBookableInstant } from "@/lib/booking/page-config";
import { previsitIntakeInput } from "@/lib/booking/previsit-intake";
import { assertBookingType, assertBookingSlot, validateBookingIntake } from "@/lib/booking/request-policy";

async function portalBookingPolicy(db: any, practiceId: string) {
  const pages = await db.select({ config: bookingPages.config }).from(bookingPages)
    .where(and(eq(bookingPages.practiceId, practiceId), eq(bookingPages.published, true), isNull(bookingPages.deletedAt)))
    .for("share");
  // Do not guess between conflicting public policies.
  if (pages.length !== 1) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Online appointment requests are unavailable. Please contact the clinic." });
  return parseBookingPageConfig(pages[0].config);
}

const portalBookingDateInput = clinicalDateInput("Booking date");
const portalBookingTimeInput = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, {
  message: "Booking time must be in 24-hour HH:MM format.",
});
const invoicePaymentTokenInput = z
  .string()
  .trim()
  .min(1)
  .max(INVOICE_PAYMENT_TOKEN_MAX_LENGTH);
// Transitional input compatibility only. Browser sessions are mandatory and
// this value is never used for authentication; current clients send no token.
const portalTokenCompatibilityInput = z
  .string()
  .trim()
  .min(1)
  .max(PORTAL_ACCESS_TOKEN_MAX_LENGTH)
  .optional();
const portalMessageContentInput = z
  .string()
  .trim()
  .min(1, "Message content is required")
  .max(
    COMMUNICATION_CONTENT_MAX_LENGTH,
    `Message content must be at most ${COMMUNICATION_CONTENT_MAX_LENGTH} characters.`,
  );
const PORTAL_READ_RATE_LIMIT = {
  limit: 120,
  windowMs: 15 * 60 * 1000,
  message:
    "Too many portal requests. Please try again later or call the clinic.",
};
const PORTAL_READ_IP_RATE_LIMIT = {
  limit: 300,
  windowMs: 15 * 60 * 1000,
  message:
    "Too many portal requests. Please try again later or call the clinic.",
};
const PORTAL_SLOTS_IP_RATE_LIMIT = {
  limit: 120,
  windowMs: 15 * 60 * 1000,
  message:
    "Too many availability requests. Please try again later or call the clinic.",
};
const PORTAL_BOOK_IP_RATE_LIMIT = {
  limit: 20,
  windowMs: 60 * 60 * 1000,
  message: "Too many requests. Please try again later or call the clinic.",
};
const PORTAL_MESSAGE_IP_RATE_LIMIT = {
  limit: 30,
  windowMs: 60 * 60 * 1000,
  message:
    "Too many portal messages. Please try again later or call the clinic.",
};
const PORTAL_MESSAGE_TOKEN_RATE_LIMIT = {
  limit: 10,
  windowMs: 60 * 60 * 1000,
  message:
    "Too many portal messages. Please try again later or call the clinic.",
};

function activePracticeWhere(practiceId: string) {
  return and(eq(practices.id, practiceId), isNull(practices.deletedAt));
}

function invalidPortalLink(): TRPCError {
  return new TRPCError({
    code: "NOT_FOUND",
    message: "Invalid portal link",
  });
}

async function assertPortalRateLimit(input: {
  key: string;
  limit: number;
  windowMs: number;
  message: string;
}) {
  try {
    const { success } = await rateLimit({
      key: input.key,
      limit: input.limit,
      windowMs: input.windowMs,
    });
    if (success) return;
  } catch (err) {
    console.error("[portal] rate limit failed:", err);
  }

  throw new TRPCError({
    code: "TOO_MANY_REQUESTS",
    message: input.message,
  });
}

async function assertPortalReadRateLimit(sessionId: string) {
  await assertPortalRateLimit({
    key: portalRateLimitKey("portal-read", sessionId),
    ...PORTAL_READ_RATE_LIMIT,
  });
}

async function assertPortalIpRateLimit(
  ip: string | null | undefined,
  input: {
    keyPrefix: string;
    limit: number;
    windowMs: number;
    message: string;
  },
) {
  const clientIp = ip || "unknown";
  await assertPortalRateLimit({
    key: `${input.keyPrefix}:ip:${clientIp}`,
    limit: input.limit,
    windowMs: input.windowMs,
    message: input.message,
  });
}

async function getClientForPortalSession(
  db: any,
  sessionClient: { id: string; practiceId: string },
) {
  const [client] = await db
    .select()
    .from(clients)
    .where(
      and(
        eq(clients.id, sessionClient.id),
        eq(clients.practiceId, sessionClient.practiceId),
        isNull(clients.deletedAt),
      ),
    )
    .limit(1);
  if (!client) throw invalidPortalLink();

  const [practice] = await db
    .select({ id: practices.id })
    .from(practices)
    .where(activePracticeWhere(sessionClient.practiceId))
    .limit(1);
  if (!practice) throw invalidPortalLink();
  return client;
}

async function practiceTimeZone(
  db: any,
  practiceId: string,
): Promise<string | null> {
  const [practice] = await db
    .select({ timezone: practices.timezone })
    .from(practices)
    .where(activePracticeWhere(practiceId))
    .limit(1);
  if (!practice) {
    throw invalidPortalLink();
  }
  return practice.timezone ?? null;
}

async function practicePortalProfile(db: any, practiceId: string) {
  const [practice] = await db
    .select({
      name: practices.name,
      logoUrl: practices.logoUrl,
      address: practices.address,
      phone: practices.phone,
      email: practices.email,
      timezone: practices.timezone,
      settings: practices.settings,
    })
    .from(practices)
    .where(activePracticeWhere(practiceId))
    .limit(1);

  if (!practice) {
    throw invalidPortalLink();
  }

  return {
    name: practice.name?.trim() || "Veterinary Practice",
    logoUrl: practice.logoUrl ?? null,
    brandColor: normalizePortalBrandColor(
      (practice.settings as { brandColor?: unknown } | null)?.brandColor,
    ),
    address: practice.address ?? null,
    phone: practice.phone ?? null,
    email: practice.email ?? null,
    timezone: practice.timezone ?? null,
  };
}

function formatPortalSlotTime(date: Date, timeZone?: string | null): string {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        hour: "2-digit",
        minute: "2-digit",
      }).formatToParts(date);
      const hour = parts.find((part) => part.type === "hour")?.value;
      const minute = parts.find((part) => part.type === "minute")?.value;
      if (hour && minute) return `${hour}:${minute}`;
    } catch {
      // Fall back to the runtime's local time if a saved timezone is invalid.
    }
  }

  return `${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes(),
  ).padStart(2, "0")}`;
}

function formatPortalRequestDateTime(
  date: string,
  time: string,
  timeZone?: string | null,
): string {
  return timeZone ? `${date} ${time} (${timeZone})` : `${date} ${time}`;
}

async function assertPortalWriteAccess(
  db: any,
  practiceId: string,
  action: "booking" | "messaging" = "booking",
) {
  const [practice] = await db
    .select({
      tier: practices.subscriptionTier,
      billingStatus: practices.billingStatus,
      trialEndsAt: practices.trialEndsAt,
    })
    .from(practices)
    .where(activePracticeWhere(practiceId))
    .limit(1);
  if (!practice) {
    throw invalidPortalLink();
  }
  if (!billingEnforced()) return;
  if (
    !hasHostedFullAccess(
      practice.tier,
      practice.billingStatus,
      practice.trialEndsAt,
    )
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        action === "messaging"
          ? "Portal messaging is unavailable until this practice's Cloud subscription is active."
          : "Online booking is unavailable until this practice's Cloud subscription is active.",
    });
  }
}

export const portalRouter = createRouter({
  getOwnerRequests: portalProcedure.input(z.object({patientId:z.string().guid().optional(),targetId:z.string().guid().optional(),state:z.enum(["pending","accepted","declined"]).optional(),kind:z.enum(["appointment","refill"]).optional(),offset:z.number().int().min(0).max(100000).default(0)}).optional()).query(async ({ctx,input}) => {
    await assertPortalReadRateLimit(ctx.portalSessionId);
    const client = await getClientForPortalSession(ctx.db,ctx.portalClient);
    return ctx.db.select({request:ownerRequests,patientName:patients.name,medicationName:prescriptions.medicationName})
      .from(ownerRequests)
      .innerJoin(patients,and(eq(patients.id,ownerRequests.patientId),eq(patients.practiceId,client.practiceId),eq(patients.clientId,client.id),isNull(patients.deletedAt)))
      .leftJoin(prescriptions,and(eq(prescriptions.id,ownerRequests.prescriptionId),eq(prescriptions.practiceId,client.practiceId)))
      .where(and(eq(ownerRequests.practiceId,client.practiceId),eq(ownerRequests.clientId,client.id),input?.patientId ? eq(ownerRequests.patientId,input.patientId) : undefined,input?.targetId ? or(eq(ownerRequests.appointmentId,input.targetId),eq(ownerRequests.prescriptionId,input.targetId)) : undefined,input?.state ? eq(ownerRequests.state,input.state) : undefined,input?.kind === "refill" ? eq(ownerRequests.kind,"refill") : input?.kind === "appointment" ? ne(ownerRequests.kind,"refill") : undefined))
      .orderBy(desc(ownerRequests.submittedAt)).limit(51).offset(input?.offset ?? 0);
  }),
  submitOwnerRequest: portalProcedure.input(z.object({
    operationId:z.string().guid(),patientId:z.string().guid(),targetId:z.string().guid(),kind:z.enum(["cancel","reschedule","refill"]),
    reason:z.string().trim().min(5).max(2000),preferredDate:portalBookingDateInput.optional(),preferredTime:portalBookingTimeInput.optional(),
  }).superRefine((value,ctx)=>{
    if (value.kind === "reschedule" && (!value.preferredDate || !value.preferredTime)) ctx.addIssue({code:"custom",message:"Choose a preferred date and time."});
    if (value.kind !== "reschedule" && (value.preferredDate || value.preferredTime)) ctx.addIssue({code:"custom",message:"Preferred date and time apply only to appointment changes."});
  })).mutation(async ({ctx,input}) => {
    await assertPortalIpRateLimit(ctx.ip,{keyPrefix:"portal-owner-request",...PORTAL_MESSAGE_IP_RATE_LIMIT});
    await assertPortalRateLimit({key:portalRateLimitKey("portal-owner-request",ctx.portalSessionId),limit:15,windowMs:60*60*1000,message:"Too many requests. Please call the clinic."});
    const client = await getClientForPortalSession(ctx.db,ctx.portalClient);
    await assertPortalWriteAccess(ctx.db,client.practiceId,"messaging");
    const timezone = await practiceTimeZone(ctx.db,client.practiceId);
    return ctx.db.transaction(tx => submitOwnerRequest(tx,client,input,timezone));
  }),

  getClient: portalProcedure
    .input(z.object({ token: portalTokenCompatibilityInput }))
    .query(async ({ ctx }) => {
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "portal-read",
        ...PORTAL_READ_IP_RATE_LIMIT,
      });
      await assertPortalReadRateLimit(ctx.portalSessionId);
      const client = await getClientForPortalSession(ctx.db, ctx.portalClient);
      const [practice, appointmentLocations, clientPatients] =
        await Promise.all([
          practicePortalProfile(ctx.db, client.practiceId),
          listActiveAppointmentLocations(ctx.db, client.practiceId),
          ctx.db
            .select({
              id: patients.id,
              name: patients.name,
              species: patients.species,
              breed: patients.breed,
              dob: patients.dob,
              color: patients.color,
              sex: patients.sex,
              photoUrl: patients.photoUrl,
              status: patients.status,
            })
            .from(patients)
            .where(
              and(
                eq(patients.clientId, client.id),
                eq(patients.practiceId, client.practiceId),
                isNull(patients.deletedAt),
                eq(patients.status, "active"),
              ),
            ),
        ]);

      return {
        id: client.id,
        firstName: client.firstName,
        lastName: client.lastName,
        email: client.email,
        phone: client.phone,
        timezone: practice.timezone,
        practice,
        locations: appointmentLocations,
        patients: clientPatients,
      };
    }),

  getPetDetail: portalProcedure
    .input(
      z.object({
        token: portalTokenCompatibilityInput,
        patientId: z.string().guid(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "portal-read",
        ...PORTAL_READ_IP_RATE_LIMIT,
      });
      await assertPortalReadRateLimit(ctx.portalSessionId);
      const client = await getClientForPortalSession(ctx.db, ctx.portalClient);
      const practice = await practicePortalProfile(ctx.db, client.practiceId);
      const practiceToday = formatDateInputForTimeZone(
        new Date(),
        practice.timezone,
      );

      const [patient] = await ctx.db
        .select({
          id: patients.id,
          name: patients.name,
          species: patients.species,
          breed: patients.breed,
          sex: patients.sex,
          dob: patients.dob,
          color: patients.color,
          microchipNumber: patients.microchipNumber,
          photoUrl: patients.photoUrl,
          status: patients.status,
        })
        .from(patients)
        .where(
          and(
            eq(patients.id, input.patientId),
            eq(patients.clientId, client.id),
            eq(patients.practiceId, client.practiceId),
            eq(patients.status, "active"),
            isNull(patients.deletedAt),
          ),
        )
        .limit(1);

      if (!patient) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Pet not found",
        });
      }

      const [weights, allergies, vaccinations, activeRx] = await Promise.all([
        ctx.db
          .select({
            id: patientWeights.id,
            weightKg: patientWeights.weightKg,
            recordedAt: patientWeights.recordedAt,
          })
          .from(patientWeights)
          .innerJoin(
            patients,
            and(
              eq(patientWeights.patientId, patients.id),
              eq(patients.id, input.patientId),
              eq(patients.clientId, client.id),
              eq(patients.practiceId, client.practiceId),
              eq(patients.status, "active"),
              isNull(patients.deletedAt),
            ),
          )
          .where(
            and(
              eq(patientWeights.patientId, input.patientId),
              isNull(patientWeights.deletedAt),
            ),
          )
          .orderBy(desc(patientWeights.recordedAt)),

        ctx.db
          .select({
            id: patientAllergies.id,
            allergen: patientAllergies.allergen,
            reaction: patientAllergies.reaction,
            severity: patientAllergies.severity,
          })
          .from(patientAllergies)
          .innerJoin(
            patients,
            and(
              eq(patientAllergies.patientId, patients.id),
              eq(patients.id, input.patientId),
              eq(patients.clientId, client.id),
              eq(patients.practiceId, client.practiceId),
              eq(patients.status, "active"),
              isNull(patients.deletedAt),
            ),
          )
          .where(
            and(
              eq(patientAllergies.patientId, input.patientId),
              sql`not exists (
                select 1
                from ${clinicalRecordCorrections} as allergy_correction
                where allergy_correction.practice_id = ${client.practiceId}
                  and allergy_correction.patient_allergy_id = ${patientAllergies.id}
              )`,
              isNull(patientAllergies.deletedAt),
            ),
          ),

        ctx.db
          .select({
            id: vaccinationRecords.id,
            vaccineName: vaccinationRecords.vaccineName,
            lotNumber: vaccinationRecords.lotNumber,
            manufacturer: vaccinationRecords.manufacturer,
            administeredAt: vaccinationRecords.administeredAt,
            nextDueDate: vaccinationRecords.nextDueDate,
          })
          .from(vaccinationRecords)
          .innerJoin(
            patients,
            and(
              eq(vaccinationRecords.patientId, patients.id),
              eq(patients.id, input.patientId),
              eq(patients.clientId, client.id),
              eq(patients.practiceId, client.practiceId),
              eq(patients.status, "active"),
              isNull(patients.deletedAt),
            ),
          )
          .where(
            and(
              eq(vaccinationRecords.patientId, input.patientId),
              eq(vaccinationRecords.practiceId, client.practiceId),
              isNull(vaccinationRecords.deletedAt),
              sql`not exists (
                select 1
                from clinical_record_corrections as vaccination_correction
                where vaccination_correction.practice_id = ${client.practiceId}
                  and vaccination_correction.vaccination_record_id = ${vaccinationRecords.id}
              )`,
            ),
          )
          .orderBy(desc(vaccinationRecords.administeredAt)),

        ctx.db
          .select({
            id: prescriptions.id,
            medicationName: prescriptions.medicationName,
            dosage: prescriptions.dosage,
            frequency: prescriptions.frequency,
            startDate: prescriptions.startDate,
            endDate: prescriptions.endDate,
            instructions: prescriptions.instructions,
            status: prescriptions.status,
            refillsRemaining: prescriptions.refillsRemaining,
          })
          .from(prescriptions)
          .innerJoin(
            patients,
            and(
              eq(prescriptions.patientId, patients.id),
              eq(patients.id, input.patientId),
              eq(patients.clientId, client.id),
              eq(patients.practiceId, client.practiceId),
              eq(patients.status, "active"),
              isNull(patients.deletedAt),
            ),
          )
          .where(
            and(
              eq(prescriptions.patientId, input.patientId),
              eq(prescriptions.practiceId, client.practiceId),
              eq(prescriptions.status, "active"),
              or(
                isNull(prescriptions.endDate),
                gte(prescriptions.endDate, practiceToday),
              ),
              isNull(prescriptions.deletedAt),
            ),
          ),
      ]);

      return {
        ...patient,
        clientName: `${client.firstName} ${client.lastName}`,
        timezone: practice.timezone,
        practice,
        weights,
        allergies,
        vaccinations,
        prescriptions: activeRx,
      };
    }),

  getVaccinationCertificateData: portalProcedure
    .input(
      z.object({
        token: portalTokenCompatibilityInput,
        patientId: z.string().guid(),
        vaccinationRecordId: z.string().guid(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "portal-read",
        ...PORTAL_READ_IP_RATE_LIMIT,
      });
      await assertPortalReadRateLimit(ctx.portalSessionId);
      const client = await getClientForPortalSession(ctx.db, ctx.portalClient);

      const [practice, records] = await Promise.all([
        practicePortalProfile(ctx.db, client.practiceId),
        ctx.db
          .select({
            patientName: patients.name,
            species: patients.species,
            breed: patients.breed,
            sex: patients.sex,
            dob: patients.dob,
            color: patients.color,
            vaccinationRecordId: vaccinationRecords.id,
            vaccineName: vaccinationRecords.vaccineName,
            lotNumber: vaccinationRecords.lotNumber,
            manufacturer: vaccinationRecords.manufacturer,
            administeredAt: vaccinationRecords.administeredAt,
            nextDueDate: vaccinationRecords.nextDueDate,
          })
          .from(vaccinationRecords)
          .innerJoin(
            patients,
            and(
              eq(vaccinationRecords.patientId, patients.id),
              eq(patients.practiceId, client.practiceId),
              eq(patients.clientId, client.id),
              eq(patients.status, "active"),
              isNull(patients.deletedAt),
            ),
          )
          .where(
            and(
              eq(vaccinationRecords.id, input.vaccinationRecordId),
              eq(vaccinationRecords.patientId, input.patientId),
              eq(vaccinationRecords.practiceId, client.practiceId),
              isNull(vaccinationRecords.deletedAt),
              sql`not exists (
                select 1
                from clinical_record_corrections as vaccination_correction
                where vaccination_correction.practice_id = ${client.practiceId}
                  and vaccination_correction.vaccination_record_id = ${vaccinationRecords.id}
              )`,
            ),
          )
          .limit(1),
      ]);
      const record = records[0];
      if (!record) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Vaccination certificate is not available",
        });
      }

      return {
        practice,
        clientName: `${client.firstName} ${client.lastName}`.trim(),
        patient: {
          name: record.patientName,
          species: record.species,
          breed: record.breed,
          sex: record.sex,
          dob: record.dob,
          color: record.color,
        },
        vaccination: {
          id: record.vaccinationRecordId,
          vaccineName: record.vaccineName,
          lotNumber: record.lotNumber,
          manufacturer: record.manufacturer,
          administeredAt: record.administeredAt,
          nextDueDate: record.nextDueDate,
        },
      };
    }),

  getAppointments: portalProcedure
    .input(z.object({ token: portalTokenCompatibilityInput }))
    .query(async ({ ctx }) => {
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "portal-read",
        ...PORTAL_READ_IP_RATE_LIMIT,
      });
      await assertPortalReadRateLimit(ctx.portalSessionId);
      const client = await getClientForPortalSession(ctx.db, ctx.portalClient);
      const timezone = await practiceTimeZone(ctx.db, client.practiceId);

      const rows = await ctx.db
        .select({
          id: appointments.id,
          startTime: appointments.startTime,
          endTime: appointments.endTime,
          status: appointments.status,
          isClientRequest: appointmentClientRequestSql(),
          patientId: patients.id,
          patientName: patients.name,
          patientSpecies: patients.species,
          doctorName: users.name,
          typeName: appointmentTypes.name,
          locationName: locations.name,
          locationId: appointments.locationId,
        })
        .from(appointments)
        .leftJoin(
          patients,
          and(
            eq(appointments.patientId, patients.id),
            eq(patients.clientId, client.id),
            eq(patients.practiceId, client.practiceId),
            isNull(patients.deletedAt),
          ),
        )
        .leftJoin(
          users,
          and(
            eq(appointments.doctorId, users.id),
            eq(users.practiceId, client.practiceId),
          ),
        )
        .leftJoin(
          appointmentTypes,
          and(
            eq(appointments.typeId, appointmentTypes.id),
            eq(appointmentTypes.practiceId, client.practiceId),
            isNull(appointmentTypes.deletedAt),
          ),
        )
        .leftJoin(
          locations,
          and(
            eq(appointments.locationId, locations.id),
            eq(locations.practiceId, client.practiceId),
          ),
        )
        .where(
          and(
            eq(appointments.clientId, client.id),
            eq(appointments.practiceId, client.practiceId),
            isNull(appointments.deletedAt),
          ),
        )
        .orderBy(desc(appointments.startTime));

      return rows.map((row) => ({
        ...row,
        timezone,
      }));
    }),

  getMessages: portalProcedure
    .input(z.object({ token: portalTokenCompatibilityInput }))
    .query(async ({ ctx }) => {
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "portal-read",
        ...PORTAL_READ_IP_RATE_LIMIT,
      });
      await assertPortalReadRateLimit(ctx.portalSessionId);
      const client = await getClientForPortalSession(ctx.db, ctx.portalClient);
      const timezone = await practiceTimeZone(ctx.db, client.practiceId);

      const items = await ctx.db
        .select({
          id: communications.id,
          direction: communications.direction,
          subject: communications.subject,
          content: communications.content,
          status: communications.status,
          readAt: communications.readAt,
          createdAt: communications.createdAt,
        })
        .from(communications)
        .where(
          and(
            eq(communications.clientId, client.id),
            eq(communications.practiceId, client.practiceId),
            eq(communications.channel, "portal"),
            isNull(communications.deletedAt),
          ),
        )
        .orderBy(desc(communications.createdAt));

      return {
        timezone,
        items,
      };
    }),

  createMessage: portalProcedure
    .input(
      z.object({
        token: portalTokenCompatibilityInput,
        content: portalMessageContentInput,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "portal-message",
        ...PORTAL_MESSAGE_IP_RATE_LIMIT,
      });
      await assertPortalRateLimit({
        key: portalRateLimitKey("portal-message", ctx.portalSessionId),
        ...PORTAL_MESSAGE_TOKEN_RATE_LIMIT,
      });

      const client = await getClientForPortalSession(ctx.db, ctx.portalClient);
      await assertPortalWriteAccess(ctx.db, client.practiceId, "messaging");

      const [message] = await ctx.db
        .insert(communications)
        .values({
          practiceId: client.practiceId,
          clientId: client.id,
          channel: "portal",
          direction: "inbound",
          subject: `Portal message from ${client.firstName} ${client.lastName}`,
          content: input.content,
          status: "pending",
          assignedTo: latestAssignedToForClient(client.practiceId, client.id),
        })
        .returning({
          id: communications.id,
          direction: communications.direction,
          subject: communications.subject,
          content: communications.content,
          status: communications.status,
          createdAt: communications.createdAt,
        });

      if (!message) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Could not send portal message",
        });
      }

      return {
        success: true,
        message,
      };
    }),

  markMessagesRead: portalProcedure
    .input(z.object({ token: portalTokenCompatibilityInput, messageIds: z.array(z.string().guid()).min(1).max(100) }))
    .mutation(async ({ ctx, input }) => {
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "portal-read",
        ...PORTAL_READ_IP_RATE_LIMIT,
      });
      await assertPortalReadRateLimit(ctx.portalSessionId);

      const client = await getClientForPortalSession(ctx.db, ctx.portalClient);
      const updated = await ctx.db
        .update(communications)
        .set({ status: "read", readAt: new Date() })
        .where(
          and(
            inArray(communications.id, input.messageIds),
            eq(communications.clientId, client.id),
            eq(communications.practiceId, client.practiceId),
            eq(communications.channel, "portal"),
            eq(communications.direction, "outbound"),
            isNull(communications.readAt),
            ne(communications.status, "read"),
            isNull(communications.deletedAt),
          ),
        )
        .returning({ id: communications.id });

      return {
        success: true,
        updated: updated.length,
      };
    }),

  getInvoicePayment: publicProcedure
    .input(z.object({ token: invoicePaymentTokenInput }))
    .query(async ({ ctx, input }) => {
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "invoice-payment-read",
        ...PORTAL_READ_IP_RATE_LIMIT,
      });
      await assertPortalReadRateLimit(input.token);
      const credential = verifyInvoicePaymentToken(input.token);
      if (!credential) throw invalidPortalLink();

      const [row] = await ctx.db
        .select({
          id: invoices.id,
          status: invoices.status,
          total: invoices.total,
          paidAmount: invoices.paidAmount,
          adjustedAmount: sql<string>`coalesce((
            select sum(${invoiceAdjustments.amount})
            from ${invoiceAdjustments}
            where ${invoiceAdjustments.invoiceId} = ${invoices.id}
              and ${invoiceAdjustments.deletedAt} is null
          ), 0)`,
          dueDate: invoices.dueDate,
          createdAt: invoices.createdAt,
          isEstimate: invoices.isEstimate,
          clientFirstName: clients.firstName,
          practiceName: practices.name,
          practicePhone: practices.phone,
          practiceEmail: practices.email,
          currency: invoiceLocaleSql("currency"),
          country: invoiceLocaleSql("country"),
          timezone: practices.timezone,
          tier: practices.subscriptionTier,
          billingStatus: practices.billingStatus,
          trialEndsAt: practices.trialEndsAt,
        })
        .from(invoices)
        .innerJoin(
          clients,
          and(
            eq(clients.id, credential.clientId),
            eq(clients.practiceId, credential.practiceId),
            isNull(clients.deletedAt),
          ),
        )
        .innerJoin(
          practices,
          and(
            eq(practices.id, credential.practiceId),
            isNull(practices.deletedAt),
          ),
        )
        .where(
          and(
            eq(invoices.id, credential.invoiceId),
            eq(invoices.clientId, credential.clientId),
            eq(invoices.practiceId, credential.practiceId),
            isNull(invoices.deletedAt),
            ownerInvoicePatientVisible(),
          ),
        )
        .limit(1);

      if (
        !row ||
        row.isEstimate ||
        row.status === "draft" ||
        row.status === "void"
      ) {
        throw invalidPortalLink();
      }

      const adjustedCents = moneyToCents(row.adjustedAmount);
      const balanceDue = centsToMoney(invoiceBalanceCents(row, adjustedCents));
      const hostedBillingEnforced = billingEnforced();
      const onlinePaymentsEnabled =
        Number(balanceDue) > 0 &&
        (row.status === "sent" || row.status === "overdue") &&
        stripeConfigured() &&
        (!hostedBillingEnforced ||
          (hasHostedFullAccess(
            row.tier,
            row.billingStatus,
            row.trialEndsAt,
            new Date(),
            hostedBillingEnforced,
          ) &&
            (await getChargeableStripeConnectAccountId(
              ctx.db,
              credential.practiceId,
            )) !== null));

      return {
        id: row.id,
        status: row.status,
        total: row.total,
        paidAmount: row.paidAmount,
        adjustedAmount: centsToMoney(adjustedCents),
        balanceDue,
        dueDate: row.dueDate,
        createdAt: row.createdAt,
        clientFirstName: row.clientFirstName,
        practiceName: row.practiceName,
        practicePhone: row.practicePhone,
        practiceEmail: row.practiceEmail,
        currency: row.currency ?? "usd",
        country: row.country ?? "US",
        timezone: row.timezone ?? null,
        onlinePaymentsEnabled,
        expiresAt: new Date(credential.expiresAt * 1000),
      };
    }),

  getDocuments: portalProcedure.input(z.object({patientId:z.string().guid().optional(),offset:z.number().int().min(0).max(100000).default(0)})).query(async({ctx,input})=>{
    await assertPortalIpRateLimit(ctx.ip,{keyPrefix:"portal-read",...PORTAL_READ_IP_RATE_LIMIT});
    await assertPortalReadRateLimit(ctx.portalSessionId);
    const client=await getClientForPortalSession(ctx.db,ctx.portalClient);
    return ctx.db.select({id:ownerDocumentShares.id,title:ownerDocumentShares.title,kind:ownerDocumentShares.kind,version:ownerDocumentShares.version,
      patientId:patients.id,patientName:patients.name,publishedAt:ownerDocumentShares.publishedAt,publisherName:ownerDocumentShares.publisherName,
      sourceFinalizedAt:ownerDocumentShares.sourceFinalizedAt}).from(ownerDocumentShares)
      .innerJoin(patients,and(eq(patients.id,ownerDocumentShares.patientId),eq(patients.practiceId,client.practiceId),eq(patients.clientId,client.id),isNull(patients.deletedAt)))
      .where(and(eq(ownerDocumentShares.practiceId,client.practiceId),eq(ownerDocumentShares.clientId,client.id),isNull(ownerDocumentShares.revokedAt),input.patientId?eq(ownerDocumentShares.patientId,input.patientId):undefined))
      .orderBy(desc(ownerDocumentShares.publishedAt),desc(ownerDocumentShares.id)).limit(51).offset(input.offset);
  }),
  getDocument:portalProcedure.input(z.object({id:z.string().guid()})).query(async({ctx,input})=>{
    await assertPortalIpRateLimit(ctx.ip,{keyPrefix:"portal-read",...PORTAL_READ_IP_RATE_LIMIT});
    await assertPortalReadRateLimit(ctx.portalSessionId);
    const client=await getClientForPortalSession(ctx.db,ctx.portalClient);
    const share=await loadOwnerShare(ctx.db,client,input.id);
    const latest=await lastOwnerShare(ctx.db,client.practiceId,share.kind==="aftercare"?{kind:"aftercare",closeoutId:share.closeoutId!}:{kind:"document",fileId:share.fileId!});
    return {id:share.id,title:share.title,kind:share.kind,version:share.version,publishedAt:share.publishedAt,publisherName:share.publisherName,patientName:share.patientName,species:share.species,clientName:share.clientName,
      snapshot:share.snapshot,sourceFinalizedAt:share.sourceFinalizedAt,isCurrent:latest?.id===share.id,
      newerShareId:latest?.id!==share.id&&!latest?.revokedAt?latest?.id??null:null,downloadUrl:`/api/portal/documents/${share.id}`};
  }),

  getInvoice:portalProcedure.input(z.object({id:z.string().guid()})).query(async({ctx,input})=>{
    await assertPortalIpRateLimit(ctx.ip,{keyPrefix:"portal-read",...PORTAL_READ_IP_RATE_LIMIT});
    await assertPortalReadRateLimit(ctx.portalSessionId);
    const client=await getClientForPortalSession(ctx.db,ctx.portalClient);
    return loadOwnerInvoice(ctx.db,client,input.id);
  }),

  getInvoices: portalProcedure
    .input(z.object({ token: portalTokenCompatibilityInput }))
    .query(async ({ ctx }) => {
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "portal-read",
        ...PORTAL_READ_IP_RATE_LIMIT,
      });
      await assertPortalReadRateLimit(ctx.portalSessionId);
      const client = await getClientForPortalSession(ctx.db, ctx.portalClient);

      // Practice currency so the portal renders amounts in the right currency.
      const [practice] = await ctx.db
        .select({
          currency: practices.currency,
          country: practices.country,
          timezone: practices.timezone,
          tier: practices.subscriptionTier,
          billingStatus: practices.billingStatus,
          trialEndsAt: practices.trialEndsAt,
        })
        .from(practices)
        .where(activePracticeWhere(client.practiceId))
        .limit(1);
      if (!practice) {
        throw invalidPortalLink();
      }
      const currency = practice.currency ?? "usd";
      const country = practice.country ?? "US";
      const timezone = practice.timezone ?? null;
      const hostedBillingEnforced = billingEnforced();
      // On hosted, the portal Pay button additionally requires the practice's
      // Stripe Connect account — client money goes to the clinic, never to
      // the platform account. Mirrors the /api/portal/checkout gate.
      const onlinePaymentsEnabled =
        stripeConfigured() &&
        (!hostedBillingEnforced ||
          (hasHostedFullAccess(
            practice.tier,
            practice.billingStatus,
            practice.trialEndsAt,
            new Date(),
            hostedBillingEnforced,
          ) &&
            (await getChargeableStripeConnectAccountId(
              ctx.db,
              client.practiceId,
            )) !== null));

      const rows = await ctx.db
        .select({
          id: invoices.id,
          currency:invoiceLocaleSql("currency"),
          country:invoiceLocaleSql("country"),
          status: invoices.status,
          subtotal: invoices.subtotal,
          tax: invoices.tax,
          total: invoices.total,
          paidAmount: invoices.paidAmount,
          adjustedAmount: sql<string>`coalesce((
            select sum(${invoiceAdjustments.amount})
            from ${invoiceAdjustments}
            where ${invoiceAdjustments.invoiceId} = ${invoices.id}
              and exists (
                select 1
                from ${invoices}
                where ${invoices.id} = ${invoiceAdjustments.invoiceId}
                  and ${invoices.clientId} = ${client.id}
                  and ${invoices.practiceId} = ${client.practiceId}
                  and ${invoices.deletedAt} is null
              )
              and ${invoiceAdjustments.deletedAt} is null
          ), 0)`,
          dueDate: invoices.dueDate,
          createdAt: invoices.createdAt,
          isEstimate: invoices.isEstimate,
          patientName: patients.name,
        })
        .from(invoices)
        .leftJoin(
          patients,
          and(
            eq(invoices.patientId, patients.id),
            eq(patients.clientId, client.id),
            eq(patients.practiceId, client.practiceId),
            isNull(patients.deletedAt),
          ),
        )
        .where(
          and(
            eq(invoices.clientId, client.id),
            eq(invoices.practiceId, client.practiceId),
            ne(invoices.status, "draft"),
            eq(invoices.isEstimate,false),
            isNull(invoices.deletedAt),
            ownerInvoicePatientVisible(),
          ),
        )
        .orderBy(desc(invoices.createdAt));

      return rows.map((r) => {
        const adjustedCents = moneyToCents(r.adjustedAmount);
        return {
          ...r,
          adjustedAmount: centsToMoney(adjustedCents),
          balanceDue: centsToMoney(invoiceBalanceCents(r, adjustedCents)),
          currency:r.currency??currency,
          country:r.country??country,
          timezone,
          onlinePaymentsEnabled,
        };
      });
    }),

  getBookingPolicy: portalProcedure.input(z.object({})).query(async ({ ctx }) => {
    await assertPortalIpRateLimit(ctx.ip, { keyPrefix: "portal-read", ...PORTAL_READ_IP_RATE_LIMIT });
    await assertPortalReadRateLimit(ctx.portalSessionId);
    const client = await getClientForPortalSession(ctx.db, ctx.portalClient);
    return portalBookingPolicy(ctx.db, client.practiceId);
  }),

  /** Appointment types a client can choose from when booking. */
  getAppointmentTypes: portalProcedure
    .input(z.object({ token: portalTokenCompatibilityInput }))
    .query(async ({ ctx }) => {
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "portal-read",
        ...PORTAL_READ_IP_RATE_LIMIT,
      });
      await assertPortalReadRateLimit(ctx.portalSessionId);
      const client = await getClientForPortalSession(ctx.db, ctx.portalClient);
      const config = await portalBookingPolicy(ctx.db, client.practiceId);
      if (config.bookableTypeIds.length === 0) return [];
      return ctx.db
        .select({
          id: appointmentTypes.id,
          name: appointmentTypes.name,
          durationMinutes: appointmentTypes.durationMinutes,
          requiresDoctor: appointmentTypes.requiresDoctor,
        })
        .from(appointmentTypes)
        .where(
          and(
            eq(appointmentTypes.practiceId, client.practiceId),
            inArray(appointmentTypes.id, config.bookableTypeIds),
            isNull(appointmentTypes.deletedAt),
          ),
        )
        .orderBy(appointmentTypes.name);
    }),

  /** Suggested open times on a date for the booking form (practice-wide). */
  availableSlots: portalProcedure
    .input(
      z.object({
        token: portalTokenCompatibilityInput,
        date: portalBookingDateInput,
        durationMinutes: z
          .number()
          .int()
          .min(PORTAL_BOOKING_MIN_DURATION_MINUTES)
          .max(PORTAL_BOOKING_MAX_DURATION_MINUTES)
          .default(30),
        typeId: z.string().guid().optional(),
        locationId: z.string().guid().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "portal-slots",
        ...PORTAL_SLOTS_IP_RATE_LIMIT,
      });
      await assertPortalRateLimit({
        key: portalRateLimitKey("portal-slots", ctx.portalSessionId),
        limit: 60,
        windowMs: 15 * 60 * 1000,
        message:
          "Too many availability requests. Please try again later or call the clinic.",
      });

      const client = await getClientForPortalSession(ctx.db, ctx.portalClient);
      const timezone = await practiceTimeZone(ctx.db, client.practiceId);
      const config = await portalBookingPolicy(ctx.db, client.practiceId);
      assertBookingType(config, input.typeId);
      const window = bookingWindowForDate(config, input.date, timezone);
      if (!window || !isDateWithinBookingWindow(config, input.date)) return [];
      const { dayStart, dayEnd } = window;
      const location = await resolveAppointmentLocation(ctx.db, {
        practiceId: client.practiceId,
        locationId: input.locationId,
      });
      if (!location.ok) {
        throw new TRPCError({ code: location.code, message: location.message });
      }

      const [type] = input.typeId
        ? await ctx.db
            .select({
              id: appointmentTypes.id,
              durationMinutes: appointmentTypes.durationMinutes,
              requiresDoctor: appointmentTypes.requiresDoctor,
            })
            .from(appointmentTypes)
            .where(
              and(
                eq(appointmentTypes.id, input.typeId),
                eq(appointmentTypes.practiceId, client.practiceId),
                isNull(appointmentTypes.deletedAt),
              ),
            )
            .limit(1)
        : [null];
      if (input.typeId && !type) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Appointment type not found",
        });
      }
      const durationMinutes = type?.durationMinutes ?? input.durationMinutes;
      const coverage =
        type?.requiresDoctor === 1
          ? await providerCoverageForDate(ctx.db, {
              practiceId: client.practiceId,
              date: input.date,
              timezone,
              locationId: location.locationId,
            })
          : { configured: false as const, windows: [] };
      const windows = coverage.configured
        ? intersectAvailabilityWindows(coverage.windows, {
            start: dayStart,
            end: dayEnd,
          })
        : [{ start: dayStart, end: dayEnd }];
      if (windows.length === 0) return [];

      const busy = await ctx.db
        .select({
          startTime: appointments.startTime,
          endTime: appointments.endTime,
        })
        .from(appointments)
        .where(
          and(
            eq(appointments.practiceId, client.practiceId),
            eq(appointments.locationId, location.locationId),
            isNull(appointments.deletedAt),
            not(inArray(appointments.status, ["cancelled", "no_show"])),
            lt(appointments.startTime, dayEnd),
            gt(appointments.endTime, dayStart),
          ),
        );

      return filterFutureOpenSlots(
        findOpenSlotsAcrossWindows({
          windows,
          slotMinutes: durationMinutes,
          busy,
        }),
      ).filter((s) => s.start >= minimumBookableInstant(config)).map((s) => ({
        // 24h HH:MM in the practice timezone, matching the booking form input.
        time: formatPortalSlotTime(s.start, timezone),
        iso: s.start.toISOString(),
      }));
    }),

  requestAppointment: portalProcedure
    .input(
      z.object({
        token: portalTokenCompatibilityInput,
        patientId: z.string().guid(),
        typeId: z.string().guid(),
        locationId: z.string().guid().optional(),
        preferredDate: portalBookingDateInput,
        preferredTime: portalBookingTimeInput,
        intake: previsitIntakeInput.optional(),
        reason: z.string().trim().min(1).max(PORTAL_BOOKING_REASON_MAX_LENGTH),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Throttle public booking per portal link to deter abuse.
      await assertPortalIpRateLimit(ctx.ip, {
        keyPrefix: "portal-book",
        ...PORTAL_BOOK_IP_RATE_LIMIT,
      });
      await assertPortalRateLimit({
        key: portalRateLimitKey("portal-book", ctx.portalSessionId),
        limit: 5,
        windowMs: 60 * 60 * 1000,
        message:
          "Too many requests. Please try again later or call the clinic.",
      });

      const client = await getClientForPortalSession(ctx.db, ctx.portalClient);
      await assertPortalWriteAccess(ctx.db, client.practiceId, "booking");
      const timezone = await practiceTimeZone(ctx.db, client.practiceId);

      // Verify the patient belongs to this client.
      const [patient] = await ctx.db
        .select({ id: patients.id, name: patients.name })
        .from(patients)
        .where(
          and(
            eq(patients.id, input.patientId),
            eq(patients.clientId, client.id),
            eq(patients.practiceId, client.practiceId),
            eq(patients.status, "active"),
            isNull(patients.deletedAt),
          ),
        )
        .limit(1);

      if (!patient) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Pet not found" });
      }

      // Serialize portal and public requests for this practice before taking
      // the type row lock. The public procedure transaction holds both locks
      // through the conflict check and appointment insert.
      await takeAppointmentSchedulingLock(ctx.db, client.practiceId);
      const config = await portalBookingPolicy(ctx.db, client.practiceId);
      assertBookingType(config, input.typeId);
      const appointmentNote = validateBookingIntake(config, input.reason, input.intake).replace("[Online request]", "[Portal request]");
      const location = await resolveAppointmentLocation(ctx.db, {
        practiceId: client.practiceId,
        locationId: input.locationId,
      });
      if (!location.ok) {
        throw new TRPCError({ code: location.code, message: location.message });
      }
      const activeLocations = await listActiveAppointmentLocations(
        ctx.db,
        client.practiceId,
      );
      const selectedLocation = activeLocations.find(
        (candidate) => candidate.id === location.locationId,
      );
      if (!selectedLocation) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Location not found",
        });
      }

      // Every request must reference a verified active type in this practice.
      const [type] = await ctx.db
        .select({
          id: appointmentTypes.id,
          name: appointmentTypes.name,
          durationMinutes: appointmentTypes.durationMinutes,
          requiresDoctor: appointmentTypes.requiresDoctor,
        })
        .from(appointmentTypes)
        .where(
          and(
            eq(appointmentTypes.id, input.typeId),
            eq(appointmentTypes.practiceId, client.practiceId),
            isNull(appointmentTypes.deletedAt),
          ),
        )
        .for("share");
      if (!type) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Appointment type not found",
        });
      }
      const typeId = type.id;
      const durationMinutes = type.durationMinutes;

      let slot;
      try {
        slot = buildRequestedSlot({
          preferredDate: input.preferredDate,
          preferredTime: input.preferredTime,
          durationMinutes,
          timeZone: timezone,
        });
        assertBookingSlot(config, input.preferredDate, timezone, slot);
      } catch (e) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: e instanceof Error ? e.message : "Invalid date or time",
        });
      }
      if (type.requiresDoctor === 1) {
        const coverage = await providerCoverageForDate(ctx.db, {
          practiceId: client.practiceId,
          date: input.preferredDate,
          timezone,
          locationId: location.locationId,
        });
        if (
          coverage.configured &&
          !slotFitsAvailability(
            { start: slot.startTime, end: slot.endTime },
            coverage.windows,
          )
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "That time is outside the clinic's provider coverage. Please choose another time.",
          });
        }
      }

      const [conflict] = await ctx.db
        .select({ id: appointments.id })
        .from(appointments)
        .where(
          and(
            eq(appointments.practiceId, client.practiceId),
            eq(appointments.locationId, location.locationId),
            isNull(appointments.deletedAt),
            not(inArray(appointments.status, ["cancelled", "no_show"])),
            lt(appointments.startTime, slot.endTime),
            gt(appointments.endTime, slot.startTime),
          ),
        )
        .limit(1);

      if (conflict) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "That time is no longer available. Please choose another time.",
        });
      }

      // Create the appointment as "scheduled" — staff confirm/adjust on the
      // calendar. Notes flag it as a portal request and capture the reason.
      const [appt] = await ctx.db
        .insert(appointments)
        .values({
          practiceId: client.practiceId,
          clientId: client.id,
          patientId: patient.id,
          typeId,
          locationId: location.locationId,
          startTime: slot.startTime,
          endTime: slot.endTime,
          status: "scheduled",
          notes: appointmentNote,
        })
        .returning();
      await ctx.db.insert(bookingIntakeSubmissions).values({
        ownerReason: input.reason.trim(),
        practiceId: client.practiceId, clientId: client.id, patientId: patient.id, appointmentId: appt!.id,
        channel: "portal", answers: bookingIntakeAnswers(config, input.intake),
      });
      await recordActivationAfterAppointmentCreated(
        ctx.db,
        client.practiceId,
        "portal.requestAppointment",
      );

      // Mirror into the communications inbox so front desk sees it there too.
      await ctx.db.insert(communications).values({
        practiceId: client.practiceId,
        clientId: client.id,
        channel: "portal",
        direction: "inbound",
        subject: `Appointment request for ${patient.name}`,
        content: [
          `Pet: ${patient.name}`,
          `Requested: ${formatPortalRequestDateTime(
            input.preferredDate,
            input.preferredTime,
            timezone,
          )}`,
          `Location: ${selectedLocation.name}`,
          `Details: ${appointmentNote}`,
        ].join("\n"),
        status: "pending",
        assignedTo: latestAssignedToForClient(client.practiceId, client.id),
      });

      await dispatchAppointmentWebhookAfterCommit(
        ctx,
        client.practiceId,
        "appointment.created",
        appointmentCreatedWebhookPayload(appt!, "portal"),
      );

      return {
        success: true,
        appointmentId: appt!.id,
        receipt: { patientName: patient.name, typeName: type.name, locationName: selectedLocation.name, preferredDate: input.preferredDate, preferredTime: input.preferredTime },
        message:
          "Your appointment request has been sent! The clinic will confirm your appointment.",
      };
    }),
});
