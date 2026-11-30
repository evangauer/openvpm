import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { phoneNumberSchema } from "@openpims/receptionist";

const bindingSchema = z.object({
  phoneNumber: phoneNumberSchema,
  practiceId: z.string().uuid(),
  locationId: z.string().uuid(),
}).strict();
export type PhoneBinding = z.infer<typeof bindingSchema>;

export function receptionistEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.RECEPTIONIST_ENABLED === "true";
}

/** Bad or ambiguous operator configuration disables routing rather than guessing a tenant. */
export function phoneBindings(env: Readonly<Record<string, string | undefined>> = process.env): PhoneBinding[] {
  try {
    const rows = z.array(bindingSchema).max(10000).parse(JSON.parse(env.RECEPTIONIST_PHONE_BINDINGS ?? "[]"));
    if (new Set(rows.map((row) => row.phoneNumber)).size !== rows.length) return [];
    return rows;
  } catch {
    return [];
  }
}

export function hostedIncludedSeconds(env: Readonly<Record<string, string | undefined>> = process.env): number | null {
  const raw = env.RECEPTIONIST_HOSTED_INCLUDED_SECONDS;
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= 100000000 ? value : null;
}

export function internalTokenConfigured(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return (env.RECEPTIONIST_INTERNAL_TOKEN?.length ?? 0) >= 32;
}

export function authenticateInternalRequest(authorization: string | null, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (!internalTokenConfigured(env) || !authorization?.startsWith("Bearer ")) return false;
  const supplied = authorization.slice(7);
  if (supplied.length > 1024) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(supplied), digest(env.RECEPTIONIST_INTERNAL_TOKEN!));
}

export const hashLease = (token: string) => createHash("sha256").update(token).digest("hex");
export const periodMonth = (date: Date) => date.toISOString().slice(0, 7);

export function canReserveCall(input: {
  activeCount: number;
  maxConcurrentCalls: number;
  usedSeconds: number;
  reservedSeconds: number;
  requestedSeconds: number;
  includedSeconds: number | null;
  hosted: boolean;
}): string | null {
  if (input.activeCount >= input.maxConcurrentCalls) return "concurrency_limit";
  if (input.hosted && input.includedSeconds === null) return "voice_allowance_not_configured";
  if (input.hosted && input.usedSeconds + input.reservedSeconds + input.requestedSeconds > input.includedSeconds!) return "voice_allowance_exhausted";
  return null;
}

/** Unknown crash usage conservatively consumes its reservation; it is never invoiced as verified cost. */
export function settlementBudget(input: { reservedSeconds: number; elapsedSeconds: number; durationSeconds?: number; usageVerified: boolean }): number {
  if (input.usageVerified && input.durationSeconds !== undefined) return input.durationSeconds;
  return Math.max(input.reservedSeconds, Math.ceil(input.elapsedSeconds), input.durationSeconds ?? 0);
}

export function mayUseReceptionist(role: string | undefined): boolean {
  return ["admin", "veterinarian", "technician", "front_desk"].includes(role ?? "");
}
