import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rows: [] as unknown[][],
  rateLimit: vi.fn(async (_options: { key: string; limit: number; windowMs: number }) => ({
    success: true,
    remaining: 5,
    resetAt: new Date(),
  })),
  sendFormAlertEmail: vi.fn(async (_data: Record<string, unknown>) => ({ success: true, id: "email_1" })),
}));

vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: mocks.rateLimit }));
vi.mock("@/lib/email", () => ({ sendFormAlertEmail: mocks.sendFormAlertEmail }));
vi.mock("@/lib/app-url", () => ({ appBaseUrl: () => "https://app.example.test" }));
vi.mock("@/lib/tenant-db", () => ({
  withSystem: async (_db: unknown, fn: (tx: unknown) => unknown) => {
    const select = () => {
      const result = mocks.rows.shift() ?? [];
      const builder: Record<string, unknown> = {};
      builder.from = () => builder;
      builder.innerJoin = () => builder;
      builder.where = () => builder;
      builder.limit = () => builder;
      builder.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve(result).then(resolve);
      return builder;
    };
    return fn({ select });
  },
}));

const { FORM_ALERT_LIMIT, formAlertContent, formAlertRecipient, formAlertsEnabled, sendFormAlert } = await import(
  "../alerts"
);

afterEach(() => {
  vi.clearAllMocks();
  mocks.rows.length = 0;
});

const PRACTICE_ID = "11111111-1111-4111-8111-111111111111";
const SUBMISSION_ID = "22222222-2222-4222-8222-222222222222";
const SUBMITTED_AT = new Date("2026-12-05T14:14:00Z");

/** A stored submission as the database holds it, answers and contact included. */
const storedSubmission = {
  id: SUBMISSION_ID,
  formName: "New client and pet",
  source: "link",
  submittedAt: SUBMITTED_AT,
  contact: { firstName: "Dana", lastName: "Rivera", email: "dana@example.invalid", phone: "(518) 555-0142" },
  sections: [
    { id: "pets", items: [{ pet_name: "Biscuit", reason: "Limping on the left hind leg" }] },
  ],
};

const PRIVATE_DETAILS = ["Dana", "Rivera", "dana@example.invalid", "555-0142", "Biscuit", "Limping"];

function row(overrides: { source?: string; email?: string | null; settings?: unknown; recoveryHold?: boolean } = {}) {
  return {
    submission: { ...storedSubmission, source: overrides.source ?? "link" },
    practice: {
      name: "Synthetic Animal Clinic",
      email: overrides.email === undefined ? "frontdesk@clinic.example" : overrides.email,
      timezone: "America/New_York",
      settings: overrides.settings ?? {},
      recoveryHold: overrides.recoveryHold ?? false,
    },
  };
}

describe("formAlertRecipient", () => {
  const base = { source: "link", settings: {}, email: "frontdesk@clinic.example", recoveryHold: false };

  it("emails the practice address for a form sent online", () => {
    expect(formAlertRecipient(base)).toEqual({ send: true, to: "frontdesk@clinic.example" });
    expect(formAlertRecipient({ ...base, email: "  frontdesk@clinic.example " })).toEqual({
      send: true,
      to: "frontdesk@clinic.example",
    });
  });

  it("doesn't email for booking requests or paper forms", () => {
    expect(formAlertRecipient({ ...base, source: "booking" })).toEqual({ send: false, reason: "not_online" });
    expect(formAlertRecipient({ ...base, source: "paper" })).toEqual({ send: false, reason: "not_online" });
  });

  it("respects the setting, on unless turned off", () => {
    expect(formAlertsEnabled(null)).toBe(true);
    expect(formAlertsEnabled({ brandColor: "#0d9488" })).toBe(true);
    expect(formAlertsEnabled({ formAlertEmails: true })).toBe(true);
    expect(formAlertsEnabled({ formAlertEmails: false })).toBe(false);
    expect(formAlertRecipient({ ...base, settings: { formAlertEmails: false } })).toEqual({
      send: false,
      reason: "turned_off",
    });
  });

  it("skips a clinic without a usable address", () => {
    for (const email of [null, "", "   ", "not-an-email"])
      expect(formAlertRecipient({ ...base, email })).toEqual({ send: false, reason: "no_address" });
  });

  it("skips a clinic in recovery", () => {
    expect(formAlertRecipient({ ...base, recoveryHold: true })).toEqual({ send: false, reason: "recovery_hold" });
  });
});

