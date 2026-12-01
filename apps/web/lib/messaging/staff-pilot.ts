import { envFlagEnabled } from "@/lib/env-bool";
import { hostedMessagingLaunchDecision } from "./launch-gate";
import { envValue } from "./env";

export const STAFF_PILOT_CONSENT_SOURCE = "inbound_staff_pilot_start:v1";

export function isDesignatedStaffPilot(practiceId: string): boolean {
  return (
    practiceId ===
    envValue("OPENVPM_SMS_STAFF_PILOT_PRACTICE_ID")?.toLowerCase()
  );
}

function designatedHandsets(practiceId: string): string[] {
  if (!isDesignatedStaffPilot(practiceId)) return [];
  const recipients = (envValue("OPENVPM_SMS_STAFF_PILOT_RECIPIENTS") ?? "")
    .split(",")
    .map((value) => value.trim());
  return recipients.every((number) => /^\+1\d{10}$/.test(number))
    ? recipients
    : [];
}

export function hasStaffPilotRecipients(practiceId: string): boolean {
  return designatedHandsets(practiceId).length > 0;
}

export function isStaffPilotRecipient(
  practiceId: string,
  destinationE164: string,
): boolean {
  return designatedHandsets(practiceId).includes(destinationE164);
}

export function staffPilotEnrollmentOpen(
  practiceId: string,
  locationId: string,
): boolean {
  return (
    hasStaffPilotRecipients(practiceId) &&
    envFlagEnabled("HOSTED_BILLING_ENABLED") &&
    !envFlagEnabled("NEXT_PUBLIC_DEMO_MODE") &&
    envValue("MESSAGING_PROVIDER")?.toLowerCase() === "telnyx" &&
    envFlagEnabled("MESSAGING_INBOUND_ENABLED") &&
    hostedMessagingLaunchDecision({ practiceId, locationId }).allowed
  );
}
