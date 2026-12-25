import { dateInputTimeUtcInstant } from "../date-input";
import { toISODate } from "./calendar-views";

/**
 * Pure slot math and payload building for dragging an appointment block on
 * the day calendar.
 *
 * The calendar lays out one px-per-hour column that starts at `startHour`.
 * A dropped block keeps the offset it was grabbed at, so the new top edge is
 * the drop point minus that offset. The top edge is snapped to the nearest
 * slot and clamped so the block stays inside the visible hours.
 */
export const CALENDAR_DRAG_SNAP_MINUTES = 30;

export function canRescheduleAppointment(status: string): boolean {
  return status === "scheduled" || status === "confirmed";
}

export type CalendarDragGrid = {
  startHour: number;
  endHour: number;
  durationMinutes: number;
  snapMinutes?: number;
};

/**
 * Snap a start time (minutes since midnight) to the slot grid and clamp it so
 * a block of `durationMinutes` stays inside the visible hours. Use this for
 * both the dropped position and the block's current position, so a block
 * that is off-grid (e.g. 10:15) compares equal to its own drop-in-place slot.
 */
export function snapStartMinutes(totalMinutes: number, grid: CalendarDragGrid): number {
  const snap = grid.snapMinutes ?? CALENDAR_DRAG_SNAP_MINUTES;
  const snapped = Math.round(totalMinutes / snap) * snap;
  const earliest = grid.startHour * 60;
  const latest = Math.max(earliest, grid.endHour * 60 - grid.durationMinutes);
  return Math.min(Math.max(snapped, earliest), latest);
}

export function dropStartMinutes(input: {
  dropY: number;
  grabOffsetY: number;
  hourHeight: number;
  startHour: number;
  endHour: number;
  durationMinutes: number;
  snapMinutes?: number;
}): number {
  const topY = input.dropY - input.grabOffsetY;
  const rawMinutes = input.startHour * 60 + (topY / input.hourHeight) * 60;
  return snapStartMinutes(rawMinutes, input);
}

export function formatMinutesAsTimeInput(totalMinutes: number): string {
  const hour = Math.floor(totalMinutes / 60);
  const minute = totalMinutes % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export type MoveableAppointment = {
  id: string;
  startTime: Date | string;
  endTime: Date | string;
  locationId?: string | null;
  doctorId?: string | null;
  roomId?: string | null;
};

/**
 * Build the `appointments.reschedule` input for a drag. The day is taken in
 * the practice timezone, the duration is kept, and the doctor, room and
 * location are passed through unchanged.
 */
export function buildAppointmentMoveInput(input: {
  appointment: MoveableAppointment;
  startTime: string;
  timeZone?: string | null;
}) {
  const { appointment, startTime, timeZone } = input;
  const start = new Date(appointment.startTime);
  const end = new Date(appointment.endTime);
  const startDt = dateInputTimeUtcInstant(
    toISODate(start, timeZone),
    {
      hour: Number(startTime.split(":")[0]),
      minute: Number(startTime.split(":")[1]),
    },
    timeZone
  );
  const endDt = new Date(startDt.getTime() + (end.getTime() - start.getTime()));
  return {
    id: appointment.id,
    startTime: startDt.toISOString(),
    endTime: endDt.toISOString(),
    locationId: appointment.locationId ?? undefined,
    doctorId: appointment.doctorId ?? null,
    roomId: appointment.roomId ?? null,
  };
}
