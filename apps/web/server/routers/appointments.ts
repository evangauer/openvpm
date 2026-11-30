import { lockOwnerRequest, acceptOwnerRequest, assertOwnerRequestReplay } from "@/lib/portal/owner-requests";
import { appointmentClientRequestSql } from "@/lib/booking/request-origin";
import { z } from "zod";
import {
  eq,
  and,
  isNull,
  gte,
  lte,
  lt,
  gt,
  sql,
  desc,
  not,
  inArray,
} from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { createRouter, protectedProcedure, requireRole } from "../trpc";
import type { Database } from "@openpims/db/client";
import {
  appointments,
  bookingIntakeSubmissions,
  appointmentTypes,
  patients,
  clients,
  practices,
  users,
  rooms,
  locations,
  recurringSeries,
  visitCloseouts,
  communications,
} from "@openpims/db";
import {
  detectConflicts,
  conflictMessage,
  hasConflict,
  type ExistingBooking,
} from "@/lib/scheduling/conflicts";
import {
  findOpenSlotsAcrossWindows,
  intersectAvailabilityWindows,
} from "@/lib/scheduling/availability";
import { providerCoverageForDate } from "@/lib/scheduling/provider-availability";
import {
  dateInputDayUtcRange,
  formatDateInputForTimeZone,
  dateInputTimeUtcInstant,
} from "@/lib/date-input";
import {
  appointmentCreatedWebhookPayload,
  dispatchAppointmentWebhookAfterCommit,
} from "@/lib/appointment-webhooks";
import {
  clinicalDateInput,
  isValidClinicalDateInput,
} from "@/lib/records/clinical-inputs";
import {
  APPOINTMENT_DURATION_MAX_MINUTES,
  APPOINTMENT_DURATION_MIN_MINUTES,
  APPOINTMENT_NOTES_MAX_LENGTH,
  APPOINTMENT_RECURRENCE_INTERVAL_MAX,
  APPOINTMENT_RECURRENCE_INTERVAL_MIN,
  APPOINTMENT_RECURRENCE_OCCURRENCES_MAX,
  APPOINTMENT_RECURRENCE_OCCURRENCES_MIN,
  isAppointmentDateTimeRangeValid,
} from "@/lib/scheduling/appointment-policy";
import {
  appointmentStatusValues,
  canTransitionAppointmentStatus,
} from "@/lib/scheduling/appointment-status";
import { generateCalendarFeedToken } from "@/lib/calendar/tokens";
import { appBaseUrl } from "@/lib/app-url";
import { recordActivationAfterAppointmentCreated } from "@/lib/funnel-events-server";
import { CLOSEOUT_BYPASS_MESSAGE } from "@/lib/encounters/closeout-policy";
import {
  listActiveAppointmentLocations,
  resolveAppointmentLocation,
  takeAppointmentSchedulingLock,
  type AppointmentLocationFailure,
} from "@/lib/scheduling/location";
import {
  computeOccurrenceDate,
  resolveRecurrenceTimeZone,
} from "@/lib/scheduling/recurrence";
import { ambulatoryWorkspaceSettings } from "@/lib/ambulatory-workspace";
import { ambulatoryWorkspaceRolloutEnabled } from "@/server/ambulatory-rollout";

type AppointmentsContext = {
  db: Database;
  practiceId: string;
};

const appointmentDateTimeInput = z.string().datetime({ offset: true });
const appointmentNotesInput = z
  .string()
  .trim()
  .max(
    APPOINTMENT_NOTES_MAX_LENGTH,
    `Appointment notes must be at most ${APPOINTMENT_NOTES_MAX_LENGTH} characters.`,
  )
  .optional()
  .transform((value) => value || undefined);
const appointmentStatusInput = z.enum(appointmentStatusValues);
const confirmationContactMethodInput = z.enum(["phone", "email", "portal"]);
const appointmentRangeInput = z
  .string()
  .refine(
    (value) =>
      isValidClinicalDateInput(value) ||
      appointmentDateTimeInput.safeParse(value).success,
    "Date range values must be valid YYYY-MM-DD dates or ISO datetimes with offsets.",
  );

const listAppointmentsInput = z
  .object({
    startDate: appointmentRangeInput,
    endDate: appointmentRangeInput,
    doctorId: z.string().guid().optional(),
    locationId: z.string().guid().optional(),
  })
  .superRefine((input, ctx) => {
    if (
      appointmentRangeEnd(input.endDate) <
      appointmentRangeStart(input.startDate)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endDate"],
        message: "End date must be on or after start date.",
      });
    }
  });

const createAppointmentInput = z
  .object({
    startTime: appointmentDateTimeInput,
    endTime: appointmentDateTimeInput,
    typeId: z.string().guid().optional(),
    patientId: z.string().guid().optional(),
    clientId: z.string().guid().optional(),
    doctorId: z.string().guid().optional(),
    roomId: z.string().guid().optional(),
    locationId: z.string().guid().optional(),
    notes: appointmentNotesInput,
  })
  .superRefine((input, ctx) => {
    if (!isAppointmentDateTimeRangeValid(input.startTime, input.endTime)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endTime"],
        message: `Appointment duration must be between ${APPOINTMENT_DURATION_MIN_MINUTES} and ${APPOINTMENT_DURATION_MAX_MINUTES} minutes.`,
      });
    }
  });

const rescheduleAppointmentInput = z
  .object({
    id: z.string().guid(),
    ownerRequestId: z.string().guid().optional(),
    ownerDecisionNote: z.string().trim().min(5).max(2000).optional(),
    startTime: appointmentDateTimeInput,
    endTime: appointmentDateTimeInput,
    doctorId: z.string().guid().nullable().optional(),
    roomId: z.string().guid().nullable().optional(),
    locationId: z.string().guid().optional(),
  })
  .superRefine((input, ctx) => {
    if (!isAppointmentDateTimeRangeValid(input.startTime, input.endTime)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endTime"],
        message: `Appointment duration must be between ${APPOINTMENT_DURATION_MIN_MINUTES} and ${APPOINTMENT_DURATION_MAX_MINUTES} minutes.`,
      });
    }
  });

const availableSlotsInput = z
  .object({
    date: clinicalDateInput("Date"),
    durationMinutes: z
      .number()
      .int()
      .min(APPOINTMENT_DURATION_MIN_MINUTES)
      .max(APPOINTMENT_DURATION_MAX_MINUTES)
      .default(30),
    stepMinutes: z.number().int().min(5).max(240).optional(),
    doctorId: z.string().guid().optional(),
    roomId: z.string().guid().optional(),
    locationId: z.string().guid().optional(),
    dayStartHour: z.number().int().min(0).max(23).default(8),
    dayEndHour: z.number().int().min(1).max(24).default(18),
  })
  .superRefine((input, ctx) => {
    if (input.dayEndHour <= input.dayStartHour) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dayEndHour"],
        message: "Day end hour must be after day start hour.",
      });
    }
  });

const createRecurringInput = z
  .object({
    patientId: z.string().guid(),
    clientId: z.string().guid().optional(),
    doctorId: z.string().guid().optional(),
    typeId: z.string().guid().optional(),
    roomId: z.string().guid().optional(),
    locationId: z.string().guid().optional(),
    startTime: appointmentDateTimeInput,
    endTime: appointmentDateTimeInput,
    frequency: z.enum(["weekly", "monthly", "annual"]),
    interval: z
      .number()
      .int()
      .min(APPOINTMENT_RECURRENCE_INTERVAL_MIN)
      .max(APPOINTMENT_RECURRENCE_INTERVAL_MAX),
    occurrences: z
      .number()
      .int()
      .min(APPOINTMENT_RECURRENCE_OCCURRENCES_MIN)
      .max(APPOINTMENT_RECURRENCE_OCCURRENCES_MAX),
    notes: appointmentNotesInput,
  })
  .superRefine((input, ctx) => {
    if (!isAppointmentDateTimeRangeValid(input.startTime, input.endTime)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endTime"],
        message: `Appointment duration must be between ${APPOINTMENT_DURATION_MIN_MINUTES} and ${APPOINTMENT_DURATION_MAX_MINUTES} minutes.`,
      });
    }
  });

