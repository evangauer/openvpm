import { z } from "zod";

export const RECEPTIONIST_LEASE_SECONDS = 90;
export const RECEPTIONIST_MAX_EVENTS = 1000;
export const RECEPTIONIST_REQUEST_BYTES = 65536;
export const phoneNumberSchema = z.string().regex(/^\+[1-9]\d{7,14}$/, "Use an international phone number, for example +12025550123.");
const externalId = z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:\-]+$/);
const workerId = z.string().min(1).max(100).regex(/^[A-Za-z0-9_.:\-]+$/);
export const receptionistConfigSchema = z.object({
  locationId: z.string().uuid(),
  enabled: z.boolean(),
  greeting: z.string().trim().min(1).max(1000),
  instructions: z.string().trim().max(12000),
  hours: z.string().trim().max(2000),
  faqs: z.array(z.object({ question: z.string().trim().min(1).max(300), answer: z.string().trim().min(1).max(2000) }).strict()).max(30).default([]),
  emergencyInstructions: z.string().trim().max(2000).default(""),
  transferNumber: phoneNumberSchema.nullable(),
  voice: z.enum(["Ara", "Rex", "Sal", "Eve", "Leo"]),
  maxCallSeconds: z.number().int().min(60).max(900),
  maxConcurrentCalls: z.number().int().min(1).max(5),
}).strict();
export type ReceptionistConfigInput = z.infer<typeof receptionistConfigSchema>;
export const receptionistDraftSchema = receptionistConfigSchema.omit({ locationId: true, enabled: true });
export type ReceptionistDraft = z.infer<typeof receptionistDraftSchema>;
export const receptionistTestChecksSchema = z.object({ greeting: z.literal(true), practiceInformation: z.literal(true), messageCapture: z.literal(true), handoff: z.literal(true) }).strict();
export const DEFAULT_RECEPTIONIST_CONFIG = {
  enabled: false,
  greeting: "Thank you for calling. I'm the practice's AI receptionist. I can take a message, help with an appointment request, or connect you with the team.",
  instructions: "",
  hours: "",
  faqs: [] as Array<{ question: string; answer: string }>,
  emergencyInstructions: "",
  transferNumber: null,
  voice: "Ara",
  maxCallSeconds: 300,
  maxConcurrentCalls: 1,
} as const;

const messageFields = {
  callerName: z.string().trim().min(1).max(200),
  callbackNumber: phoneNumberSchema.nullable(),
  petName: z.string().trim().max(200).nullable(),
  body: z.string().trim().min(1).max(4000),
};
export const receptionistEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("transcript"), role: z.enum(["caller", "assistant"]), text: z.string().max(12000), itemId: externalId }).strict(),
  z.object({ type: z.literal("message"), ...messageFields }).strict(),
  z.object({ type: z.literal("appointment_request"), ...messageFields }).strict(),
  z.object({ type: z.literal("reconciliation"), outcome: z.enum(["transferred", "terminated"]), evidenceReference: z.string().trim().min(1).max(200) }).strict(),
  z.object({ type: z.literal("transfer"), state: z.enum(["requested", "connected", "failed", "unknown"]), detail: z.string().max(500).optional() }).strict(),
  z.object({
    type: z.literal("usage"),
    inputAudioTokens: z.number().int().min(0).max(10000000).optional(),
    outputAudioTokens: z.number().int().min(0).max(10000000).optional(),
    inputTextTokens: z.number().int().min(0).max(10000000).optional(),
    outputTextTokens: z.number().int().min(0).max(10000000).optional(),
  }).strict(),
]);
export type ReceptionistEvent = z.infer<typeof receptionistEventSchema>;
const ownership = { callId: z.string().uuid(), leaseToken: z.string().regex(/^[a-f0-9]{64}$/), workerId };
export const terminalReasonSchema = z.enum(["completed", "failed", "transferred", "duration_limit", "admission_revoked", "recovered"]);
export const internalRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("service_status"), workerId, phoneNumbers: z.array(phoneNumberSchema).min(1).max(1000), storageReady: z.boolean(), version: z.string().min(1).max(40) }).strict(),
  z.object({ action: z.literal("admit"), providerCallId: externalId, calledNumber: phoneNumberSchema, callerNumber: phoneNumberSchema.nullable(), webhookEventId: externalId, workerId, admissionToken: ownership.leaseToken }).strict(),
  z.object({ action: z.literal("heartbeat"), ...ownership }).strict(),
  z.object({ action: z.literal("event"), ...ownership, eventId: externalId, event: receptionistEventSchema }).strict(),
  z.object({ action: z.literal("complete"), ...ownership, reason: terminalReasonSchema, durationSeconds: z.number().int().min(0).max(86400).optional(), usageVerified: z.boolean(), providerTerminated: z.literal(true) }).strict(),
  z.object({ action: z.literal("inspect_recovery"), workerId, callId: ownership.callId }).strict(),
  z.object({ action: z.literal("claim_recovery"), ...ownership }).strict(),
  z.object({ action: z.literal("recover"), workerId, limit: z.number().int().min(1).max(25).default(10) }).strict(),
]);
export type InternalRequest = z.infer<typeof internalRequestSchema>;
export type RuntimeConfig = {
  practiceName: string;
  locationName: string;
  timezone: string;
  hours: string;
  faqs?: Array<{ question: string; answer: string }>;
  emergencyInstructions?: string;
  greeting: string;
  instructions: string;
  transferNumber: string | null;
  maxCallSeconds: number;
  voice: string;
};
export type InternalResponse =
  | { status: "recovery_inspection"; callId: string; providerCallId: string; startedAt: string; maxCallSeconds: number; callStatus: "active" | "recovering" | "ended"; leaseExpiresAt: string }
  | { status: "recovery_claimed"; callId: string; providerCallId: string; startedAt: string; maxCallSeconds: number; leaseToken: string; leaseExpiresAt: string }
  | { status: "status_recorded" }
  | { status: "admitted"; callId: string; leaseToken: string; leaseExpiresAt: string; startedAt: string; config: RuntimeConfig }
  | { status: "admission_recovery"; callId: string; leaseToken: string; startedAt: string; maxCallSeconds: number }
  | { status: "duplicate" }
  | { status: "denied"; reason: string }
  | { status: "recorded" }
  | { status: "rejected"; reason: string }
  | { status: "continue"; leaseExpiresAt: string }
  | { status: "stop"; reason: string }
  | { status: "completed" }
  | { status: "recovery"; calls: Array<{ callId: string; leaseToken: string; providerCallId: string; startedAt: string; maxCallSeconds: number }> };