describe("formAlertContent", () => {
  it("names the form, when it arrived and links to it, without answers or owner details", () => {
    const content = formAlertContent({
      submission: storedSubmission,
      timeZone: "America/New_York",
      baseUrl: "https://app.example.test",
    });
    expect(content.subject).toBe("New form: New client and pet");
    expect(content.paragraphs[0]).toBe("An owner sent “New client and pet” online on Saturday, December 5 at 9:14 AM EST.");
    expect(content.url).toBe(`https://app.example.test/forms/submissions/${SUBMISSION_ID}`);
    const everything = JSON.stringify(content);
    for (const detail of PRIVATE_DETAILS) expect(everything).not.toContain(detail);
  });

  it("leaves out a form name that would work as a link", () => {
    const content = formAlertContent({
      submission: {
        ...storedSubmission,
        formName: "Your account is locked. Sign in at evil.example.",
      },
      timeZone: "America/New_York",
      baseUrl: "https://app.example.test",
    });
    expect(content.subject).toBe("New form");
    expect(content.paragraphs[0]).toBe("An owner sent a form online on Saturday, December 5 at 9:14 AM EST.");
    expect(JSON.stringify(content)).not.toContain("evil.example");
  });

  it("says so in the last email before the hourly limit pauses them", () => {
    const content = formAlertContent({
      submission: storedSubmission,
      timeZone: "America/New_York",
      baseUrl: "https://app.example.test",
      lastBeforePause: true,
    });
    expect(content.paragraphs.at(-1)).toMatch(/hold these emails until it quiets down/);
  });

  it("falls back to UTC for a timezone it can't read", () => {
    const content = formAlertContent({ submission: storedSubmission, timeZone: "Not/AZone", baseUrl: "" });
    expect(content.paragraphs[0]).toContain("2:14 PM UTC");
  });
});

describe("sendFormAlert", () => {
  const send = () => sendFormAlert({} as never, { practiceId: PRACTICE_ID, submissionId: SUBMISSION_ID });

  it("emails the clinic once, keyed to the submission, with no answers or owner details", async () => {
    mocks.rows.push([row()]);
    expect(await send()).toBe("sent");
    expect(mocks.rateLimit).toHaveBeenCalledWith({ key: `forms-alert:practice:${PRACTICE_ID}`, ...FORM_ALERT_LIMIT });
    expect(mocks.sendFormAlertEmail).toHaveBeenCalledTimes(1);
    const email = mocks.sendFormAlertEmail.mock.calls[0]![0];
    expect(email).toMatchObject({
      to: "frontdesk@clinic.example",
      practiceName: "Synthetic Animal Clinic",
      idempotencyKey: `form-alert:${SUBMISSION_ID}`,
      content: { subject: "New form: New client and pet" },
    });
    const everything = JSON.stringify(email);
    for (const detail of PRIVATE_DETAILS) expect(everything).not.toContain(detail);
  });

  it("doesn't email or count against the limit when it shouldn't send", async () => {
    mocks.rows.push([row({ source: "booking" })], [row({ source: "paper" })]);
    mocks.rows.push([row({ settings: { formAlertEmails: false } })], [row({ email: null })], []);
    expect(await send()).toBe("not_online");
    expect(await send()).toBe("not_online");
    expect(await send()).toBe("turned_off");
    expect(await send()).toBe("no_address");
    expect(await send()).toBe("not_found");
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.sendFormAlertEmail).not.toHaveBeenCalled();
  });

  it("stops emailing past the hourly limit and warns in the last one", async () => {
    mocks.rows.push([row()], [row()]);
    mocks.rateLimit
      .mockResolvedValueOnce({ success: true, remaining: 0, resetAt: new Date() })
      .mockResolvedValueOnce({ success: false, remaining: 0, resetAt: new Date() });
    expect(await send()).toBe("sent");
    expect(await send()).toBe("throttled");
    expect(mocks.sendFormAlertEmail).toHaveBeenCalledTimes(1);
    const { content } = mocks.sendFormAlertEmail.mock.calls[0]![0] as { content: { paragraphs: string[] } };
    expect(content.paragraphs.at(-1)).toMatch(/hold these emails/);
  });

  it("reports a failed email without throwing", async () => {
    mocks.rows.push([row()]);
    mocks.sendFormAlertEmail.mockResolvedValueOnce({ success: false, error: "provider down" } as never);
    expect(await send()).toBe("failed");
  });
});
