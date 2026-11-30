/**
 * What a clinic sees when a run does not end in an answer.
 *
 * A provider failure carries the provider's own words: project names, billing
 * links, quota details. Those are for the operator's logs, never for the
 * person who asked the question.
 */
export const AGENT_RUN_FAILED_MESSAGE =
  "OpenVPM AI could not answer just now. Try again in a moment.";

export const AGENT_OUT_OF_STEPS_MESSAGE =
  "I looked through the clinic's records but could not finish answering. Try a narrower question, such as one client, one patient or one date.";

export const AGENT_NO_ANSWER_MESSAGE =
  "I could not put together an answer to that. Try asking it another way.";

/**
 * The text of a finished run. A run that used every step on lookups ends
 * without a final message; say so instead of showing an empty reply.
 */
export function agentReplyText(
  text: string | null | undefined,
  finishReason: string | null | undefined,
): string {
  const trimmed = text?.trim() ?? "";
  if (trimmed) return trimmed;
  return finishReason === "tool-calls"
    ? AGENT_OUT_OF_STEPS_MESSAGE
    : AGENT_NO_ANSWER_MESSAGE;
}
