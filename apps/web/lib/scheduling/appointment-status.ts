export const appointmentStatusValues = [
  "scheduled",
  "confirmed",
  "checked_in",
  "in_exam",
  "checked_out",
  "no_show",
  "cancelled",
] as const;

export type AppointmentStatus = (typeof appointmentStatusValues)[number];

export function appointmentDisplayStatus(status: string, isClientRequest = false, owner = false): string {
  if (status === "scheduled" && isClientRequest) return "Requested — awaiting confirmation";
  if (owner && status === "checked_out") return "Completed";
  return status.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

const allowedAppointmentStatusTransitions: Record<
  AppointmentStatus,
  readonly AppointmentStatus[]
> = {
  scheduled: ["confirmed", "checked_in", "no_show", "cancelled"],
  confirmed: ["scheduled", "checked_in", "no_show", "cancelled"],
  checked_in: ["in_exam", "no_show", "cancelled"],
  in_exam: ["checked_out", "cancelled"],
  checked_out: [],
  no_show: ["scheduled"],
  cancelled: ["scheduled"],
};

export function canTransitionAppointmentStatus(
  current: AppointmentStatus,
  next: AppointmentStatus
): boolean {
  if (current === next) return true;
  return allowedAppointmentStatusTransitions[current].includes(next);
}
