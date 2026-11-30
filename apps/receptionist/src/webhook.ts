import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { phoneNumberSchema } from "@openpims/receptionist";

const incomingSchema = z.object({
  type: z.literal("realtime.call.incoming"),
  data: z.object({
    call_id: z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:\-]+$/),
    sip_headers: z.array(z.object({ name: z.string().max(100), value: z.string().max(1000) })).max(100),
  }),
});

export type IncomingCall = { providerCallId: string; calledNumber: string; callerNumber: string | null; webhookEventId: string };

export function sipPhoneNumber(value: string): string | null {
  // Accept the documented bare E.164 format and conventional SIP name-addr.
  const trimmed = value.trim();
  if (phoneNumberSchema.safeParse(trimmed).success) return trimmed;
  const uri = /^(?:[^<>]*<)?(?:sips?:|tel:)(\+[1-9]\d{7,14})(?=[@;>]|$)/i.exec(trimmed);
  return uri?.[1] ?? null;
}

export function verifyIncomingCall(
  raw: Buffer,
  headers: { id: string; timestamp: string; signature: string },
  secretsByNumber: Record<string, string[]>,
  now = Date.now(),
): IncomingCall {
  if (raw.length > 65536 || !/^[A-Za-z0-9_.:\-]{1,200}$/.test(headers.id) || !/^\d{1,12}$/.test(headers.timestamp) || headers.signature.length > 2048) {
    throw new Error("Invalid webhook");
  }
  const timestamp = Number(headers.timestamp);
  if (!Number.isSafeInteger(timestamp) || Math.abs(now / 1000 - timestamp) > 300) throw new Error("Expired webhook");
  const payload = incomingSchema.parse(JSON.parse(raw.toString("utf8")));
  const to = payload.data.sip_headers.filter((item) => item.name.toLowerCase() === "to");
  const from = payload.data.sip_headers.filter((item) => item.name.toLowerCase() === "from");
  if (to.length !== 1 || from.length > 1) throw new Error("Ambiguous telephone destination");
  const calledNumber = sipPhoneNumber(to[0].value);
  const secrets = calledNumber ? secretsByNumber[calledNumber] : undefined;
  if (!calledNumber || !secrets?.length) throw new Error("Unregistered telephone destination");
  const signed = Buffer.concat([Buffer.from(`${headers.id}.${headers.timestamp}.`), raw]);
  const signatures = headers.signature.split(/\s+/).filter((value) => value.startsWith("v1,")).map((value) => Buffer.from(value.slice(3), "base64"));
  let valid = false;
  for (const secret of secrets) {
    const expected = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(signed).digest();
    for (const signature of signatures) {
      if (signature.length === expected.length && timingSafeEqual(signature, expected)) valid = true;
    }
  }
  if (!valid) throw new Error("Invalid webhook signature");
  return { providerCallId: payload.data.call_id, calledNumber, callerNumber: from[0] ? sipPhoneNumber(from[0].value) : null, webhookEventId: headers.id };
}
