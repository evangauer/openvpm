export function staffPilotConsentDisclosure(
  displayName: string,
  senderE164: string | null,
) {
  const destination = senderE164
    ? ` to ${senderE164}`
    : " to the dedicated pilot number";
  return {
    version: "staff_pilot_v1",
    snapshot: `By texting START${destination} from my designated mobile number, I agree to receive automated internal test-account status notifications and acknowledgment replies from ${displayName}. Participation is optional. Message frequency varies. Message and data rates may apply. Consent is not a condition of purchase. Reply STOP to opt out or HELP for help.`,
  };
}

export const STAFF_PILOT_MESSAGES = [
  "Your internal test account is active.",
  "A synthetic status update is ready in your test account.",
  "We received your internal test reply.",
] as const;
