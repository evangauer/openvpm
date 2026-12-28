import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@openpims/db/client";
import type { ObjectReadResult } from "@/lib/s3";

const mocks = vi.hoisted(() => ({
  forms: [] as Array<Record<string, unknown>>,
  execute: vi.fn(async (): Promise<unknown> => [{ recorded: true }]),
  readPrimaryObject: vi.fn(),
}));

vi.mock("@/lib/file-replication", () => ({
  checksumSha256Hex: (body: Uint8Array) =>
    createHash("sha256").update(body).digest("hex"),
}));
vi.mock("@/lib/s3", () => ({ readPrimaryObject: mocks.readPrimaryObject }));
vi.mock("@/lib/tenant-db", () => ({
  withSystem: async (_db: unknown, fn: (tx: unknown) => unknown) => {
    const query = {
      from: () => query,
      innerJoin: () => query,
      where: () => query,
      orderBy: () => query,
      limit: async (count: number) => mocks.forms.slice(0, count),
    };
    return fn({ select: () => query, execute: mocks.execute });
  },
}));

const { recordLegacySignedConsents, storedPdfProblem } = await import(
  "../legacy-signed-consents"
);

const signedAt = new Date("2026-07-20T15:04:05.678Z");
const pdf = Buffer.from(
  "%PDF-1.3\n(Signed Mon, 20 Jul 2026 15:04:05 GMT) Tj\n%%EOF",
);
const form = { signedAt, fileSizeBytes: pdf.byteLength };
const stored = {
  status: "available" as const,
  body: new Uint8Array(pdf),
  lastModified: new Date("2026-07-20T15:04:07.000Z"),
  etag: '"etag"',
};
const legacyForm = (practiceId: string) => ({
  ...form,
  id: `${practiceId}-form`,
  practiceId,
  fileId: `${practiceId}-file`,
  fileKey: `${practiceId}/consents/signed.pdf`,
});
const run = () => recordLegacySignedConsents({} as Database);

describe("storedPdfProblem", () => {
  it("accepts the PDF that was saved at the signing", () => {
    expect(storedPdfProblem(form, stored)).toBeNull();
  });

  it.each([
    [
      "the form has no signing time",
      { ...form, signedAt: null },
      stored,
    ],
    [
      "the stored file is not a PDF",
      form,
      { ...stored, body: new Uint8Array(pdf).fill(0, 0, 4) },
    ],
    [
      "the stored PDF is not the size saved at signing",
      { ...form, fileSizeBytes: pdf.byteLength + 1 },
      stored,
    ],
    [
      "the stored PDF is not the size saved at signing",
      { ...form, fileSizeBytes: null },
      stored,
    ],
    [
      "storage gave no date for the PDF",
      form,
      { ...stored, lastModified: undefined },
    ],
    [
      "storage saved the PDF at another time than the signing",
      form,
      { ...stored, lastModified: new Date("2026-07-20T15:15:00.000Z") },
    ],
    [
      "storage saved the PDF at another time than the signing",
      form,
      { ...stored, lastModified: new Date("2026-07-20T14:50:00.000Z") },
    ],
    [
      "the stored PDF does not show this form's signing time",
      { ...form, signedAt: new Date("2026-07-20T15:04:06.000Z") },
      stored,
    ],
  ])("stops when %s", (reason, record, object) => {
    expect(storedPdfProblem(record, object)).toBe(reason);
  });
});

describe("recordLegacySignedConsents", () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => undefined);

  beforeEach(() => {
    mocks.forms = [legacyForm("clinic-a"), legacyForm("clinic-b")];
    mocks.readPrimaryObject.mockResolvedValue(stored);
  });

  afterEach(() => {
    vi.useRealTimers();
    mocks.execute.mockReset().mockResolvedValue([{ recorded: true }]);
    mocks.readPrimaryObject.mockReset();
    log.mockClear();
  });

  it("does nothing, quietly, when every signed form has its record", async () => {
    mocks.forms = [];

    await expect(run()).resolves.toEqual({ recorded: 0, stopped: [] });
    expect(mocks.readPrimaryObject).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    ["the PDF is not in storage", { status: "missing" }],
    ["storage could not return the PDF", { status: "failed" }],
    [
      "storage saved the PDF at another time than the signing",
      { ...stored, lastModified: new Date("2026-12-01T00:00:00.000Z") },
    ],
  ] satisfies Array<[string, ObjectReadResult]>)(
    "leaves a form alone when %s, and still does the next one",
    async (reason, object) => {
      mocks.readPrimaryObject.mockResolvedValueOnce(object);

      await expect(run()).resolves.toEqual({
        recorded: 1,
        stopped: [{ practiceId: "clinic-a", reason }],
      });
      expect(mocks.execute).toHaveBeenCalledTimes(1);
    },
  );

  it("reports a form the database refuses without repeating its values", async () => {
    mocks.execute
      .mockResolvedValueOnce([{ recorded: false }])
      .mockRejectedValueOnce(
        new Error("Failed query: select ... params: clinic-b/consents/x.pdf", {
          cause: new Error("Signed consent must reference its exact PDF"),
        }),
      );

    await expect(run()).resolves.toEqual({
      recorded: 0,
      stopped: [
        {
          practiceId: "clinic-a",
          reason: "the form and its file record do not match",
        },
        {
          practiceId: "clinic-b",
          reason: "Signed consent must reference its exact PDF",
        },
      ],
    });
    // The log line names reasons, never a clinic, a form or a file.
    expect(log.mock.calls).toHaveLength(1);
    expect(log.mock.calls[0]!.join(" ")).not.toMatch(/clinic-[ab]/);
  });

  it("stops starting new forms in time for the backup itself", async () => {
    vi.useFakeTimers();
    mocks.readPrimaryObject.mockImplementation(async () => {
      vi.advanceTimersByTime(31_000);
      return stored;
    });

    await expect(run()).resolves.toEqual({ recorded: 1, stopped: [] });
    expect(mocks.readPrimaryObject).toHaveBeenCalledTimes(1);
  });
});