function appointmentRangeStart(value: string, timeZone?: string | null): Date {
  if (!isValidClinicalDateInput(value)) return new Date(value);
  if (timeZone) return dateInputDayUtcRange(value, timeZone).start;
  return new Date(`${value}T00:00:00.000Z`);
}

function appointmentRangeEnd(value: string, timeZone?: string | null): Date {
  if (!isValidClinicalDateInput(value)) return new Date(value);
  if (timeZone) {
    const { end } = dateInputDayUtcRange(value, timeZone);
    return new Date(end.getTime() - 1);
  }
  return new Date(`${value}T23:59:59.999Z`);
}

function activePracticePredicate(practiceId: string) {
  return sql`exists (
    select 1
    from ${practices}
    where ${practices.id} = ${practiceId}
      and ${practices.deletedAt} is null
  )`;
}

function appointmentConfirmationDedupeKey(input: {
  practiceId: string;
  appointmentId: string;
  scheduledStateUpdatedAt: Date;
}): string {
  return `appointment-confirmation:v1:${input.practiceId}:${input.appointmentId}:${input.scheduledStateUpdatedAt.getTime()}`;
}

async function assertActivePractice(ctx: AppointmentsContext) {
  const [practice] = await ctx.db
    .select({ id: practices.id })
    .from(practices)
    .where(and(eq(practices.id, ctx.practiceId), isNull(practices.deletedAt)))
    .limit(1);

  if (!practice) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Practice not found",
    });
  }
}

async function practiceTimeZone(
  ctx: AppointmentsContext,
): Promise<string | null> {
  const [practice] = await ctx.db
    .select({ timezone: practices.timezone })
    .from(practices)
    .where(and(eq(practices.id, ctx.practiceId), isNull(practices.deletedAt)))
    .limit(1);

  if (!practice) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Practice not found",
    });
  }

  return practice.timezone ?? null;
}

async function appointmentListRange(
  ctx: AppointmentsContext,
  input: z.infer<typeof listAppointmentsInput>,
): Promise<{ start: Date; end: Date }> {
  const hasDateOnlyRange =
    isValidClinicalDateInput(input.startDate) ||
    isValidClinicalDateInput(input.endDate);
  const timezone = hasDateOnlyRange ? await practiceTimeZone(ctx) : null;

  return {
    start: appointmentRangeStart(input.startDate, timezone),
    end: appointmentRangeEnd(input.endDate, timezone),
  };
}

async function assertClientBelongsToPractice(
  ctx: AppointmentsContext,
  clientId: string,
) {
  const [client] = await ctx.db
    .select({ id: clients.id })
    .from(clients)
    .where(
      and(
        eq(clients.id, clientId),
        eq(clients.practiceId, ctx.practiceId),
        activePracticePredicate(ctx.practiceId),
        isNull(clients.deletedAt),
      ),
    )
    .limit(1);

  if (!client) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Client not found" });
  }

  return client;
}

async function assertPatientBelongsToPractice(
  ctx: AppointmentsContext,
  patientId: string,
) {
  const [patient] = await ctx.db
    .select({ id: patients.id, clientId: patients.clientId })
    .from(patients)
    .where(
      and(
        eq(patients.id, patientId),
        eq(patients.practiceId, ctx.practiceId),
        activePracticePredicate(ctx.practiceId),
        isNull(patients.deletedAt),
      ),
    )
    .limit(1);

  if (!patient) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Patient not found" });
  }

  return patient;
}

async function assertAppointmentTypeBelongsToPractice(
  ctx: AppointmentsContext,
  typeId: string,
) {
  const [type] = await ctx.db
    .select({ id: appointmentTypes.id })
    .from(appointmentTypes)
    .where(
      and(
        eq(appointmentTypes.id, typeId),
        eq(appointmentTypes.practiceId, ctx.practiceId),
        activePracticePredicate(ctx.practiceId),
        isNull(appointmentTypes.deletedAt),
      ),
    )
    .limit(1);

  if (!type) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Appointment type not found",
    });
  }

  return type;
}

async function assertDoctorBelongsToPractice(
  ctx: AppointmentsContext,
  doctorId: string,
) {
  const [doctor] = await ctx.db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, doctorId),
        eq(users.practiceId, ctx.practiceId),
        eq(users.isVeterinarian, true),
        activePracticePredicate(ctx.practiceId),
        isNull(users.deletedAt),
      ),
    )
    .limit(1);

  if (!doctor) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Doctor not found" });
  }

  return doctor;
}

async function assertRoomBelongsToPractice(
  ctx: AppointmentsContext,
  roomId: string,
) {
  const [room] = await ctx.db
    .select({ id: rooms.id })
    .from(rooms)
    .where(
      and(
        eq(rooms.id, roomId),
        eq(rooms.practiceId, ctx.practiceId),
        activePracticePredicate(ctx.practiceId),
        isNull(rooms.deletedAt),
      ),
    )
    .limit(1);

  if (!room) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Room not found" });
  }

  return room;
}

async function assertAppointmentTargets(
  ctx: AppointmentsContext,
  input: {
    patientId?: string;
    clientId?: string;
    typeId?: string;
    doctorId?: string | null;
    roomId?: string | null;
  },
): Promise<{ clientId?: string }> {
  let patientClientId: string | undefined;
  if (input.patientId) {
    const patient = await assertPatientBelongsToPractice(ctx, input.patientId);
    patientClientId = patient.clientId;
  }

  const clientId = input.clientId ?? patientClientId;
  if (input.clientId && patientClientId && input.clientId !== patientClientId) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Patient not found" });
  }
  if (clientId) {
    await assertClientBelongsToPractice(ctx, clientId);
  }
  if (input.typeId) {
    await assertAppointmentTypeBelongsToPractice(ctx, input.typeId);
  }
  if (input.doctorId) {
    await assertDoctorBelongsToPractice(ctx, input.doctorId);
  }
  if (input.roomId) {
    await assertRoomBelongsToPractice(ctx, input.roomId);
  }

  return { clientId };
}

function throwAppointmentLocationFailure(
  failure: AppointmentLocationFailure,
): never {
  throw new TRPCError({ code: failure.code, message: failure.message });
}

async function appointmentLocationOrThrow(
  ctx: AppointmentsContext,
  input: {
    locationId?: string | null;
    doctorId?: string | null;
    roomId?: string | null;
    lockTargets?: boolean;
  },
): Promise<string> {
  const resolution = await resolveAppointmentLocation(ctx.db, {
    practiceId: ctx.practiceId,
    ...input,
  });
  if (!resolution.ok) throwAppointmentLocationFailure(resolution);
  return resolution.locationId;
}

/** Fetch blocking appointments overlapping [start, end) for conflict checks. */
async function fetchOverlapping(
  db: Database,
  practiceId: string,
  start: Date,
  end: Date,
  excludeId?: string,
): Promise<ExistingBooking[]> {
  const rows = await db
    .select({
      id: appointments.id,
      startTime: appointments.startTime,
      endTime: appointments.endTime,
      doctorId: appointments.doctorId,
      roomId: appointments.roomId,
      locationId: sql<
        string | null
      >`coalesce(${appointments.locationId}, ${rooms.locationId})`,
      status: appointments.status,
    })
    .from(appointments)
    .leftJoin(
      rooms,
      and(eq(appointments.roomId, rooms.id), eq(rooms.practiceId, practiceId)),
    )
    .where(
      and(
        eq(appointments.practiceId, practiceId),
        activePracticePredicate(practiceId),
        isNull(appointments.deletedAt),
        not(inArray(appointments.status, ["cancelled", "no_show"])),
        // Strict time overlap pre-filter; detectConflicts re-checks precisely.
        lt(appointments.startTime, end),
        gt(appointments.endTime, start),
      ),
    );
  return excludeId ? rows.filter((r) => r.id !== excludeId) : rows;
}

