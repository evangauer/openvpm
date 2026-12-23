import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@openpims/db/client";
import { growthLeadEmails, growthLeads, practices, users } from "@openpims/db";
import {
  createEmailPreferenceLinks,
  emailPreferenceRecipientHash,
} from "@/lib/email-preferences";
import { leadEmailHash } from "@/lib/growth/leads";
import { disposableClinic } from "./helpers/disposable-clinic";

// Who gets this email, and that nobody gets it twice, is decided by queries the
// unit tests mock, so run them on real rows. Only the email itself is a stand-in.
const integration =
  process.env.TOOL_UPDATE_DB_INTEGRATION === "1"
    ? describe.sequential
    : describe.skip;

type SendResult = {
  success: boolean;
  id?: string;
  error?: string;
  recipientRefused?: true;
};

const mocks = vi.hoisted(() => ({
  db: null as Database | null,
  send: vi.fn<(data: { to: string }) => Promise<SendResult>>(),
  alertOps: vi.fn(async () => undefined),
}));
vi.mock("@openpims/db/client", () => ({
  get db() {
    return mocks.db;
  },
}));
vi.mock("@/lib/email", () => ({ sendToolUpdateEmail: mocks.send }));
vi.mock("@/lib/alerts", () => ({ alertOps: mocks.alertOps }));
vi.mock("@/lib/cron-heartbeat", () => ({ reportCronHeartbeat: vi.fn() }));

const LEAD_SECRET = "lead-capture-secret-at-least-32-bytes!";
const CRON_SECRET = "cron-secret-at-least-32-bytes-long-here";
const HOUR = 60 * 60 * 1000;
const hoursFromNow = (hours: number) => new Date(Date.now() + hours * HOUR);

