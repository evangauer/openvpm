import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@openpims/db/client";
import { growthLeadEmails, growthLeads } from "@openpims/db";
import { DEMO_DISCLOSURE_USEFUL_V3 } from "@/lib/growth/demo-disclosure";
import { leadEmailHash } from "@/lib/growth/leads";
import { disposableClinic } from "./helpers/disposable-clinic";

const mocks = vi.hoisted(() => ({
  db: null as Database | null,
  alertOps: vi.fn(),
  send: vi.fn(async (input: { to: string; step: number }) =>
    input.to.startsWith("made-up@")
      ? {
          success: false,
          error: "Invalid `to` field.",
          recipientRefused: true as const,
        }
      : { success: true, id: "synthetic-provider-id" },
  ),
}));

vi.mock("@openpims/db/client", () => ({
  get db() {
    return mocks.db;
  },
}));
vi.mock("@/lib/email", () => ({ sendDemoFollowupEmail: mocks.send }));
vi.mock("@/lib/alerts", () => ({ alertOps: mocks.alertOps }));
vi.mock("@/lib/cron-heartbeat", () => ({ reportCronHeartbeat: vi.fn() }));

const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS);

function lead(email: string, firstSeenAt: Date) {
  return {
    email,
    emailHash: leadEmailHash(email),
    source: "demo",
    disclosureVersion: DEMO_DISCLOSURE_USEFUL_V3,
    firstSeenAt,
  };
}

async function runFollowups() {
  const { GET } = await import("@/app/api/cron/demo-followup/route");
  const response = await GET(
    new Request("https://app.openvpm.com/api/cron/demo-followup", {
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    }),
  );
  return response.json();
}

function stubHostedFollowups() {
  vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
  vi.stubEnv("DEMO_FOLLOWUP_ENABLED", "true");
  vi.stubEnv("DEMO_FOLLOWUP_ROLLOUT_AT", "2026-01-01T00:00:00Z");
  vi.stubEnv("EMAIL_PREFERENCE_SIGNING_SECRET", randomUUID() + randomUUID());
  vi.stubEnv("EMAIL_PREFERENCE_IDENTITY_SECRET", randomUUID() + randomUUID());
  vi.stubEnv("EMAIL_PREFERENCE_IDENTITY_SECRET_PREVIOUS", "");
  vi.stubEnv("CRON_SECRET", randomUUID());
}

const integration =
  process.env.DEMO_FOLLOWUP_DB_INTEGRATION === "1" ? describe : describe.skip;

integration("demo follow-up through the real lead queue", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    mocks.db = null;
  });

  it("tries a refused address once, without alerts, and keeps emailing everyone else", async () => {
    const clinic = await disposableClinic();
    mocks.db = clinic.db;
    stubHostedFollowups();
    try {
      await clinic.ownerDb
        .insert(growthLeads)
        .values([
          lead("made-up@synthetic.example", hoursAgo(4)),
          lead("vet@synthetic.example", hoursAgo(4)),
        ]);

      expect(await runFollowups()).toMatchObject({
        sent: 1,
        suppressed: 1,
        failed: 0,
      });
      expect(await runFollowups()).toMatchObject({ sent: 0, failed: 0 });
      expect(mocks.send).toHaveBeenCalledTimes(2);

      // Two days later the next note is due for both.
      await clinic.ownerDb
        .update(growthLeads)
        .set({ firstSeenAt: hoursAgo(50) });
      await clinic.ownerDb
        .update(growthLeadEmails)
        .set({ createdAt: hoursAgo(46) });
      expect(await runFollowups()).toMatchObject({
        sent: 1,
        suppressed: 1,
        failed: 0,
      });

      expect(
        mocks.send.mock.calls.map(([input]) => [input.to, input.step]).sort(),
      ).toEqual([
        ["made-up@synthetic.example", 1],
        ["vet@synthetic.example", 1],
        ["vet@synthetic.example", 2],
      ]);
      expect(mocks.alertOps).not.toHaveBeenCalled();
      expect(
        await clinic.ownerDb
          .select({ email: growthLeads.email, step: growthLeadEmails.step })
          .from(growthLeadEmails)
          .innerJoin(growthLeads, eq(growthLeads.id, growthLeadEmails.leadId))
          .where(eq(growthLeadEmails.status, "failed")),
      ).toEqual([{ email: "made-up@synthetic.example", step: 1 }]);
    } finally {
      await clinic.close();
    }
  }, 180_000);

  it("reaches a new lead when a full batch of older ones is past the window", async () => {
    const clinic = await disposableClinic();
    mocks.db = clinic.db;
    stubHostedFollowups();
    try {
      await clinic.ownerDb
        .insert(growthLeads)
        .values([
          ...Array.from({ length: 100 }, (_, i) =>
            lead(`past-${i}@synthetic.example`, hoursAgo(30 * 24)),
          ),
          lead("new@synthetic.example", hoursAgo(4)),
        ]);

      expect(await runFollowups()).toMatchObject({ candidates: 1, sent: 1 });
      expect(mocks.send).toHaveBeenCalledWith(
        expect.objectContaining({ to: "new@synthetic.example", step: 1 }),
      );
    } finally {
      await clinic.close();
    }
  }, 180_000);
});
