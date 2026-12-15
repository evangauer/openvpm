// Use the current booking for the owner copy. The original signed instructions
// and prior revisions remain available in the clinical record.
export function ownerFollowUp(
  signed: {
    followUpDisposition: string | null;
    followUpResolution: string | null;
    followUpDueDate: string | null;
  },
  booking: { status: string; startTime: Date | string } | null,
  formatTime: (value: Date | string) => string,
  formatDay: (value: string) => string,
) {
  if (signed.followUpResolution === "completed") return "Completed";
  if (signed.followUpResolution === "not_needed")
    return "No further booking needed";
  if (
    signed.followUpResolution === "scheduled" ||
    signed.followUpDisposition === "scheduled"
  ) {
    if (booking && ["scheduled", "confirmed"].includes(booking.status))
      return formatTime(booking.startTime);
    if (booking?.status === "checked_out") return "Completed";
    if (booking?.status === "in_exam" || booking?.status === "checked_in")
      return "Visit in progress";
    return "Contact the clinic to confirm follow-up";
  }
  if (signed.followUpDisposition === "needed" && signed.followUpDueDate)
    return "Needed by " + formatDay(signed.followUpDueDate);
  return undefined;
}