export const appointmentsRouter = createRouter({
  getIntake: protectedProcedure.input(z.object({ appointmentId: z.string().uuid(), patientId: z.string().uuid() })).query(async ({ ctx, input }) => {
    const [row] = await ctx.db.select({ submission: bookingIntakeSubmissions, reviewerName: users.name, patientName: patients.name, startTime: appointments.startTime, reason: bookingIntakeSubmissions.ownerReason })
      .from(bookingIntakeSubmissions)
      .innerJoin(appointments, and(eq(appointments.id, bookingIntakeSubmissions.appointmentId), eq(appointments.practiceId, ctx.practiceId), eq(appointments.patientId, input.patientId), isNull(appointments.deletedAt)))
      .innerJoin(patients, and(eq(patients.id, bookingIntakeSubmissions.patientId), eq(patients.practiceId, ctx.practiceId), isNull(patients.deletedAt)))
      .leftJoin(users, and(eq(users.id, bookingIntakeSubmissions.reviewedBy), eq(users.practiceId, ctx.practiceId)))
      .where(and(eq(bookingIntakeSubmissions.practiceId, ctx.practiceId), eq(bookingIntakeSubmissions.appointmentId, input.appointmentId), eq(bookingIntakeSubmissions.patientId, input.patientId))).limit(1);
    return row ?? null;
  }),
  reviewIntake: protectedProcedure.use(requireRole("admin", "veterinarian"))
    .input(z.object({ appointmentId: z.string().uuid(), patientId: z.string().uuid(), submissionId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [appointment] = await ctx.db.select({ id: appointments.id }).from(appointments)
        .where(and(eq(appointments.id, input.appointmentId), eq(appointments.patientId, input.patientId), eq(appointments.practiceId, ctx.practiceId), isNull(appointments.deletedAt))).limit(1);
      if (!appointment) throw new TRPCError({ code: "NOT_FOUND", message: "Visit not found." });
      const [reviewed] = await ctx.db.update(bookingIntakeSubmissions).set({ reviewedAt: new Date(), reviewedBy: ctx.user.id })
        .where(and(eq(bookingIntakeSubmissions.id, input.submissionId), eq(bookingIntakeSubmissions.practiceId, ctx.practiceId), eq(bookingIntakeSubmissions.appointmentId, input.appointmentId), eq(bookingIntakeSubmissions.patientId, input.patientId), isNull(bookingIntakeSubmissions.reviewedAt))).returning();
      if (!reviewed) throw new TRPCError({ code: "CONFLICT", message: "Intake was already reviewed or is unavailable. Reload the visit." });
      return reviewed;
    }),

  list: protectedProcedure
    .input(listAppointmentsInput)
    .query(async ({ ctx, input }) => {
      const range = await appointmentListRange(ctx, input);
      const conditions = [
        eq(appointments.practiceId, ctx.practiceId),
        activePracticePredicate(ctx.practiceId),
        isNull(appointments.deletedAt),
        gte(appointments.startTime, range.start),
        lte(appointments.startTime, range.end),
      ];

      if (input.doctorId) {
        conditions.push(eq(appointments.doctorId, input.doctorId));
      }
      if (input.locationId) {
        conditions.push(eq(appointments.locationId, input.locationId));
      }

      return ctx.db
        .select({
          id: appointments.id,
          startTime: appointments.startTime,
          endTime: appointments.endTime,
          status: appointments.status,
          origin: appointments.origin,
          notes: appointments.notes,
          isClientRequest: appointmentClientRequestSql(),
          recurringSeriesId: appointments.recurringSeriesId,
          patientName: patients.name,
          patientSpecies: patients.species,
          patientId: appointments.patientId,
          clientFirstName: clients.firstName,
          clientLastName: clients.lastName,
          clientEmail: clients.email,
          clientPhone: clients.phone,
          clientId: appointments.clientId,
          doctorName: users.name,
          doctorId: appointments.doctorId,
          typeName: appointmentTypes.name,
          typeColor: appointmentTypes.color,
          typeDuration: appointmentTypes.durationMinutes,
          typeRequiresDoctor: appointmentTypes.requiresDoctor,
          roomName: rooms.name,
          roomId: appointments.roomId,
          locationName: locations.name,
          locationId: appointments.locationId,
        })
        .from(appointments)
        .leftJoin(
          patients,
          and(
            eq(appointments.patientId, patients.id),
            eq(patients.clientId, appointments.clientId),
            eq(patients.practiceId, ctx.practiceId),
            isNull(patients.deletedAt),
          ),
        )
        .leftJoin(
          clients,
          and(
            eq(appointments.clientId, clients.id),
            eq(clients.practiceId, ctx.practiceId),
            isNull(clients.deletedAt),
          ),
        )
        .leftJoin(
          users,
          and(
            eq(appointments.doctorId, users.id),
            eq(users.practiceId, ctx.practiceId),
          ),
        )
        .leftJoin(
          appointmentTypes,
          and(
            eq(appointments.typeId, appointmentTypes.id),
            eq(appointmentTypes.practiceId, ctx.practiceId),
            isNull(appointmentTypes.deletedAt),
          ),
        )
        .leftJoin(
          rooms,
          and(
            eq(appointments.roomId, rooms.id),
            eq(rooms.practiceId, ctx.practiceId),
            isNull(rooms.deletedAt),
          ),
        )
        .leftJoin(
          locations,
          and(
            eq(appointments.locationId, locations.id),
            eq(locations.practiceId, ctx.practiceId),
          ),
        )
        .where(and(...conditions))
        .orderBy(appointments.startTime);
    }),

  /** A patient's visit history (newest first) for the patient chart. */
  listByPatient: protectedProcedure
    .input(
      z.object({
        patientId: z.string().guid(),
        limit: z.number().int().min(1).max(100).default(50),
      }),
    )
    .query(async ({ ctx, input }) => {
      return ctx.db
        .select({
          id: appointments.id,
          startTime: appointments.startTime,
          endTime: appointments.endTime,
          status: appointments.status,
          origin: appointments.origin,
          notes: appointments.notes,
          isClientRequest: appointmentClientRequestSql(),
          doctorName: users.name,
          typeName: appointmentTypes.name,
          typeColor: appointmentTypes.color,
        })
        .from(appointments)
        .leftJoin(
          users,
          and(
            eq(appointments.doctorId, users.id),
            eq(users.practiceId, ctx.practiceId),
          ),
        )
        .leftJoin(
          appointmentTypes,
          and(
            eq(appointments.typeId, appointmentTypes.id),
            eq(appointmentTypes.practiceId, ctx.practiceId),
            isNull(appointmentTypes.deletedAt),
          ),
        )
        .where(
          and(
            eq(appointments.patientId, input.patientId),
            eq(appointments.practiceId, ctx.practiceId),
            activePracticePredicate(ctx.practiceId),
            isNull(appointments.deletedAt),
          ),
        )
        .orderBy(desc(appointments.startTime))
        .limit(input.limit);
    }),

  getById: protectedProcedure
    .input(z.object({ id: z.string().guid() }))
    .query(async ({ ctx, input }) => {
      const [appt] = await ctx.db
        .select({
          id: appointments.id,
          startTime: appointments.startTime,
          endTime: appointments.endTime,
          status: appointments.status,
          origin: appointments.origin,
          notes: appointments.notes,
          isClientRequest: appointmentClientRequestSql(),
          recurringSeriesId: appointments.recurringSeriesId,
          patientName: patients.name,
          patientSpecies: patients.species,
          patientId: appointments.patientId,
          clientFirstName: clients.firstName,
          clientLastName: clients.lastName,
          clientId: appointments.clientId,
          doctorName: users.name,
          doctorId: appointments.doctorId,
          typeName: appointmentTypes.name,
          typeColor: appointmentTypes.color,
          typeRequiresDoctor: appointmentTypes.requiresDoctor,
          roomName: rooms.name,
          roomId: appointments.roomId,
          locationName: locations.name,
          locationId: appointments.locationId,
        })
        .from(appointments)
        .leftJoin(
          patients,
          and(
            eq(appointments.patientId, patients.id),
            eq(patients.clientId, appointments.clientId),
            eq(patients.practiceId, ctx.practiceId),
            isNull(patients.deletedAt),
          ),
        )
        .leftJoin(
          clients,
          and(
            eq(appointments.clientId, clients.id),
            eq(clients.practiceId, ctx.practiceId),
            isNull(clients.deletedAt),
          ),
        )
        .leftJoin(
          users,
          and(
            eq(appointments.doctorId, users.id),
            eq(users.practiceId, ctx.practiceId),
          ),
        )
        .leftJoin(
          appointmentTypes,
          and(
            eq(appointments.typeId, appointmentTypes.id),
            eq(appointmentTypes.practiceId, ctx.practiceId),
            isNull(appointmentTypes.deletedAt),
          ),
        )
        .leftJoin(
          rooms,
          and(
            eq(appointments.roomId, rooms.id),
            eq(rooms.practiceId, ctx.practiceId),
            isNull(rooms.deletedAt),
          ),
        )
        .leftJoin(
          locations,
          and(
            eq(appointments.locationId, locations.id),
            eq(locations.practiceId, ctx.practiceId),
          ),
        )
        .where(
          and(
            eq(appointments.id, input.id),
            eq(appointments.practiceId, ctx.practiceId),
            activePracticePredicate(ctx.practiceId),
            isNull(appointments.deletedAt),
          ),
        )
        .limit(1);

      if (!appt) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Appointment not found",
        });
      }
      return appt;
    }),

  create: protectedProcedure
    .use(requireRole("admin", "veterinarian", "front_desk"))
    .input(createAppointmentInput)
    .mutation(async ({ ctx, input }) => {
      const startTime = new Date(input.startTime);
      const endTime = new Date(input.endTime);
      if (endTime <= startTime) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "End time must be after start time.",
        });
      }

      await takeAppointmentSchedulingLock(ctx.db, ctx.practiceId);
      const targets = await assertAppointmentTargets(ctx, input);
      const locationId = await appointmentLocationOrThrow(ctx, input);
      if (
        !input.patientId &&
        !input.clientId &&
        !input.typeId &&
        !input.doctorId &&
        !input.roomId
      ) {
        await assertActivePractice(ctx);
      }

      // When no resource is assigned, preserve the same conservative
      // one-at-a-time location capacity promised by availableSlots.
      const existing = await fetchOverlapping(
        ctx.db,
        ctx.practiceId,
        startTime,
        endTime,
      );
      const result = detectConflicts(
        {
          startTime,
          endTime,
          doctorId: input.doctorId,
          roomId: input.roomId,
          locationId,
        },
        existing,
      );
      const message = conflictMessage(result);
      if (message) throw new TRPCError({ code: "CONFLICT", message });

      const [appt] = await ctx.db
        .insert(appointments)
        .values({
          ...input,
          clientId: targets.clientId,
          locationId,
          startTime,
          endTime,
          practiceId: ctx.practiceId,
        })
        .returning();
      await recordActivationAfterAppointmentCreated(
        ctx.db,
        ctx.practiceId,
        "appointments.create",
      );
      await dispatchAppointmentWebhookAfterCommit(
        ctx,
        ctx.practiceId,
        "appointment.created",
        appointmentCreatedWebhookPayload(appt!, "dashboard"),
      );
      return appt!;
    }),

  /**
   * Creates an auditable encounter directly from an active patient chart. The
   * operation is idempotent for an already-open patient visit, preserves the
   * ordinary closeout gates, and never creates an appointment when the
   * practice has not explicitly enabled the field workflow.
   */
  startFieldVisit: protectedProcedure
    .use(requireRole("admin", "veterinarian", "technician"))
    .input(
      z
        .object({
          patientId: z.string().guid(),
          locationId: z.string().guid().optional(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      if (!ambulatoryWorkspaceRolloutEnabled()) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Ambulatory workspace is not available.",
        });
      }
      const result = await ctx.db.transaction(async (tx) => {
        const txDb = tx as unknown as Database;
        await takeAppointmentSchedulingLock(txDb, ctx.practiceId);
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`field-visit:${ctx.practiceId}:${input.patientId}`}, 0))`,
        );

        const [practice] = await tx
          .select({ settings: practices.settings })
          .from(practices)
          .where(
            and(eq(practices.id, ctx.practiceId), isNull(practices.deletedAt)),
          )
          .limit(1);
        if (!practice) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Practice not found",
          });
        }
        if (!ambulatoryWorkspaceSettings(practice.settings).enabled) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Enable the ambulatory workspace before starting a field visit.",
          });
        }

        const [patient] = await tx
          .select({ id: patients.id, clientId: patients.clientId })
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
              eq(patients.status, "active"),
              isNull(patients.deletedAt),
            ),
          )
          .limit(1);
        if (!patient) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Active patient and owner not found",
          });
        }

        const [openVisit] = await tx
          .select({
            id: appointments.id,
            origin: appointments.origin,
          })
          .from(appointments)
          .where(
            and(
              eq(appointments.practiceId, ctx.practiceId),
              eq(appointments.patientId, patient.id),
              eq(appointments.clientId, patient.clientId),
              eq(appointments.status, "in_exam"),
              isNull(appointments.deletedAt),
            ),
          )
          .orderBy(desc(appointments.startTime))
          .limit(1);
        if (openVisit) {
          if (openVisit.origin === "field") {
            return {
              appointment: { id: openVisit.id },
              created: false as const,
            };
          }
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This patient already has an active scheduled visit. Resume or complete that visit before starting a field visit.",
          });
        }

        const [actor] = await tx
          .select({ isVeterinarian: users.isVeterinarian })
          .from(users)
          .where(
            and(
              eq(users.id, ctx.user.id),
              eq(users.practiceId, ctx.practiceId),
              isNull(users.deletedAt),
            ),
          )
          .limit(1);
        if (!actor) {
          throw new TRPCError({ code: "NOT_FOUND", message: "User not found" });
        }
        const doctorId = actor.isVeterinarian ? ctx.user.id : null;
        const locationId = await appointmentLocationOrThrow(
          { db: txDb, practiceId: ctx.practiceId },
          { doctorId, locationId: input.locationId },
        );
        const startTime = new Date();
        const endTime = new Date(startTime.getTime() + 30 * 60 * 1000);
        const existing = await fetchOverlapping(
          txDb,
          ctx.practiceId,
          startTime,
          endTime,
        );
        const conflict = conflictMessage(
          detectConflicts(
            {
              startTime,
              endTime,
              doctorId,
              locationId,
            },
            existing,
          ),
        );
        if (conflict) {
          throw new TRPCError({ code: "CONFLICT", message: conflict });
        }
        const [appointment] = await tx
          .insert(appointments)
          .values({
            practiceId: ctx.practiceId,
            patientId: patient.id,
            clientId: patient.clientId,
            doctorId,
            locationId,
            startTime,
            endTime,
            status: "in_exam",
            origin: "field",
          })
          .returning();
        if (!appointment) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Field visit could not be started",
          });
        }
        await recordActivationAfterAppointmentCreated(
          txDb,
          ctx.practiceId,
          "appointments.startFieldVisit",
        );
        return { appointment, created: true as const };
      });

      if (result.created) {
        await dispatchAppointmentWebhookAfterCommit(
          ctx,
          ctx.practiceId,
          "appointment.created",
          appointmentCreatedWebhookPayload(result.appointment, "dashboard"),
        );
      }
      return result;
    }),

  updateStatus: protectedProcedure
    .use(requireRole("admin", "veterinarian", "technician", "front_desk"))
    .input(
      z.object({
        id: z.string().guid(),
        status: appointmentStatusInput,
        ownerRequestId: z.string().guid().optional(),
    ownerDecisionNote: z.string().trim().min(5).max(2000).optional(),
        confirmationContactMethod: confirmationContactMethodInput.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.ownerRequestId && input.status !== "cancelled") throw new TRPCError({code:"BAD_REQUEST",message:"This owner request can only approve a cancellation."});
      const { current, appt, replayed } = await ctx.db.transaction(async (tx) => {
        await takeAppointmentSchedulingLock(
          tx as unknown as Database,
          ctx.practiceId,
        );
        const [current] = await tx
          .select({
            id: appointments.id,
            status: appointments.status,
            isClientRequest: appointmentClientRequestSql(),
            typeId: appointments.typeId,
            doctorId: appointments.doctorId,
            roomId: appointments.roomId,
            locationId: appointments.locationId,
            patientId: appointments.patientId,
            clientId: appointments.clientId,
            activePatientId: patients.id,
            activeClientId: clients.id,
            startTime: appointments.startTime,
            endTime: appointments.endTime,
            updatedAt: appointments.updatedAt,
            typeRequiresDoctor: appointmentTypes.requiresDoctor,
          })
          .from(appointments)
          .leftJoin(
            appointmentTypes,
            and(
              eq(appointments.typeId, appointmentTypes.id),
              eq(appointmentTypes.practiceId, ctx.practiceId),
              isNull(appointmentTypes.deletedAt),
            ),
          )
          .leftJoin(
            patients,
            and(
              eq(appointments.patientId, patients.id),
              eq(patients.clientId, appointments.clientId),
              eq(patients.practiceId, ctx.practiceId),
              eq(patients.status, "active"),
              isNull(patients.deletedAt),
            ),
          )
          .leftJoin(
            clients,
            and(
              eq(appointments.clientId, clients.id),
              eq(clients.practiceId, ctx.practiceId),
              isNull(clients.deletedAt),
            ),
          )
          .where(
            and(
              eq(appointments.id, input.id),
              eq(appointments.practiceId, ctx.practiceId),
              activePracticePredicate(ctx.practiceId),
              isNull(appointments.deletedAt),
            ),
          )
          // PostgreSQL cannot lock the nullable side of the appointment type
          // LEFT JOIN. Lock only the appointment row that owns the status
          // transition; the type row is read solely for policy metadata.
          .for("update", { of: appointments });

        if (!current) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Appointment not found",
          });
        }
        const decisionNote = input.ownerDecisionNote || "Clinic approved the cancellation request.";
        const request = input.ownerRequestId ? await lockOwnerRequest(tx,ctx.practiceId,input.ownerRequestId,{...current,kind:"cancel"}) : null;
        if (request?.state === "accepted") {
          assertOwnerRequestReplay(request,{status:"cancelled",note:decisionNote});
          const [appt] = await tx.select().from(appointments).where(and(eq(appointments.id,current.id),eq(appointments.practiceId,ctx.practiceId)));
          return {current,appt:appt!,replayed:true};
        }
        if (input.status === "checked_out") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: CLOSEOUT_BYPASS_MESSAGE,
          });
        }
        if (!canTransitionAppointmentStatus(current.status, input.status)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Cannot change appointment status from ${current.status} to ${input.status}.`,
          });
        }
        if ((input.status === "confirmed" || input.status === "checked_in") && current.typeId) {
          const [activeType] = await tx.select({ requiresDoctor: appointmentTypes.requiresDoctor }).from(appointmentTypes)
            .where(and(eq(appointmentTypes.id, current.typeId), eq(appointmentTypes.practiceId, ctx.practiceId), isNull(appointmentTypes.deletedAt))).for("share");
          if (!activeType) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Choose an active appointment type before confirming or checking in this appointment." });
          current.typeRequiresDoctor = activeType.requiresDoctor;
        }
        if (
          (input.status === "confirmed" || input.status === "checked_in") &&
          current.typeRequiresDoctor === 1 &&
          !current.doctorId
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              input.status === "confirmed"
                ? "Assign a doctor before confirming this appointment."
                : "Assign a doctor before checking in this appointment.",
          });
        }
        if (input.status === "confirmed" || input.status === "checked_in") {
          await appointmentLocationOrThrow({ db: tx as unknown as Database, practiceId: ctx.practiceId }, { ...current, lockTargets: true });
          if (input.status === "checked_in" && current.status === "scheduled" && current.isClientRequest) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Confirm this owner request and record the owner's agreement before check-in." });
        }
        if (
          input.status === "in_exam" &&
          (!current.patientId ||
            !current.clientId ||
            current.activePatientId !== current.patientId ||
            current.activeClientId !== current.clientId)
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Attach an active patient and matching client before starting the exam.",
          });
        }
        let restoredLocationId: string | undefined;
        if (
          (current.status === "cancelled" || current.status === "no_show") &&
          input.status !== "cancelled" &&
          input.status !== "no_show"
        ) {
          restoredLocationId = await appointmentLocationOrThrow(
            { db: tx as unknown as Database, practiceId: ctx.practiceId },
            current,
          );
          const existing = await fetchOverlapping(
            tx as unknown as Database,
            ctx.practiceId,
            current.startTime,
            current.endTime,
            current.id,
          );
          const message = conflictMessage(
            detectConflicts(
              {
                startTime: current.startTime,
                endTime: current.endTime,
                doctorId: current.doctorId,
                roomId: current.roomId,
                locationId: restoredLocationId,
                excludeId: current.id,
              },
              existing,
            ),
          );
          if (message) {
            throw new TRPCError({ code: "CONFLICT", message });
          }
        }
        const isNewConfirmation =
          current.status !== "confirmed" && input.status === "confirmed";
        let confirmationRecord:
          | {
              clientId: string;
              channel: "phone" | "email" | "portal";
              content: string;
              dedupeKey: string;
            }
          | undefined;
        if (isNewConfirmation) {
          if (!input.confirmationContactMethod) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                "Contact the client and record phone, email or portal confirmation before confirming this appointment.",
            });
          }
          if (!current.clientId) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                "Assign an active client before confirming this appointment.",
            });
          }
          const [client] = await tx
            .select({
              id: clients.id,
              email: clients.email,
              phone: clients.phone,
            })
            .from(clients)
            .where(
              and(
                eq(clients.id, current.clientId),
                eq(clients.practiceId, ctx.practiceId),
                activePracticePredicate(ctx.practiceId),
                isNull(clients.deletedAt),
              ),
            )
            .limit(1);
          if (!client) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Client not found",
            });
          }
          const contactAddress =
            input.confirmationContactMethod === "phone"
              ? client.phone?.trim()
              : client.email?.trim();
          if (input.confirmationContactMethod !== "portal" && !contactAddress) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                input.confirmationContactMethod === "phone"
                  ? "Add a client phone number or record email confirmation instead."
                  : "Add a client email address or record phone confirmation instead.",
            });
          }
          confirmationRecord = {
            clientId: client.id,
            channel: input.confirmationContactMethod,
            content: `Staff recorded that the client agreed by ${input.confirmationContactMethod} to the appointment scheduled for ${current.startTime.toISOString()}.`,
            dedupeKey: appointmentConfirmationDedupeKey({
              practiceId: ctx.practiceId,
              appointmentId: current.id,
              scheduledStateUpdatedAt: current.updatedAt,
            }),
          };
        }

        const [closeout] = await tx
          .select({ id: visitCloseouts.id, status: visitCloseouts.status })
          .from(visitCloseouts)
          .where(
            and(
              eq(visitCloseouts.appointmentId, input.id),
              eq(visitCloseouts.practiceId, ctx.practiceId),
              isNull(visitCloseouts.deletedAt),
            ),
          )
          .limit(1);
        if (
          closeout?.status === "clinical_finalized" ||
          closeout?.status === "completed"
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Clinical handoff is finalized. Complete the visit through closeout instead of changing its status.",
          });
        }

        if (confirmationRecord) {
          await tx.insert(communications).values({
            practiceId: ctx.practiceId,
            clientId: confirmationRecord.clientId,
            channel: confirmationRecord.channel,
            direction: "outbound",
            subject: "Appointment confirmation recorded",
            content: confirmationRecord.content,
            status: "sent",
            assignedTo: ctx.user.id,
            dedupeKey: confirmationRecord.dedupeKey,
          });
        }

        const [appt] = await tx
          .update(appointments)
          .set({
            status: input.status,
            ...(restoredLocationId ? { locationId: restoredLocationId } : {}),
          })
          .where(
            and(
              eq(appointments.id, input.id),
              eq(appointments.practiceId, ctx.practiceId),
              eq(appointments.status, current.status),
              activePracticePredicate(ctx.practiceId),
              isNull(appointments.deletedAt),
            ),
          )
          .returning();
        if (!appt) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Appointment status changed; try again.",
          });
        }
        if (
          closeout?.status === "draft" &&
          (input.status === "cancelled" || input.status === "no_show")
        ) {
          const now = new Date();
          await tx
            .update(visitCloseouts)
            .set({ deletedAt: now, updatedAt: now })
            .where(
              and(
                eq(visitCloseouts.id, closeout.id),
                eq(visitCloseouts.practiceId, ctx.practiceId),
                eq(visitCloseouts.status, "draft"),
                isNull(visitCloseouts.deletedAt),
              ),
            );
        }
        if (request) await acceptOwnerRequest(tx,request,ctx.user.id,decisionNote,{decisionInput:{status:"cancelled",note:decisionNote},targetUpdatedAt:appt.updatedAt.toISOString()});
        return { current, appt, replayed:false };
      });
      if (!replayed && appt.status === "checked_in") {
        await dispatchAppointmentWebhookAfterCommit(
          ctx,
          ctx.practiceId,
          "appointment.checked_in",
          {
            id: appt.id,
            appointmentId: appt.id,
            startTime: appt.startTime,
            endTime: appt.endTime,
            status: appt.status,
            previousStatus: current.status,
            patientId: appt.patientId,
            clientId: appt.clientId,
            doctorId: appt.doctorId,
            roomId: appt.roomId,
            locationId: appt.locationId,
            typeId: appt.typeId,
            source: "dashboard",
          },
        );
      }
      if (!replayed && appt.status === "cancelled") {
        await dispatchAppointmentWebhookAfterCommit(
          ctx,
          ctx.practiceId,
          "appointment.cancelled",
          {
            id: appt.id,
            appointmentId: appt.id,
            startTime: appt.startTime,
            endTime: appt.endTime,
            status: appt.status,
            previousStatus: current.status,
            patientId: appt.patientId,
            clientId: appt.clientId,
            doctorId: appt.doctorId,
            roomId: appt.roomId,
            locationId: appt.locationId,
            typeId: appt.typeId,
            source: "dashboard",
          },
        );
      }
      return appt;
    }),

  attachPatient: protectedProcedure
    .use(requireRole("admin", "veterinarian", "technician", "front_desk"))
    .input(
      z.object({
        id: z.string().guid(),
        patientId: z.string().guid(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        const [current] = await tx
          .select({
            id: appointments.id,
            status: appointments.status,
            patientId: appointments.patientId,
            clientId: appointments.clientId,
          })
          .from(appointments)
          .where(
            and(
              eq(appointments.id, input.id),
              eq(appointments.practiceId, ctx.practiceId),
              activePracticePredicate(ctx.practiceId),
              isNull(appointments.deletedAt),
            ),
          )
          .for("update");

        if (!current) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Appointment not found",
          });
        }
        if (
          !["scheduled", "confirmed", "checked_in", "in_exam"].includes(
            current.status,
          )
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "A patient can only be attached before the appointment is closed, cancelled, or marked no-show.",
          });
        }

        const [target] = await tx
          .select({
            id: patients.id,
            clientId: patients.clientId,
          })
          .from(patients)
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
              eq(patients.id, input.patientId),
              eq(patients.practiceId, ctx.practiceId),
              eq(patients.status, "active"),
              isNull(patients.deletedAt),
            ),
          )
          .for("share");

        if (!target) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Patient not found",
          });
        }
        if (current.patientId) {
          if (
            current.patientId === target.id &&
            current.clientId === target.clientId
          ) {
            return current;
          }
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "This appointment already has a patient. Do not silently retarget a clinical visit.",
          });
        }
        if (current.clientId && current.clientId !== target.clientId) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Choose a patient belonging to the client already attached to this appointment.",
          });
        }

        const [updated] = await tx
          .update(appointments)
          .set({
            patientId: target.id,
            clientId: target.clientId,
          })
          .where(
            and(
              eq(appointments.id, current.id),
              eq(appointments.practiceId, ctx.practiceId),
              eq(appointments.status, current.status),
              isNull(appointments.patientId),
              current.clientId
                ? eq(appointments.clientId, current.clientId)
                : isNull(appointments.clientId),
              activePracticePredicate(ctx.practiceId),
              isNull(appointments.deletedAt),
            ),
          )
          .returning({
            id: appointments.id,
            status: appointments.status,
            patientId: appointments.patientId,
            clientId: appointments.clientId,
          });
        if (!updated) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Appointment changed while attaching the patient. Refresh and retry.",
          });
        }
        return updated;
      }),
    ),

  delete: protectedProcedure
    .use(requireRole("admin", "veterinarian", "technician", "front_desk"))
    .input(
      z.object({
        id: z.string().guid(),
        reason: z.string().trim().min(3).max(500),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const deleted = await ctx.db.transaction(async (tx) => {
        await takeAppointmentSchedulingLock(
          tx as unknown as Database,
          ctx.practiceId,
        );
        const [current] = await tx
          .select()
          .from(appointments)
          .where(
            and(
              eq(appointments.id, input.id),
              eq(appointments.practiceId, ctx.practiceId),
              activePracticePredicate(ctx.practiceId),
              isNull(appointments.deletedAt),
            ),
          )
          .for("update");
        if (!current)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Appointment not found.",
          });
        if (
          !["scheduled", "confirmed", "cancelled", "no_show"].includes(
            current.status,
          )
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Visits that have started must be corrected through the encounter workspace.",
          });
        }
        // Keep the appointment visible whenever it owns clinical or financial evidence.
        const [evidence] = await tx
          .select({
            hasRecords: sql<boolean>`
          exists (select 1 from soap_notes where appointment_id = ${input.id}) or
          exists (select 1 from vital_signs where appointment_id = ${input.id}) or
          exists (select 1 from vaccination_records where appointment_id = ${input.id}) or
          exists (select 1 from lab_results where appointment_id = ${input.id}) or
          exists (select 1 from procedures where appointment_id = ${input.id}) or
          exists (select 1 from prescriptions where appointment_id = ${input.id}) or
          exists (select 1 from invoices where appointment_id = ${input.id}) or
          exists (select 1 from visit_closeouts where appointment_id = ${input.id} and deleted_at is null) or
          exists (select 1 from visit_work_items where appointment_id = ${input.id}) or
          exists (select 1 from consent_requests where appointment_id = ${input.id}) or
          exists (select 1 from files where appointment_id = ${input.id}) or
          exists (select 1 from capture_sessions where appointment_id = ${input.id}) or
          exists (select 1 from case_entries where appointment_id = ${input.id}) or
          exists (select 1 from visit_treatment_plans where appointment_id = ${input.id})
        `,
          })
          .from(appointments)
          .where(
            and(
              eq(appointments.id, input.id),
              eq(appointments.practiceId, ctx.practiceId),
            ),
          );
        if (!evidence || evidence.hasRecords) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "This appointment has clinical or billing records. Use the encounter workspace to correct it; its records cannot be deleted from the schedule.",
          });
        }
        const now = new Date();
        const [result] = await tx
          .update(appointments)
          .set({ status: "cancelled", deletedAt: now, updatedAt: now })
          .where(
            and(
              eq(appointments.id, input.id),
              eq(appointments.practiceId, ctx.practiceId),
              isNull(appointments.deletedAt),
            ),
          )
          .returning();
        if (!result)
          throw new TRPCError({
            code: "CONFLICT",
            message: "Appointment changed. Refresh and try again.",
          });
        return result;
      });
      await dispatchAppointmentWebhookAfterCommit(
        ctx,
        ctx.practiceId,
        "appointment.cancelled",
        {
          id: deleted.id,
          appointmentId: deleted.id,
          startTime: deleted.startTime,
          endTime: deleted.endTime,
          status: "cancelled",
          source: "dashboard",
          deleted: true,
        },
      );
      return { id: deleted.id };
    }),

  cancelRecurringSeries: protectedProcedure
    .use(requireRole("admin", "veterinarian", "front_desk"))
    .input(z.object({ seriesId: z.string().guid() }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();

      const result = await ctx.db.transaction(async (tx) => {
        const [series] = await tx
          .update(recurringSeries)
          .set({ deletedAt: now })
          .where(
            and(
              eq(recurringSeries.id, input.seriesId),
              eq(recurringSeries.practiceId, ctx.practiceId),
              activePracticePredicate(ctx.practiceId),
              isNull(recurringSeries.deletedAt),
            ),
          )
          .returning({ id: recurringSeries.id });

        if (!series) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Recurring series not found",
          });
        }

        const cancelled = await tx
          .update(appointments)
          .set({ status: "cancelled" })
          .where(
            and(
              eq(appointments.practiceId, ctx.practiceId),
              activePracticePredicate(ctx.practiceId),
              eq(appointments.recurringSeriesId, input.seriesId),
              isNull(appointments.deletedAt),
              gte(appointments.startTime, now),
              inArray(appointments.status, ["scheduled", "confirmed"]),
            ),
          )
          .returning({
            id: appointments.id,
            startTime: appointments.startTime,
            endTime: appointments.endTime,
            status: appointments.status,
            patientId: appointments.patientId,
            clientId: appointments.clientId,
            doctorId: appointments.doctorId,
            roomId: appointments.roomId,
            locationId: appointments.locationId,
            typeId: appointments.typeId,
            recurringSeriesId: appointments.recurringSeriesId,
          });

        return { seriesId: series.id, cancelled };
      });

      await Promise.all(
        result.cancelled.map((appt) =>
          dispatchAppointmentWebhookAfterCommit(
            ctx,
            ctx.practiceId,
            "appointment.cancelled",
            {
              id: appt.id,
              appointmentId: appt.id,
              startTime: appt.startTime,
              endTime: appt.endTime,
              status: appt.status,
              patientId: appt.patientId,
              clientId: appt.clientId,
              doctorId: appt.doctorId,
              roomId: appt.roomId,
              locationId: appt.locationId,
              typeId: appt.typeId,
              recurringSeriesId: appt.recurringSeriesId,
              source: "recurring_series",
            },
          ),
        ),
      );

      return {
        seriesId: result.seriesId,
        cancelledCount: result.cancelled.length,
      };
    }),

  reschedule: protectedProcedure
    .use(requireRole("admin", "veterinarian", "front_desk"))
    .input(rescheduleAppointmentInput)
    .mutation(async ({ ctx, input }) => ctx.db.transaction(async tx => {
      const txCtx = {...ctx,db:tx as unknown as Database};
      const startTime = new Date(input.startTime);
      const endTime = new Date(input.endTime);
      if (endTime <= startTime) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "End time must be after start time.",
        });
      }

      await takeAppointmentSchedulingLock(txCtx.db, ctx.practiceId);
      const [current] = await tx
        .select({
          id: appointments.id,
          updatedAt: appointments.updatedAt,
          status: appointments.status,
          startTime: appointments.startTime,
          endTime: appointments.endTime,
          patientId: appointments.patientId,
          clientId: appointments.clientId,
          doctorId: appointments.doctorId,
          roomId: appointments.roomId,
          locationId: appointments.locationId,
          typeId: appointments.typeId,
          typeRequiresDoctor: appointmentTypes.requiresDoctor,
        })
        .from(appointments)
        .leftJoin(
          appointmentTypes,
          and(
            eq(appointments.typeId, appointmentTypes.id),
            eq(appointmentTypes.practiceId, ctx.practiceId),
            isNull(appointmentTypes.deletedAt),
          ),
        )
        .where(
          and(
            eq(appointments.id, input.id),
            eq(appointments.practiceId, ctx.practiceId),
            activePracticePredicate(ctx.practiceId),
            isNull(appointments.deletedAt),
          ),
        )
        .for("update",{of:appointments});
      if (!current) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Appointment not found",
        });
      }
      const decisionNote = input.ownerDecisionNote || "Clinic approved the appointment change.";
      const decisionInput = {note:decisionNote,startTime:input.startTime,endTime:input.endTime,doctorId:input.doctorId === undefined ? "__unchanged__" : input.doctorId,roomId:input.roomId === undefined ? "__unchanged__" : input.roomId,locationId:input.locationId === undefined ? "__unchanged__" : input.locationId};
      const request = input.ownerRequestId ? await lockOwnerRequest(tx,ctx.practiceId,input.ownerRequestId,{...current,kind:"reschedule"}) : null;
      if (request?.state === "accepted") {
        assertOwnerRequestReplay(request,decisionInput);
        const [updated] = await tx.select().from(appointments).where(and(eq(appointments.id,current.id),eq(appointments.practiceId,ctx.practiceId)));
        return {...updated!,confirmationRequired:request.result?.confirmationRequired ?? false};
      }
      if (current.status !== "scheduled" && current.status !== "confirmed") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Only scheduled or confirmed appointments can be rescheduled.",
        });
      }

      // Fall back to the appointment's existing doctor/room when not changing them.
      const doctorId =
        input.doctorId === undefined ? current.doctorId : input.doctorId;
      const roomId = input.roomId === undefined ? current.roomId : input.roomId;
      const locationId = await appointmentLocationOrThrow(txCtx, {
        locationId:
          input.locationId === undefined
            ? current.locationId
            : input.locationId,
        doctorId,
        roomId,
      });
      const timeChanged =
        current.startTime.getTime() !== startTime.getTime() ||
        current.endTime.getTime() !== endTime.getTime();
      const locationChanged =
        input.locationId !== undefined && current.locationId !== locationId;
      const confirmationRequired =
        current.status === "confirmed" && (timeChanged || locationChanged);
      await assertAppointmentTargets(txCtx, {
        doctorId: input.doctorId,
        roomId: input.roomId,
      });
      if (
        current.status === "confirmed" &&
        !confirmationRequired &&
        current.typeRequiresDoctor === 1 &&
        !doctorId
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Assign a doctor before saving a confirmed appointment.",
        });
      }

      const existing = await fetchOverlapping(
        txCtx.db,
        ctx.practiceId,
        startTime,
        endTime,
        input.id, // exclude the appointment being moved
      );
      const result = detectConflicts(
        {
          startTime,
          endTime,
          doctorId,
          roomId,
          locationId,
          excludeId: input.id,
        },
        existing,
      );
      const message = conflictMessage(result);
      if (message) throw new TRPCError({ code: "CONFLICT", message });

      const [updated] = await tx
        .update(appointments)
        .set({
          startTime,
          endTime,
          doctorId: doctorId ?? null,
          roomId: roomId ?? null,
          locationId,
          status: confirmationRequired ? "scheduled" : current.status,
        })
        .where(
          and(
            eq(appointments.id, input.id),
            eq(appointments.practiceId, ctx.practiceId),
            eq(appointments.status, current.status),
            activePracticePredicate(ctx.practiceId),
            isNull(appointments.deletedAt),
          ),
        )
        .returning();
      if (!updated) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Appointment changed while rescheduling. Refresh and try again.",
        });
      }
      if (request) await acceptOwnerRequest(tx,request,ctx.user.id,decisionNote,{decisionInput,confirmationRequired,targetUpdatedAt:updated.updatedAt.toISOString()});
      await dispatchAppointmentWebhookAfterCommit(
        ctx,
        ctx.practiceId,
        "appointment.rescheduled",
        {
          id: updated.id,
          appointmentId: updated.id,
          previousStartTime: current.startTime,
          previousEndTime: current.endTime,
          startTime: updated.startTime,
          endTime: updated.endTime,
          status: updated.status,
          patientId: updated.patientId,
          clientId: updated.clientId,
          doctorId: updated.doctorId,
          roomId: updated.roomId,
          locationId: updated.locationId,
          typeId: updated.typeId,
          source: "dashboard",
        },
      );
      return { ...updated, confirmationRequired };
    })),

  /** Open slots on a given date for a doctor and/or room. */
  availableSlots: protectedProcedure
    .input(availableSlotsInput)
    .query(async ({ ctx, input }) => {
      const timezone = await practiceTimeZone(ctx);
      const dayStart = dateInputTimeUtcInstant(
        input.date,
        { hour: input.dayStartHour },
        timezone,
      );
      const dayEnd = dateInputTimeUtcInstant(
        input.date,
        { hour: input.dayEndHour },
        timezone,
      );

      await assertAppointmentTargets(ctx, {
        doctorId: input.doctorId,
        roomId: input.roomId,
      });
      const locationId = await appointmentLocationOrThrow(ctx, input);

      const coverage = input.doctorId
        ? await providerCoverageForDate(ctx.db, {
            practiceId: ctx.practiceId,
            date: input.date,
            timezone,
            locationId,
            doctorId: input.doctorId,
          })
        : { configured: false as const, windows: [] };
      const windows = coverage.configured
        ? intersectAvailabilityWindows(coverage.windows, {
            start: dayStart,
            end: dayEnd,
          })
        : [{ start: dayStart, end: dayEnd }];
      if (windows.length === 0) return [];

      const existing = await fetchOverlapping(
        ctx.db,
        ctx.practiceId,
        dayStart,
        dayEnd,
      );
      // Only the chosen doctor/room blocks availability; if neither given, any
      // booking on the day blocks (treat the schedule as a single resource).
      const busy = existing.filter((b) => {
        if (input.doctorId && b.doctorId === input.doctorId) return true;
        if (input.roomId && b.roomId === input.roomId) return true;
        return !input.doctorId && !input.roomId && b.locationId === locationId;
      });

      return findOpenSlotsAcrossWindows({
        windows,
        slotMinutes: input.durationMinutes,
        stepMinutes: input.stepMinutes,
        busy,
      });
    }),

  listLocations: protectedProcedure.query(async ({ ctx }) =>
    listActiveAppointmentLocations(ctx.db, ctx.practiceId),
  ),

  listTypes: protectedProcedure.query(async ({ ctx }) => {
    return ctx.db
      .select()
      .from(appointmentTypes)
      .where(
        and(
          eq(appointmentTypes.practiceId, ctx.practiceId),
          activePracticePredicate(ctx.practiceId),
          isNull(appointmentTypes.deletedAt),
        ),
      );
  }),

  listDoctors: protectedProcedure.query(async ({ ctx }) => {
    return ctx.db
      .select({
        id: users.id,
        name: users.name,
        locationId: users.locationId,
      })
      .from(users)
      .where(
        and(
          eq(users.practiceId, ctx.practiceId),
          eq(users.isVeterinarian, true),
          activePracticePredicate(ctx.practiceId),
          isNull(users.deletedAt),
        ),
      );
  }),

  listRooms: protectedProcedure
    .input(z.object({ locationId: z.string().guid().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const conditions = [
        eq(rooms.practiceId, ctx.practiceId),
        activePracticePredicate(ctx.practiceId),
        isNull(rooms.deletedAt),
      ];
      if (input?.locationId)
        conditions.push(eq(rooms.locationId, input.locationId));
      return ctx.db
        .select()
        .from(rooms)
        .where(and(...conditions));
    }),

  calendarSettings: protectedProcedure.query(async ({ ctx }) => ({
    timezone: await practiceTimeZone(ctx),
  })),

  createRecurring: protectedProcedure
    .use(requireRole("admin", "veterinarian", "front_desk"))
    .input(createRecurringInput)
    .mutation(async ({ ctx, input }) => {
      // Calculate the duration of a single appointment
      const firstStart = new Date(input.startTime);
      const firstEnd = new Date(input.endTime);
      const durationMs = firstEnd.getTime() - firstStart.getTime();

      if (durationMs <= 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "End time must be after start time.",
        });
      }

      const result = await ctx.db.transaction(async (tx) => {
        const txCtx = { ...ctx, db: tx as unknown as Database };
        await takeAppointmentSchedulingLock(txCtx.db, ctx.practiceId);
        const targets = await assertAppointmentTargets(txCtx, input);
        const locationId = await appointmentLocationOrThrow(txCtx, input);
        const timezone = await practiceTimeZone(txCtx);

        // Create the recurring series record and its appointments atomically so
        // a failed occurrence insert cannot leave a partial series behind.
        const lastOccurrenceDate = computeOccurrenceDate(
          firstStart,
          input.frequency,
          input.interval,
          input.occurrences - 1,
          timezone,
        );

        const [series] = await tx
          .insert(recurringSeries)
          .values({
            practiceId: ctx.practiceId,
            frequency: input.frequency,
            interval: input.interval,
            endDate: formatDateInputForTimeZone(
              lastOccurrenceDate,
              resolveRecurrenceTimeZone(timezone),
            ),
          })
          .returning();

        let created = 0;
        let skipped = 0;

        for (let i = 0; i < input.occurrences; i++) {
          const occStart = computeOccurrenceDate(
            firstStart,
            input.frequency,
            input.interval,
            i,
            timezone,
          );
          const occEnd = new Date(occStart.getTime() + durationMs);

          // Keep resource and conservative unassigned-location capacity aligned
          // with every other appointment writer.
          const existing = await fetchOverlapping(
            txCtx.db,
            ctx.practiceId,
            occStart,
            occEnd,
          );
          const result = detectConflicts(
            {
              startTime: occStart,
              endTime: occEnd,
              doctorId: input.doctorId,
              roomId: input.roomId,
              locationId,
            },
            existing,
          );
          if (hasConflict(result)) {
            skipped++;
            continue;
          }

          await tx.insert(appointments).values({
            practiceId: ctx.practiceId,
            patientId: input.patientId,
            clientId: targets.clientId,
            locationId,
            doctorId: input.doctorId,
            typeId: input.typeId,
            roomId: input.roomId,
            startTime: occStart,
            endTime: occEnd,
            notes: input.notes,
            recurringSeriesId: series!.id,
          });

          created++;
        }

        return { seriesId: series!.id, created, skipped };
      });
      if (result.created > 0) {
        await recordActivationAfterAppointmentCreated(
          ctx.db,
          ctx.practiceId,
          "appointments.createRecurring",
        );
      }
      return result;
    }),

  // ── ICS calendar feed ─────────────────────────────────────
  // A practice-wide read-only "subscribe by URL" feed (Google, Apple,
  // Outlook). One shared clinic calendar: same trust boundary as the
  // whiteboard, so any staff member may read or turn on the URL. The token
  // is a capability; rotation (admin-only) invalidates the old URL.

  /** Current feed URL, or null when the feed has not been turned on. */
  calendarFeed: protectedProcedure.query(async ({ ctx }) => {
    const [practice] = await ctx.db
      .select({ token: practices.calendarFeedToken })
      .from(practices)
      .where(and(eq(practices.id, ctx.practiceId), isNull(practices.deletedAt)))
      .limit(1);
    if (!practice) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Practice not found" });
    }
    return { url: calendarFeedUrl(practice.token) };
  }),

  /**
   * Turn the feed on. Idempotent under concurrency: COALESCE keeps the
   * first token ever written, so double-clicks and racing staff both get
   * the same URL back. (Viewers are blocked by the global mutation guard.)
   */
  enableCalendarFeed: protectedProcedure.mutation(async ({ ctx }) => {
    const candidate = generateCalendarFeedToken();
    const [updated] = await ctx.db
      .update(practices)
      .set({
        calendarFeedToken: sql`coalesce(${practices.calendarFeedToken}, ${candidate})`,
      })
      .where(and(eq(practices.id, ctx.practiceId), isNull(practices.deletedAt)))
      .returning({ token: practices.calendarFeedToken });
    if (!updated?.token) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Practice not found" });
    }
    return { url: calendarFeedUrl(updated.token)! };
  }),

  /** Replace the token. The old URL stops working for the whole clinic. */
  rotateCalendarFeed: protectedProcedure
    .use(requireRole("admin"))
    .mutation(async ({ ctx }) => {
      const [updated] = await ctx.db
        .update(practices)
        .set({ calendarFeedToken: generateCalendarFeedToken() })
        .where(
          and(eq(practices.id, ctx.practiceId), isNull(practices.deletedAt)),
        )
        .returning({ token: practices.calendarFeedToken });
      if (!updated?.token) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Practice not found",
        });
      }
      return { url: calendarFeedUrl(updated.token)! };
    }),
});

function calendarFeedUrl(token: string | null): string | null {
  return token ? `${appBaseUrl()}/api/calendar/${token}.ics` : null;
}
