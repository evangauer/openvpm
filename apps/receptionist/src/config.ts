import { z } from "zod";
import { phoneNumberSchema } from "@openpims/receptionist";

const signingSecret = z.string().regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/).refine(
  (value) => Buffer.from(value.slice(6), "base64").length >= 24,
  "Webhook signing secret is too short",
);
const secretMapSchema = z.record(phoneNumberSchema, z.union([signingSecret, z.array(signingSecret).min(1).max(3)]));

export type RuntimeEnvironment = {
  port: number;
  openVpmUrl: string;
  internalToken: string;
  apiKey: string;
  webhookSecrets: Record<string, string[]>;
  stateDir: string;
};

export function readEnvironment(env: NodeJS.ProcessEnv): RuntimeEnvironment {
  const openVpm = new URL(env.OPENVPM_URL ?? "");
  if (openVpm.username || openVpm.password || openVpm.search || openVpm.hash || openVpm.pathname !== "/") {
    throw new Error("OPENVPM_URL must be an origin without credentials, path, query, or fragment");
  }
  if (openVpm.protocol !== "https:" && !(openVpm.protocol === "http:" && env.RECEPTIONIST_ALLOW_HTTP === "true")) {
    throw new Error("OPENVPM_URL requires HTTPS; internal HTTP requires RECEPTIONIST_ALLOW_HTTP=true");
  }
  const port = z.coerce.number().int().min(1).max(65535).parse(env.PORT ?? 3011);
  const internalToken = z.string().min(32).max(512).parse(env.RECEPTIONIST_INTERNAL_TOKEN);
  const apiKey = z.string().min(16).max(512).parse(env.RECEPTIONIST_XAI_API_KEY);
  const stateDir = z.string().min(1).parse(env.RECEPTIONIST_STATE_DIR);
  let raw: unknown;
  if (env.RECEPTIONIST_XAI_WEBHOOK_SECRETS) {
    raw = JSON.parse(env.RECEPTIONIST_XAI_WEBHOOK_SECRETS);
  } else {
    const number = phoneNumberSchema.parse(env.RECEPTIONIST_XAI_PHONE_NUMBER);
    raw = { [number]: env.RECEPTIONIST_XAI_WEBHOOK_SECRET };
  }
  const parsed = secretMapSchema.parse(raw);
  if (Object.keys(parsed).length === 0 || Object.keys(parsed).length > 1000) throw new Error("Configure 1 to 1000 telephone signing bindings");
  const webhookSecrets = Object.fromEntries(Object.entries(parsed).map(([number, secrets]) => [number, Array.isArray(secrets) ? secrets : [secrets]]));
  return { port, openVpmUrl: openVpm.origin, internalToken, apiKey, webhookSecrets, stateDir };
}
