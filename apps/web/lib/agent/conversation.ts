import { z } from "zod";
import { AGENT_INSTRUCTION_MAX_LENGTH } from "./policy";
import {
  AGENT_HISTORY_MESSAGE_MAX_LENGTH,
  agentConversationContextSchema,
  agentReferenceSchema,
} from "./context";

import { agentObservationSchema } from "./observations";

export const AGENT_CONVERSATION_CLEARED = "openvpm-agent-conversation-cleared";
export const AGENT_STORAGE_KEY = "openvpm.agent.conversation.v1";
export const AGENT_IDLE_MS = 30 * 60_000;
export const AGENT_ABSOLUTE_MS = 4 * 60 * 60_000;
export const AGENT_STORAGE_MAX_CHARS = 80_000;
const messageSchema = z.object({
  id: z.number().int().nonnegative(),
  role: z.enum(["user", "assistant"]),
  content: z.string().max(AGENT_HISTORY_MESSAGE_MAX_LENGTH),
  isError: z.boolean().optional(),
  observations: z.array(agentObservationSchema).max(4).optional(),
});
export const agentEntitySchema = agentReferenceSchema.extend({
  label: z.string().max(300),
  patientId: z.string().guid().optional(),
  clientId: z.string().guid().optional(),
  ownerName: z.string().max(300).optional(),
  species: z.string().max(80).optional(),
  startTime: z.string().datetime().optional(),
});
const conversationSchema = z.object({
  version: z.literal(1),
  scope: z.string().min(1).max(300),
  createdAt: z.number().finite().nonnegative(),
  lastActivityAt: z.number().finite().nonnegative(),
  messages: z.array(messageSchema).max(20),
  draft: z.string().max(AGENT_INSTRUCTION_MAX_LENGTH),
  context: agentConversationContextSchema,
  entities: z.array(agentEntitySchema).max(12),
  interrupted: z.boolean(),
});
export type SavedAgentConversation = z.infer<typeof conversationSchema>;
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function agentConversationExpired(
  saved: Pick<SavedAgentConversation, "createdAt" | "lastActivityAt">,
  now: number,
) {
  return (
    saved.createdAt > now ||
    saved.lastActivityAt > now ||
    saved.lastActivityAt < saved.createdAt ||
    now - saved.lastActivityAt >= AGENT_IDLE_MS ||
    now - saved.createdAt >= AGENT_ABSOLUTE_MS
  );
}
export function clearAgentConversation(storage?: Store) {
  try {
    (storage ?? window.sessionStorage).removeItem(AGENT_STORAGE_KEY);
  } catch {
    /* Storage may be unavailable. */
  }
  if (!storage && typeof window !== "undefined")
    window.dispatchEvent(new Event(AGENT_CONVERSATION_CLEARED));
}
export function readAgentConversation(
  storage: Store,
  scope: string | null,
  now = Date.now(),
): SavedAgentConversation | null {
  try {
    const raw = storage.getItem(AGENT_STORAGE_KEY);
    if (!raw) return null;
    if (!scope || raw.length > AGENT_STORAGE_MAX_CHARS)
      throw new Error("Invalid scope or size");
    const saved = conversationSchema.parse(JSON.parse(raw));
    if (saved.scope !== scope || agentConversationExpired(saved, now))
      throw new Error("Expired or wrong session");
    return saved;
  } catch {
    clearAgentConversation(storage);
    return null;
  }
}
export function writeAgentConversation(
  storage: Store,
  candidate: SavedAgentConversation,
  now = Date.now(),
): boolean {
  try {
    // Parse strips unknown properties, including raw tool results, write permission and mutation arguments.
    const saved = conversationSchema.parse(candidate);
    if (agentConversationExpired(saved, now)) {
      clearAgentConversation(storage);
      return false;
    }
    let raw = JSON.stringify(saved);
    while (raw.length > AGENT_STORAGE_MAX_CHARS && saved.messages.length > 1) {
      saved.messages.shift();
      raw = JSON.stringify(saved);
    }
    if (raw.length > AGENT_STORAGE_MAX_CHARS)
      throw new Error("Conversation too large");
    storage.setItem(AGENT_STORAGE_KEY, raw);
    return true;
  } catch {
    clearAgentConversation(storage);
    return false;
  }
}
