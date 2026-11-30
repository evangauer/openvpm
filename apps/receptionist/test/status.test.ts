import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { InternalRequest, RuntimeConfig } from "@openpims/receptionist";
import { DiskOutbox } from "../src/outbox.js";
import { ServiceStatusReporter } from "../src/status.js";
import { sessionConfiguration } from "../src/prompt.js";

describe("service readiness", () => {
  it("reports only a verified storage pulse, expires it, and refuses overlapping checks", async () => {
    let now = 1000;
    let release!: () => void;
    const request = vi.fn(async (_payload: InternalRequest) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { status: "status_recorded" as const };
    });
    const storage = {
      workerId: "test-worker",
      checkStorage: vi.fn(async () => undefined),
    };
    const status = new ServiceStatusReporter(
      { request },
      storage,
      ["+12025550123"],
      vi.fn(),
      () => now,
    );
    expect(status.ready).toBe(false);
    const first = status.pulse();
    expect(status.pulse()).toBe(first);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(request.mock.calls[0]![0]).toEqual({
      action: "service_status",
      workerId: "test-worker",
      phoneNumbers: ["+12025550123"],
      storageReady: true,
      version: "0.1.0",
    });
    release();
    await first;
    expect(status.ready).toBe(true);
    now += 90000;
    expect(status.ready).toBe(false);
    await status.stop();
    await status.pulse();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("reports failed storage honestly and hides transport details", async () => {
    const request = vi.fn(async (_payload: InternalRequest) => ({
      status: "status_recorded" as const,
    }));
    const report = vi.fn();
    const storage = {
      workerId: "test-worker",
      checkStorage: vi.fn(async (): Promise<void> => {
        throw new Error("sensitive filesystem value");
      }),
    };
    const status = new ServiceStatusReporter(
      { request },
      storage,
      ["+12025550123"],
      report,
    );
    await status.pulse();
    expect(status.ready).toBe(false);
    expect(request.mock.calls[0]![0]).toMatchObject({ storageReady: false });
    expect(report).toHaveBeenCalledWith("persistent_storage_unavailable");
    storage.checkStorage.mockResolvedValue(undefined);
    request.mockRejectedValueOnce(new Error("sensitive authentication value"));
    await status.pulse();
    expect(status.ready).toBe(false);
    expect(report).toHaveBeenLastCalledWith("service_status_delivery_failed");
  });
  it("probes durable storage without retaining synthetic files and detects a missing volume", async () => {
    const directory = await mkdtemp(join(tmpdir(), "receptionist-status-"));
    try {
      const outbox = new DiskOutbox(directory);
      await outbox.initialize();
      await outbox.checkStorage();
      expect(await readdir(directory)).toEqual([".worker-id"]);
      await rm(directory, { recursive: true });
      await expect(outbox.checkStorage()).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it("supplies approved FAQs and emergency contacts as facts while retaining clinical boundaries", () => {
  const config: RuntimeConfig = {
    practiceName: "Example practice",
    locationName: "Main",
    timezone: "UTC",
    hours: "Weekdays 9–5",
    greeting: "Welcome",
    instructions: "Parking behind the practice",
    faqs: [
      { question: "New clients?", answer: "Call to request an appointment." },
    ],
    emergencyInstructions: "Call the designated emergency service after hours.",
    transferNumber: null,
    maxCallSeconds: 60,
    voice: "Eve",
  };
  const result = sessionConfiguration(config) as {
    session: { instructions: string };
  };
  const facts = JSON.parse(result.session.instructions.split("\n\n").at(-1)!);
  expect(facts.faqs).toEqual(config.faqs);
  expect(facts.emergencyInstructions).toBe(config.emergencyInstructions);
  expect(result.session.instructions).toContain("Do not diagnose");
  expect(result.session.instructions).toContain("Do not delay emergency care");
});
