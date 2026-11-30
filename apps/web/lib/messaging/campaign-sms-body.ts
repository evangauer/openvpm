export const SMS_COMPLIANCE_FOOTER = "Reply STOP to opt out or HELP for help.";
export const SMS_MAX_BODY_LENGTH = 1600;
const EMBEDDED_COMPLIANCE_COPY =
  /\breply\s+(?:stop|help)\b|\bstop\s+to\s+opt\s*out\b|\bhelp\s+for\s+help\b/i;

export function prepareCampaignSmsBody(input: {
  registeredDisplayName: string;
  content: string;
}): { success: true; body: string } | { success: false; error: string } {
  const displayName = input.registeredDisplayName.trim();
  let content = input.content.trim();
  if (!displayName) {
    return {
      success: false,
      error: "Registered clinic display name is blank.",
    };
  }
  if (!content) {
    return { success: false, error: "SMS message content cannot be blank." };
  }
  if (EMBEDDED_COMPLIANCE_COPY.test(content)) {
    return {
      success: false,
      error:
        "Do not add STOP or HELP instructions; OpenVPM adds the registered compliance footer automatically.",
    };
  }
  const repeatedPrefix = `${displayName}:`;
  if (
    content.toLocaleLowerCase().startsWith(repeatedPrefix.toLocaleLowerCase())
  ) {
    content = content.slice(repeatedPrefix.length).trim();
  }
  const body = `${displayName}: ${content} ${SMS_COMPLIANCE_FOOTER}`;
  if (body.length > SMS_MAX_BODY_LENGTH) {
    return {
      success: false,
      error: `Final SMS body exceeds ${SMS_MAX_BODY_LENGTH} characters after clinic identity and compliance copy are added.`,
    };
  }
  return { success: true, body };
}
