import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runAfterResponse: vi.fn(),
}));

vi.mock("@/lib/after-response", () => ({
  runAfterResponse: mocks.runAfterResponse,
}));

const {
  TELEMETRY_CHECK_INTERVAL_MS,
  resetTelemetryScheduleForTests,
  scheduleTelemetryCheck,
} = await import("../send");

const database = {} as never;

beforeEach(() => {
  resetTelemetryScheduleForTests();
  vi.stubEnv("HOSTED_BILLING_ENABLED", "");
  vi.stubEnv("TELEMETRY_DISABLED", "");
  vi.stubEnv("TELEMETRY_ENDPOINT", "");
  vi.stubEnv("NEXT_PUBLIC_DEMO_MODE", "");
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("scheduleTelemetryCheck", () => {
  it("checks after the response at most once an hour per process", () => {
    const start = Date.parse("2026-11-29T10:00:00Z");
    scheduleTelemetryCheck(database, start);
    scheduleTelemetryCheck(database, start + 60_000);
    expect(mocks.runAfterResponse).toHaveBeenCalledTimes(1);
    expect(mocks.runAfterResponse).toHaveBeenCalledWith(
      "telemetry",
      expect.any(Function),
    );

    scheduleTelemetryCheck(database, start + TELEMETRY_CHECK_INTERVAL_MS);
    expect(mocks.runAfterResponse).toHaveBeenCalledTimes(2);
  });

  it("does nothing on OpenVPM Cloud", () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    scheduleTelemetryCheck(database, Date.now());
    expect(mocks.runAfterResponse).not.toHaveBeenCalled();
  });

  it("does nothing when TELEMETRY_DISABLED is set", () => {
    vi.stubEnv("TELEMETRY_DISABLED", "true");
    scheduleTelemetryCheck(database, Date.now());
    expect(mocks.runAfterResponse).not.toHaveBeenCalled();
  });
});
