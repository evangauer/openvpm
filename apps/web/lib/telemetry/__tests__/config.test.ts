import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  telemetryAvailability,
  telemetryEndpoint,
  telemetryIngestEnabled,
} from "../config";

afterEach(() => {
  vi.unstubAllEnvs();
});

function selfHosted() {
  vi.stubEnv("HOSTED_BILLING_ENABLED", "");
  vi.stubEnv("TELEMETRY_DISABLED", "");
  vi.stubEnv("TELEMETRY_ENDPOINT", "");
  vi.stubEnv("NEXT_PUBLIC_DEMO_MODE", "");
  vi.stubEnv("TELEMETRY_INGEST_ENABLED", "");
}

describe("telemetryAvailability", () => {
  it("is available on a self-hosted installation with the default endpoint", () => {
    selfHosted();
    expect(telemetryAvailability()).toEqual({
      available: true,
      endpoint: DEFAULT_TELEMETRY_ENDPOINT,
    });
  });

  it("never sends from OpenVPM Cloud", () => {
    selfHosted();
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    expect(telemetryAvailability()).toEqual({
      available: false,
      reason: "cloud",
    });
  });

  it.each(["true", "TRUE", "1", "yes"])(
    "is hard-disabled by TELEMETRY_DISABLED=%s",
    (value) => {
      selfHosted();
      vi.stubEnv("TELEMETRY_DISABLED", value);
      expect(telemetryAvailability()).toEqual({
        available: false,
        reason: "disabled",
      });
    },
  );

  it("is off for the public demo", () => {
    selfHosted();
    vi.stubEnv("NEXT_PUBLIC_DEMO_MODE", "true");
    expect(telemetryAvailability()).toMatchObject({ reason: "demo" });
  });

  it("refuses plain http (except loopback) and embedded credentials", () => {
    selfHosted();
    vi.stubEnv("TELEMETRY_ENDPOINT", "http://stats.example.test/ping");
    expect(telemetryAvailability()).toMatchObject({
      reason: "invalid_endpoint",
    });
    vi.stubEnv("TELEMETRY_ENDPOINT", "https://user:pass@stats.example.test/");
    expect(telemetryEndpoint()).toBeNull();
    vi.stubEnv("TELEMETRY_ENDPOINT", "http://localhost:3000/api/telemetry/v1/ping");
    expect(telemetryEndpoint()).toBe(
      "http://localhost:3000/api/telemetry/v1/ping",
    );
    vi.stubEnv("TELEMETRY_ENDPOINT", "https://stats.example.test/ping");
    expect(telemetryEndpoint()).toBe("https://stats.example.test/ping");
  });
});

describe("telemetryIngestEnabled", () => {
  it("accepts pings only on Cloud or when explicitly enabled", () => {
    selfHosted();
    expect(telemetryIngestEnabled()).toBe(false);
    vi.stubEnv("TELEMETRY_INGEST_ENABLED", "true");
    expect(telemetryIngestEnabled()).toBe(true);
    vi.stubEnv("TELEMETRY_INGEST_ENABLED", "");
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    expect(telemetryIngestEnabled()).toBe(true);
  });
});
