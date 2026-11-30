import { describe, expect, it } from "vitest";
import {
  bucketCount,
  buildTelemetryPayload,
  COUNT_BUCKETS,
  TELEMETRY_COUNTS,
  TELEMETRY_MODULES,
  telemetryPingSchema,
  type TelemetryInputs,
} from "../payload";

const INSTANCE_ID = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";

function inputs(overrides: Partial<TelemetryInputs> = {}): TelemetryInputs {
  return {
    instanceId: INSTANCE_ID,
    appVersion: "0.1.0",
    appCommit: "E60020D7ABCDEF1234567890ABCDEF1234567890",
    nodeVersion: "24.22.1",
    country: "gb",
    counts: {
      practices: 1,
      locations: 2,
      staffUsers: 7,
      activeUsers30d: 5,
      patients: 1450,
      appointments30d: 0,
    },
    modules: Object.fromEntries(
      TELEMETRY_MODULES.map(({ key }) => [key, key === "scheduling"]),
    ) as TelemetryInputs["modules"],
    ...overrides,
  };
}

describe("bucketCount", () => {
  it.each([
    [0, "0"],
    [-3, "0"],
    [Number.NaN, "0"],
    [1, "1-5"],
    [5, "1-5"],
    [6, "6-20"],
    [20, "6-20"],
    [21, "21-100"],
    [100, "21-100"],
    [101, "101-1000"],
    [1000, "101-1000"],
    [1001, "1001+"],
    [250_000, "1001+"],
  ])("puts %s in %s", (value, bucket) => {
    expect(bucketCount(value)).toBe(bucket);
  });
});

describe("buildTelemetryPayload", () => {
  it("sends only buckets, versions, a chosen country, and booleans", () => {
    const payload = buildTelemetryPayload(inputs());
    expect(payload).toEqual({
      schemaVersion: 1,
      instanceId: INSTANCE_ID,
      app: { version: "0.1.0", commit: "e60020d7abcd" },
      runtime: { node: "24.22.1" },
      country: "GB",
      counts: {
        practices: "1-5",
        locations: "1-5",
        staffUsers: "6-20",
        activeUsers30d: "1-5",
        patients: "1001+",
        appointments30d: "0",
      },
      modules: expect.objectContaining({ scheduling: true, scribe: false }),
    });
    expect(Object.keys(payload).sort()).toEqual([
      "app",
      "country",
      "counts",
      "instanceId",
      "modules",
      "runtime",
      "schemaVersion",
    ]);
    for (const value of Object.values(payload.counts)) {
      expect(COUNT_BUCKETS).toContain(value);
    }
    expect(Object.keys(payload.counts)).toEqual(
      TELEMETRY_COUNTS.map(({ key }) => key),
    );
  });

  it("drops values that are not versions, commits, or countries", () => {
    const payload = buildTelemetryPayload(
      inputs({
        appVersion: "1.0 (built by Dr. Smith's clinic)",
        appCommit: "not-a-sha",
        nodeVersion: "v24.22.1-custom",
        country: "United Kingdom",
      }),
    );
    expect(payload.app).toEqual({ version: "unknown", commit: null });
    expect(payload.runtime.node).toBe("unknown");
    expect(payload.country).toBeNull();
  });

  it("produces a ping the ingestion schema accepts unchanged", () => {
    const payload = buildTelemetryPayload(inputs({ country: null }));
    const parsed = telemetryPingSchema.parse(JSON.parse(JSON.stringify(payload)));
    expect(parsed).toEqual(payload);
  });
});

describe("telemetryPingSchema", () => {
  const valid = () =>
    JSON.parse(JSON.stringify(buildTelemetryPayload(inputs()))) as Record<
      string,
      unknown
    >;

  it("rejects extra top-level fields such as a hostname or email", () => {
    expect(
      telemetryPingSchema.safeParse({ ...valid(), hostname: "clinic-server" })
        .success,
    ).toBe(false);
    expect(
      telemetryPingSchema.safeParse({
        ...valid(),
        app: { version: "0.1.0", commit: null, owner: "vet@example.test" },
      }).success,
    ).toBe(false);
  });

  it("rejects raw counts and free-text countries", () => {
    expect(
      telemetryPingSchema.safeParse({
        ...valid(),
        counts: { ...(valid().counts as object), patients: 1450 },
      }).success,
    ).toBe(false);
    expect(
      telemetryPingSchema.safeParse({ ...valid(), country: "Ireland" }).success,
    ).toBe(false);
    expect(
      telemetryPingSchema.safeParse({ ...valid(), instanceId: "clinic-1" })
        .success,
    ).toBe(false);
  });

  it("keeps known modules and drops unknown ones", () => {
    const parsed = telemetryPingSchema.parse({
      ...valid(),
      modules: { scheduling: true, futureModule: true },
    });
    expect(parsed.modules.scheduling).toBe(true);
    expect(parsed.modules.invoicing).toBe(false);
    expect(parsed.modules).not.toHaveProperty("futureModule");
  });
});