integration("tool update (PostgreSQL)", () => {
  let clinic: Awaited<ReturnType<typeof disposableClinic>>;

  beforeAll(async () => {
    clinic = await disposableClinic();
    mocks.db = clinic.db;
  }, 180_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await clinic?.close();
  });

  beforeEach(async () => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.send.mockResolvedValue({ success: true, id: "synthetic-id" });
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("LEAD_CAPTURE_SECRET", LEAD_SECRET);
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    vi.stubEnv("EMAIL_PREFERENCE_IDENTITY_SECRET", "i".repeat(40));
    vi.stubEnv("EMAIL_PREFERENCE_SIGNING_SECRET", "s".repeat(40));
    vi.stubEnv("EMAIL_PREFERENCE_IDENTITY_SECRET_PREVIOUS", "");
    vi.stubEnv("EMAIL_PREFERENCE_BASE_URL", "https://app.openvpm.com");
    vi.stubEnv("TOOL_UPDATE_AT", hoursFromNow(-1).toISOString());
    vi.stubEnv("TOOL_UPDATE_PREVIEW_TO", "");
    await clinic.ownerDb.delete(growthLeadEmails);
    await clinic.ownerDb.delete(growthLeads);
    await clinic.ownerDb.delete(users).where(eq(users.name, "Synthetic owner"));
  });

  /** What the website sends when someone leaves their email. */
  async function ask(email: string, extra: Record<string, unknown> = {}) {
    const { POST } = await import("@/app/api/growth/leads/route");
    const response = await POST(
      new Request("https://app.openvpm.com/api/growth/leads", {
        method: "POST",
        headers: {
          authorization: `Bearer ${LEAD_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          source: "website",
          email,
          disclosureVersion: "tool-updates-v1",
          requestedAt: hoursFromNow(-24).toISOString(),
          ...extra,
        }),
      }),
    );
    expect(response.status).toBe(200);
    return response.json();
  }

  async function runJob() {
    const { GET } = await import("@/app/api/cron/tool-update/route");
    const response = await GET(
      new Request("https://app.openvpm.com/api/cron/tool-update", {
        headers: { authorization: `Bearer ${CRON_SECRET}` },
      }),
    );
    expect(response.status).toBe(200);
    return response.json();
  }

  async function leadFor(email: string) {
    const [lead] = await clinic.ownerDb
      .select()
      .from(growthLeads)
      .where(eq(growthLeads.email, email));
    return lead!;
  }

  async function openAccount(email: string) {
    const [practice] = await clinic.ownerDb
      .insert(practices)
      .values({ name: "Synthetic clinic" })
      .returning();
    await clinic.ownerDb.insert(users).values({
      practiceId: practice!.id,
      email,
      name: "Synthetic owner",
      role: "admin",
      passwordHash: "not-a-password",
    });
  }

  /** Press Unsubscribe in any OpenVPM email. */
  async function unsubscribe(email: string) {
    const { POST } = await import(
      "@/app/api/email-preferences/unsubscribe/route"
    );
    const links = createEmailPreferenceLinks({
      kind: "recipient",
      id: emailPreferenceRecipientHash(email)!,
    });
    const response = await POST(
      new Request(links!.oneClickUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      }),
    );
    expect(response.status).toBe(200);
  }

  const recipients = () =>
    mocks.send.mock.calls.map(([data]) => data.to).sort();

  it("keeps the first request and every earlier consent", async () => {
    const firstSeenAt = hoursFromNow(-24 * 30);
    await clinic.ownerDb.insert(growthLeads).values({
      email: "demo@synthetic.example",
      emailHash: leadEmailHash("demo@synthetic.example"),
      source: "demo",
      disclosureVersion: "demo-useful-v3",
      firstSeenAt,
      lastSeenAt: firstSeenAt,
    });
    const requestedAt = hoursFromNow(-48);
    await ask("Demo@Synthetic.example", {
      requestedAt: requestedAt.toISOString(),
      disclosureVersion: "site-updates-v1",
    });
    expect(
      await ask("demo@synthetic.example", {
        requestedAt: undefined,
        disclosureVersion: "blog-updates-v1",
      }),
    ).toEqual({ ok: true, created: false });
    expect(await leadFor("demo@synthetic.example")).toMatchObject({
      source: "demo",
      disclosureVersion: "demo-useful-v3",
      firstSeenAt,
      lastSeenAt: requestedAt,
      updatesRequestedAt: requestedAt,
      updatesDisclosure: "site-updates-v1",
    });

    expect(await ask("new@synthetic.example")).toEqual({
      ok: true,
      created: true,
    });
    expect(await leadFor("new@synthetic.example")).toMatchObject({
      source: "newsletter",
      disclosureVersion: "tool-updates-v1",
      updatesDisclosure: "tool-updates-v1",
    });
  });

  it("waits for its time, then emails everyone who asked before it, once", async () => {
    await ask("first@synthetic.example");
    await ask("second@synthetic.example");
    await clinic.ownerDb.insert(growthLeads).values({
      email: "never-asked@synthetic.example",
      emailHash: leadEmailHash("never-asked@synthetic.example"),
      source: "demo",
      disclosureVersion: "demo-useful-v3",
    });
    vi.stubEnv("TOOL_UPDATE_AT", hoursFromNow(1).toISOString());
    expect(await runJob()).toMatchObject({ due: 0, sent: 0 });
    vi.stubEnv("TOOL_UPDATE_AT", "");
    expect(await runJob()).toEqual({ disabled: true, sent: 0 });
    expect(mocks.send).not.toHaveBeenCalled();

    vi.stubEnv("TOOL_UPDATE_AT", hoursFromNow(-1).toISOString());
    await ask("too-late@synthetic.example", { requestedAt: undefined });
    const runs = await Promise.all([runJob(), runJob()]);
    expect(runs[0].sent + runs[1].sent).toBe(2);
    expect(await runJob()).toMatchObject({ due: 0, sent: 0 });
    expect(recipients()).toEqual([
      "first@synthetic.example",
      "second@synthetic.example",
    ]);
  });

  it("sends the preview address its copy early, even with an account", async () => {
    vi.stubEnv("TOOL_UPDATE_AT", hoursFromNow(24 * 20).toISOString());
    vi.stubEnv("TOOL_UPDATE_PREVIEW_TO", " Owner@Synthetic.example ");
    await openAccount("owner@synthetic.example");
    await ask("waiting@synthetic.example");
    expect(await runJob()).toMatchObject({ due: 1, sent: 1 });
    expect(await runJob()).toMatchObject({ due: 0, sent: 0 });
    expect(recipients()).toEqual(["owner@synthetic.example"]);

    vi.stubEnv("TOOL_UPDATE_AT", hoursFromNow(-1).toISOString());
    expect(await runJob()).toMatchObject({ due: 1, sent: 1 });
    expect(recipients()).toEqual([
      "owner@synthetic.example",
      "waiting@synthetic.example",
    ]);
  });

  it("leaves out people with an account, paused, deleted, or unsubscribed", async () => {
    for (const name of ["account", "paused", "deleted", "opted-out", "ok"]) {
      await ask(`${name}@synthetic.example`);
    }
    await openAccount("Account@synthetic.example");
    await clinic.ownerDb
      .update(growthLeads)
      .set({ pausedAt: new Date() })
      .where(eq(growthLeads.email, "paused@synthetic.example"));
    await clinic.ownerDb
      .update(growthLeads)
      .set({ deletedAt: new Date() })
      .where(eq(growthLeads.email, "deleted@synthetic.example"));
    await unsubscribe("opted-out@synthetic.example");
    expect(await runJob()).toMatchObject({ due: 2, sent: 1, suppressed: 1 });
    expect(recipients()).toEqual(["ok@synthetic.example"]);
  });

  it("tries a failed send again, but never an address the provider refused", async () => {
    await ask("flaky@synthetic.example");
    await ask("refused@synthetic.example");
    mocks.send.mockImplementation(async ({ to }) =>
      to.startsWith("refused")
        ? { success: false, error: "invalid", recipientRefused: true }
        : { success: false, error: "provider timeout" },
    );
    expect(await runJob()).toMatchObject({ sent: 0, failed: 1, suppressed: 1 });
    expect(mocks.alertOps).toHaveBeenCalledTimes(1);

    mocks.send.mockClear();
    mocks.send.mockResolvedValue({ success: true, id: "synthetic-id" });
    expect(await runJob()).toMatchObject({ due: 1, sent: 1 });
    expect(recipients()).toEqual(["flaky@synthetic.example"]);
  });

  it("spreads a long list over days and stops after two weeks", async () => {
    const { sendToolUpdates } = await import("@/lib/growth/tool-update");
    for (const name of ["one", "two", "three"]) {
      await ask(`${name}@synthetic.example`);
    }
    expect(await sendToolUpdates(new Date(), 2)).toMatchObject({ due: 3, sent: 2 });
    expect(await sendToolUpdates(new Date(), 2)).toMatchObject({ due: 1, sent: 0 });
    await clinic.ownerDb
      .update(growthLeadEmails)
      .set({ createdAt: hoursFromNow(-25) });
    expect(await sendToolUpdates(new Date(), 2)).toMatchObject({ due: 1, sent: 1 });

    await ask("four@synthetic.example");
    expect(await sendToolUpdates(hoursFromNow(24 * 14))).toMatchObject({ due: 0 });
    expect(await sendToolUpdates(hoursFromNow(24 * 14 - 2))).toMatchObject({
      due: 1,
      sent: 1,
    });
    expect(mocks.send).toHaveBeenCalledTimes(4);
  });

  it("refuses a caller without the job's secret", async () => {
    const { GET } = await import("@/app/api/cron/tool-update/route");
    vi.stubEnv("CRON_SECRET", randomUUID());
    const response = await GET(
      new Request("https://app.openvpm.com/api/cron/tool-update"),
    );
    expect(response.status).toBe(401);
  });
});
