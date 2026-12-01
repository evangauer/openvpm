import type { MessagingProgramKind } from "@openpims/db";

export function campaignReferenceId(
  practiceId: string,
  programKind: MessagingProgramKind,
) {
  const program = programKind === "staff_pilot" ? "staff" : "clinic";
  return `openvpm-${program}-${practiceId}`;
}

export function staffPilotKeywordMessages(
  displayName: string,
  supportPhone: string,
) {
  return {
    optinMessage: `${displayName}: Staff test-account SMS request received. Approved staff only. Frequency varies. Msg & data rates may apply. Call ${supportPhone} or reply HELP for help. Reply STOP to opt out.`,
    optoutMessage: `${displayName}: You have opted out of staff test-account texts. Reply START to request enrollment again.`,
    helpMessage: `${displayName} staff test-account SMS help: call ${supportPhone}. Frequency varies. Msg & data rates may apply. Reply STOP to opt out.`,
  };
}
