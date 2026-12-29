import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STARTER_FORMS } from "@/lib/forms";

const mocks = vi.hoisted(() => ({
  rateLimit: vi.fn(async (_input: { key: string }) => ({ success: true })),
  lockPractice: vi.fn(async () => true),
  readFormUpload: vi.fn(async () => Buffer.from("scan")),
  readPaperForm: vi.fn(async () => ({})),
  recordUsageEvent: vi.fn(async () => null),
}));

vi.mock("@/lib/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rate-limit")>()),
  rateLimit: mocks.rateLimit,
}));
vi.mock("@/lib/recovery-hold", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/recovery-hold")>()),
  lockPracticeForExternalSideEffects: mocks.lockPractice,
}));
vi.mock("@/lib/agent/runner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent/runner")>()),
  isAgentConfigured: () => true,
}));
vi.mock("@/lib/billing/ai-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/billing/ai-access")>()),
  readHostedAiAccess: async () => ({ allowed: true, reason: "allowed" }),
}));
vi.mock("@/lib/billing/usage-limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/billing/usage-limits")>()),
  readUsageAvailability: async () => ({ allowed: true }),
}));
vi.mock("@/lib/billing/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/billing/usage")>()),
  recordUsageEvent: mocks.recordUsageEvent,
}));
vi.mock("@/lib/forms/uploads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/forms/uploads")>()),
  readFormUpload: mocks.readFormUpload,
}));
vi.mock("@/lib/forms/paper", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/forms/paper")>()),
  readPaperForm: mocks.readPaperForm,
}));
vi.mock("@/lib/audit", () => ({ recordAuditLog: vi.fn(async () => undefined) }));

const { formsRouter } = await import("../routers/forms");

const PRACTICE_ID = "00000000-0000-4000-8000-0000000000aa";
const USER_ID = "00000000-0000-4000-8000-000000000001";
const SCAN_ID = "00000000-0000-4000-8000-000000000002";
const FORM_ID = "00000000-0000-4000-8000-000000000003";

/** Answers the two lookups of a reading: the scan, then its form. */
function caller() {
  const rows: unknown[][] = [
    [{ id: SCAN_ID, formId: FORM_ID, fileName: "page.png", mimeType: "image/png", storageKey: "scan" }],
    [{ id: FORM_ID, definition: STARTER_FORMS[0]!.form, revision: 1, linkId: "link" }],
  ];
  const db: Record<string, unknown> = {
    execute: vi.fn(async () => undefined),
    select: vi.fn(() => {
      const result = rows.shift() ?? [];
      const builder = {
        from: vi.fn(() => builder),
        where: vi.fn(() => builder),
        limit: vi.fn(async () => result),
      };
      return builder;
    }),
  };
  db.transaction = async (run: (tx: unknown) => unknown) => run(db);
  return formsRouter.createCaller({
    db,
    session: {
      user: {
        id: USER_ID,
        email: "desk@example.com",
        name: "Front desk",
        role: "front_desk",
        practiceId: PRACTICE_ID,
      },
    },
  } as never);
}

beforeEach(() => {
  mocks.rateLimit.mockImplementation(async () => ({ success: true }));
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("reading a paper form with AI", () => {
  it("reads the page and counts it once", async () => {
    await expect(caller().readPaper({ uploadId: SCAN_ID })).resolves.toMatchObject({ read: true });
    expect(mocks.readPaperForm).toHaveBeenCalledOnce();
    expect(mocks.recordUsageEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sourceKey: `form-paper:${SCAN_ID}` }),
      expect.anything(),
    );
  });

  it.each([
    ["one person reads too many pages at once", `form-paper-read:${PRACTICE_ID}:actor:${USER_ID}`, /Wait a minute/],
    ["the same page is read again and again", `form-paper-read:${PRACTICE_ID}:scan:${SCAN_ID}`, /already read/],
  ])("stops when %s", async (_reason, limitedKey, message) => {
    mocks.rateLimit.mockImplementation(async ({ key }) => ({ success: key !== limitedKey }));

    await expect(caller().readPaper({ uploadId: SCAN_ID })).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: expect.stringMatching(message),
    });
    expect(mocks.readPaperForm).not.toHaveBeenCalled();
  });

  it("sends nothing to the AI provider while the clinic is being recovered", async () => {
    mocks.lockPractice.mockResolvedValueOnce(false);
    await expect(caller().readPaper({ uploadId: SCAN_ID })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(mocks.readPaperForm).not.toHaveBeenCalled();
  });

  it("still lets staff type the answers in", async () => {
    mocks.rateLimit.mockImplementation(async () => ({ success: false }));
    await expect(caller().readPaper({ uploadId: SCAN_ID, read: false })).resolves.toMatchObject({
      read: false,
      answers: {},
    });
  });
});