const isoDate = z.string().datetime({ offset: true });
export const runtimeConfigSchema = z.object({
  practiceName: z.string().min(1).max(255), locationName: z.string().min(1).max(255),
  timezone: z.string().min(1).max(64), hours: z.string().max(2000), greeting: z.string().min(1).max(1000),
  faqs: receptionistConfigSchema.shape.faqs, emergencyInstructions: receptionistConfigSchema.shape.emergencyInstructions,
  instructions: z.string().max(12000), transferNumber: phoneNumberSchema.nullable(),
  maxCallSeconds: z.number().int().min(60).max(900), voice: receptionistConfigSchema.shape.voice,
}).strict();
export const internalResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("recovery_inspection"), callId: ownership.callId, providerCallId: externalId, startedAt: isoDate, maxCallSeconds: z.number().int().min(60).max(900), callStatus: z.enum(["active", "recovering", "ended"]), leaseExpiresAt: isoDate }).strict(),
  z.object({ status: z.literal("recovery_claimed"), callId: ownership.callId, leaseToken: ownership.leaseToken, providerCallId: externalId, startedAt: isoDate, maxCallSeconds: z.number().int().min(60).max(900), leaseExpiresAt: isoDate }).strict(),
  z.object({ status: z.literal("status_recorded") }).strict(),
  z.object({ status: z.literal("admitted"), callId: z.string().uuid(), leaseToken: ownership.leaseToken, leaseExpiresAt: isoDate, startedAt: isoDate, config: runtimeConfigSchema }).strict(),
  z.object({ status: z.literal("admission_recovery"), callId: z.string().uuid(), leaseToken: ownership.leaseToken, startedAt: isoDate, maxCallSeconds: z.number().int().min(60).max(900) }).strict(),
  z.object({ status: z.literal("duplicate") }).strict(),
  z.object({ status: z.literal("denied"), reason: z.string().max(200) }).strict(),
  z.object({ status: z.literal("recorded") }).strict(),
  z.object({ status: z.literal("rejected"), reason: z.string().max(200) }).strict(),
  z.object({ status: z.literal("continue"), leaseExpiresAt: isoDate }).strict(),
  z.object({ status: z.literal("stop"), reason: z.string().max(200) }).strict(),
  z.object({ status: z.literal("completed") }).strict(),
  z.object({ status: z.literal("recovery"), calls: z.array(z.object({ callId: z.string().uuid(), leaseToken: ownership.leaseToken, providerCallId: externalId, startedAt: isoDate, maxCallSeconds: z.number().int().min(60).max(900) }).strict()).max(25) }).strict(),
]);
