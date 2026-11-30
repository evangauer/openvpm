import { isDeepStrictEqual } from "node:util";
import { phoneNumberSchema, receptionistDraftSchema, type ReceptionistDraft } from "@openpims/receptionist";

type DraftSource = Omit<ReceptionistDraft, "voice"> & { voice: string };
type ConfigSource = DraftSource & {
  enabled: boolean;
  draftRevision: number;
  publishedRevision: number | null;
  publishedConfig: unknown;
  testCallerNumber: string | null;
  testExpiresAt: Date | null;
  testRevision: number | null;
};

export function configurationDraft(config: DraftSource): ReceptionistDraft {
  return receptionistDraftSchema.parse({
    greeting: config.greeting, instructions: config.instructions, hours: config.hours,
    faqs: config.faqs, emergencyInstructions: config.emergencyInstructions,
    transferNumber: config.transferNumber, voice: config.voice,
    maxCallSeconds: config.maxCallSeconds, maxConcurrentCalls: config.maxConcurrentCalls,
  });
}

export function draftContentReady(draft: ReceptionistDraft): boolean {
  return Boolean(draft.hours.trim() && draft.emergencyInstructions.trim() && (draft.instructions.trim() || draft.faqs.length));
}

/** Live calls read only the published snapshot; the draft is limited to its test caller. */
export function selectCallConfiguration(config: ConfigSource, callerNumber: string | null, now: Date) {
  if (callerNumber && callerNumber === config.testCallerNumber && config.testExpiresAt && config.testExpiresAt > now && config.testRevision === config.draftRevision) {
    return { mode: "test" as const, revision: config.draftRevision, draft: configurationDraft(config) };
  }
  if (!config.enabled || !config.publishedRevision) return null;
  const published = receptionistDraftSchema.safeParse(config.publishedConfig);
  return published.success ? { mode: "live" as const, revision: config.publishedRevision, draft: published.data } : null;
}

export function testCallCanContinue(config: Pick<ConfigSource, "testCallerNumber" | "testExpiresAt" | "testRevision" | "draftRevision">, call: { callerNumber: string | null; configRevision: number }, now: Date): boolean {
  return Boolean(config.testExpiresAt && config.testExpiresAt > now && config.testCallerNumber === call.callerNumber && config.testRevision === call.configRevision && config.draftRevision === call.configRevision);
}

/** The whole routed phone set is part of tested publication, not just the called line. */
export function phoneNumbersMatch(current: readonly string[], snapshot: unknown): boolean {
  const parsed = phoneNumberSchema.array().min(1).max(10000).safeParse(snapshot);
  return parsed.success && current.length > 0 && isDeepStrictEqual([...current].sort(), [...parsed.data].sort());
}

export function callConfigurationSnapshot(draft: ReceptionistDraft, phoneNumbers: readonly string[]) {
  return { ...draft, phoneNumbers: [...phoneNumbers].sort() };
}

export function testSnapshotMatches(snapshot: unknown, draft: ReceptionistDraft, phoneNumbers: readonly string[]): boolean {
  return phoneNumbers.length > 0 && isDeepStrictEqual(snapshot, callConfigurationSnapshot(draft, phoneNumbers));
}
