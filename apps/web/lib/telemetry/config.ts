import { billingEnforced } from "@/lib/billing/plans";
import { envFlagEnabled } from "@/lib/env-bool";

/**
 * Anonymous usage statistics for self-hosted installations. Off by default;
 * an administrator opts in from Settings. See docs/telemetry.md.
 */
export const DEFAULT_TELEMETRY_ENDPOINT =
  "https://app.openvpm.com/api/telemetry/v1/ping";

export type TelemetryUnavailableReason =
  /** OpenVPM Cloud counts hosted clinics directly and never sends pings. */
  | "cloud"
  /** TELEMETRY_DISABLED is set: sharing is impossible on this installation. */
  | "disabled"
  /** The public demo is not a clinic installation. */
  | "demo"
  /** TELEMETRY_ENDPOINT is not an https URL (or http on localhost). */
  | "invalid_endpoint";

export type TelemetryAvailability =
  | { available: true; endpoint: string }
  | { available: false; reason: TelemetryUnavailableReason };

/** TELEMETRY_DISABLED=true (or 1/yes) hard-disables sharing. */
export function telemetryHardDisabled(): boolean {
  const raw = process.env.TELEMETRY_DISABLED?.trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The validated endpoint, or null when TELEMETRY_ENDPOINT is unusable. */
export function telemetryEndpoint(): string | null {
  const raw =
    process.env.TELEMETRY_ENDPOINT?.trim() || DEFAULT_TELEMETRY_ENDPOINT;
  try {
    const url = new URL(raw);
    if (url.username || url.password) return null;
    if (url.protocol === "https:") return url.toString();
    if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) {
      return url.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function telemetryAvailability(): TelemetryAvailability {
  if (billingEnforced()) return { available: false, reason: "cloud" };
  if (telemetryHardDisabled()) return { available: false, reason: "disabled" };
  if (envFlagEnabled("NEXT_PUBLIC_DEMO_MODE")) {
    return { available: false, reason: "demo" };
  }
  const endpoint = telemetryEndpoint();
  if (!endpoint) return { available: false, reason: "invalid_endpoint" };
  return { available: true, endpoint };
}

/**
 * Only OpenVPM Cloud collects pings by default. A self-hosted installation
 * can receive them for testing with TELEMETRY_INGEST_ENABLED=true.
 */
export function telemetryIngestEnabled(): boolean {
  return billingEnforced() || envFlagEnabled("TELEMETRY_INGEST_ENABLED");
}
