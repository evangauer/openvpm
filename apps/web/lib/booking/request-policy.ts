import { TRPCError } from "@trpc/server";
import { bookingWindowForDate, isDateWithinBookingWindow, minimumBookableInstant, type BookingPageConfig } from "./page-config";
import { PREVISIT_INTAKE_FIELD_DEFINITIONS, preflightOnlineBookingAppointmentNote, type PrevisitIntake } from "./previsit-intake";

/** Both entry points validate current clinic policy, including stale submissions. */
export function validateBookingIntake(config: BookingPageConfig, reason: string, intake: PrevisitIntake = {}) {
  for (const [key, value] of Object.entries(intake)) {
    if (value && !config.intakeFieldKeys.includes(key as keyof PrevisitIntake)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "One or more optional intake fields are no longer enabled. Refresh the page and try again." });
    }
  }
  for (const key of config.requiredIntakeFieldKeys ?? []) {
    if (!intake[key]?.trim()) {
      const label = PREVISIT_INTAKE_FIELD_DEFINITIONS.find((field) => field.key === key)!.label;
      throw new TRPCError({ code: "BAD_REQUEST", message: `${label} is required.` });
    }
  }
  const result = preflightOnlineBookingAppointmentNote({ reason, intake });
  if (!result.ok) throw new TRPCError({ code: "BAD_REQUEST", message: result.message });
  return result.note;
}

export function assertBookingType(config: BookingPageConfig, typeId?: string) {
  if (!typeId || !config.bookableTypeIds.includes(typeId)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Appointment type not found" });
  }
}

export function assertBookingSlot(config: BookingPageConfig, date: string, timezone: string | null, slot: { startTime: Date; endTime: Date }) {
  const window = bookingWindowForDate(config, date, timezone);
  if (slot.startTime < minimumBookableInstant(config)) throw new TRPCError({ code: "BAD_REQUEST", message: "That time is too soon. Please choose a later time." });
  if (!isDateWithinBookingWindow(config, date) || !window || slot.startTime < window.dayStart || slot.endTime > window.dayEnd) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an available time within the clinic's appointment request hours and booking window." });
  }
}

export function bookingIntakeAnswers(config: BookingPageConfig, intake: PrevisitIntake = {}) {
  return PREVISIT_INTAKE_FIELD_DEFINITIONS.filter((field) => config.intakeFieldKeys.includes(field.key))
    .map((field) => ({ key: field.key, label: field.label, answer: intake[field.key]?.trim() || null, required: (config.requiredIntakeFieldKeys ?? []).includes(field.key) }));
}
