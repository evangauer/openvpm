/** Online changes need clinic review. Urgent changes go directly to the clinic. */
export const OWNER_CHANGE_NOTICE_HOURS = 24;
export function appointmentRequestEligibility(status: string, startTime: Date | string, now = new Date()): string | null {
  if (status !== "scheduled" && status !== "confirmed") return "Only upcoming scheduled or confirmed appointments can be changed.";
  if (new Date(startTime).getTime() <= now.getTime() + OWNER_CHANGE_NOTICE_HOURS * 3_600_000) return `Online change requests close ${OWNER_CHANGE_NOTICE_HOURS} hours before the appointment. Please call the clinic.`;
  return null;
}
