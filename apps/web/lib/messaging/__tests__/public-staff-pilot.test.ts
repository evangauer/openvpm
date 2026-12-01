import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, type Database } from "@openpims/db/client";
import { withSystem } from "@/lib/tenant-db";
import SmsProgramPage from "@/app/sms/[practiceId]/page";
import SmsOptInPage from "@/app/sms/[practiceId]/opt-in/page";
import SmsPrivacyPage from "@/app/sms/[practiceId]/privacy/page";
import SmsTermsPage from "@/app/sms/[practiceId]/terms/page";
import {
  getPublicMessagingProgram,
  type PublicMessagingProgram,
} from "../public-program";
import { staffPilotConsentDisclosure } from "../staff-pilot-disclosure";
import {
  getStaffPilotSenderInTransaction,
  getStaffPilotSubmissionCandidateInTransaction,
} from "../staff-pilot-sender";

vi.mock("@/lib/tenant-db", () => ({ withSystem: vi.fn() }));

const practiceId = "00000000-0000-4000-8000-000000000001";
const locationId = "00000000-0000-4000-8000-000000000002";
const sender = "+12025550123";
const staffHandset = "+12025550127";
const displayName = "Synthetic employer";
const pageProps = { params: Promise.resolve({ practiceId }) };

beforeEach(() => {
  vi.stubGlobal("React", React);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.mocked(withSystem).mockReset();
});

function mockProgram(enrollmentOpen: boolean, senderE164: string | null) {
  vi.mocked(withSystem).mockResolvedValue({
    practiceId,
    displayName,
    businessPhone: null,
    website: null,
    programKind: "staff_pilot",
    senderE164,
    enrollmentOpen,
  } satisfies PublicMessagingProgram);
}

describe("public staff pilot pages", () => {
  it("shows the exact recorded disclosure and the dedicated number when enrollment is open", async () => {
    mockProgram(true, sender);
    const html = renderToStaticMarkup(await SmsOptInPage(pageProps));
    expect(html).toContain(
      staffPilotConsentDisclosure(displayName, sender).snapshot,
    );
    expect(html).toContain(`text <strong>START</strong> to <strong>${sender}`);
    expect(html).toContain(`href="/sms/${practiceId}/terms"`);
    expect(html).toContain(`href="/sms/${practiceId}/privacy"`);
    expect(html).not.toContain("<form");
    expect(html).not.toContain(staffHandset);
  });

  it.each([null, sender])(
    "shows enrollment closed with attested number %s",
    async (number) => {
      mockProgram(false, number);
      const html = renderToStaticMarkup(await SmsOptInPage(pageProps));
      expect(html.toLowerCase()).toContain("enrollment is closed");
      expect(html.includes(sender)).toBe(number !== null);
      expect(html).not.toContain("text <strong>START</strong> to");
    },
  );

  it("describes the staff-only use case on the landing, terms, and privacy pages", async () => {
    mockProgram(false, null);
    const [landing, terms, privacy] = await Promise.all(
      [SmsProgramPage, SmsTermsPage, SmsPrivacyPage].map(async (page) =>
        renderToStaticMarkup(await page(pageProps)),
      ),
    );
    expect(landing).toContain(`href="/sms/${practiceId}/opt-in"`);
    expect(terms).toContain("Message and data rates may apply.");
    expect(privacy).toContain("SMS opt-in information");
    for (const html of [landing, terms, privacy]) {
      expect(html).toContain(displayName);
      expect(html).toContain("STOP");
      expect(html).toContain("HELP");
      expect(html).not.toMatch(/veterinary|prescription|vaccination/i);
      expect(html).not.toContain(staffHandset);
    }
  });
});

// Every table below shadows its real namesake for this transaction only.
// No tenant, provider account, or production data is modified.
async function createTempProgram(tx: Database) {
  await tx.execute(sql`create temporary table practices on commit drop as select
    ${practiceId}::uuid as id, 'Synthetic practice'::text as name,
    ${staffHandset}::text as phone, 'https://clinic.example'::text as website,
    'US'::text as country, false as recovery_hold, null::timestamptz as deleted_at`);
  await tx.execute(sql`create temporary table locations on commit drop as select
    ${practiceId}::uuid as practice_id, ${locationId}::uuid as id, null::timestamptz as deleted_at`);
  await tx.execute(sql`create temporary table messaging_registrations on commit drop as select
    ${practiceId}::uuid as practice_id, ${displayName}::text as display_name,
    ${staffHandset}::text as business_phone, 'https://employer.example'::text as website,
    'staff_pilot'::text as program_kind, null::timestamptz as deleted_at,
    'telnyx'::text as provider, 'ACCOUNT_NOTIFICATION'::text as campaign_usecase,
    null::text as staff_pilot_sender_e164, null::text as staff_pilot_messaging_profile_id,
    'pending'::text as status, 'brand-test'::text as provider_brand_id,
    'campaign-test'::text as provider_campaign_id`);
  await tx.execute(sql`create temporary table location_messaging on commit drop as select
    gen_random_uuid() as id, ${practiceId}::uuid as practice_id, ${locationId}::uuid as location_id,
    null::timestamptz as deleted_at, ${sender}::text as sender_e164, 'telnyx'::text as provider,
    'purchased'::text as number_source, 'profile-test'::text as messaging_profile_id,
    'pending'::text as registration_status, 'brand-test'::text as a2p_brand_id,
    'campaign-test'::text as a2p_campaign_id, false as enabled,
    false as provider_profile_ready, null::timestamptz as provider_profile_synced_at`);
}

const localIntegration = process.env.SMS_CONCURRENCY_DB_INTEGRATION === "1";

it.skipIf(!localIntegration)(
  "resolves public and delivery senders against isolated PostgreSQL rows",
  async () => {
    const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
    expect(["localhost", "127.0.0.1", "[::1]"]).toContain(databaseUrl.hostname);
    vi.stubEnv("OPENVPM_SMS_STAFF_PILOT_PRACTICE_ID", practiceId);
    vi.stubEnv("OPENVPM_SMS_STAFF_PILOT_RECIPIENTS", staffHandset);
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_DEMO_MODE", "false");
    vi.stubEnv("MESSAGING_PROVIDER", "telnyx");
    vi.stubEnv("MESSAGING_SENDING_ENABLED", "true");
    vi.stubEnv("MESSAGING_INBOUND_ENABLED", "true");
    vi.stubEnv("MESSAGING_SENDING_PRACTICE_IDS", practiceId);
    vi.stubEnv("MESSAGING_SENDING_LOCATION_IDS", locationId);

    await db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Database;
      await createTempProgram(tx);
      vi.mocked(withSystem).mockImplementation((_db, run) => run(tx));
      const load = () => getPublicMessagingProgram(practiceId);
      const active = () => getStaffPilotSenderInTransaction(tx, practiceId);
      const candidate = () =>
        getStaffPilotSubmissionCandidateInTransaction(tx, practiceId);
      expect(await candidate()).toEqual({
        senderE164: sender,
        messagingProfileId: "profile-test",
      });

      expect(await load()).toMatchObject({
        programKind: "staff_pilot",
        senderE164: null,
        enrollmentOpen: false,
        businessPhone: null,
      });
      await tx.execute(
        sql`update messaging_registrations set staff_pilot_sender_e164 = ${sender}, staff_pilot_messaging_profile_id = 'profile-test'`,
      );
      expect(await load()).toMatchObject({
        senderE164: sender,
        enrollmentOpen: false,
      });
      expect(await active()).toBeNull();
      await tx.execute(
        sql`update messaging_registrations set status = 'active'`,
      );
      await tx.execute(
        sql`update location_messaging set registration_status = 'active', enabled = true, provider_profile_ready = true, provider_profile_synced_at = now()`,
      );
      expect(await load()).toMatchObject({
        senderE164: sender,
        enrollmentOpen: true,
        displayName,
      });
      expect(await active()).toEqual({
        locationId,
        senderE164: sender,
        messagingProfileId: "profile-test",
      });
      vi.stubEnv("MESSAGING_INBOUND_ENABLED", "false");
      expect(await load()).toMatchObject({
        senderE164: sender,
        enrollmentOpen: false,
      });
      vi.stubEnv("MESSAGING_INBOUND_ENABLED", "true");
      vi.stubEnv("OPENVPM_SMS_STAFF_PILOT_RECIPIENTS", sender + ",malformed");
      expect(await load()).toMatchObject({
        senderE164: null,
        enrollmentOpen: false,
      });
      vi.stubEnv("OPENVPM_SMS_STAFF_PILOT_RECIPIENTS", sender);
      expect(await load()).toMatchObject({
        senderE164: null,
        enrollmentOpen: false,
      });
      vi.stubEnv("OPENVPM_SMS_STAFF_PILOT_RECIPIENTS", staffHandset);
      await tx.execute(
        sql`update location_messaging set a2p_campaign_id = 'other'`,
      );
      expect(await active()).toBeNull();
      expect(await load()).toMatchObject({
        senderE164: sender,
        enrollmentOpen: false,
      });
      await tx.execute(
        sql`update location_messaging set a2p_campaign_id = 'campaign-test', messaging_profile_id = 'other'`,
      );
      expect(await load()).toMatchObject({
        senderE164: null,
        enrollmentOpen: false,
      });
      expect(await candidate()).toBeNull();
      await tx.execute(
        sql`update location_messaging set messaging_profile_id = 'profile-test'`,
      );
      await tx.execute(sql`insert into location_messaging (id, practice_id, location_id, sender_e164)
      values (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), ${" " + sender})`);
      expect(await load()).toMatchObject({
        senderE164: null,
        enrollmentOpen: false,
      });
      expect(await active()).toBeNull();
      await tx.execute(sql`update location_messaging set sender_e164 = '+12025550124',
        provider = 'telnyx', messaging_profile_id = ' profile-test' where practice_id <> ${practiceId}`);
      expect(await active()).toBeNull();
      await tx.execute(
        sql`update location_messaging set deleted_at = now() where practice_id <> ${practiceId}`,
      );
      expect(await active()).not.toBeNull();
      await tx.execute(
        sql`update messaging_registrations set business_phone = '(202) 555-0123'`,
      );
      expect(await load()).toMatchObject({
        senderE164: null,
        enrollmentOpen: false,
      });
      await tx.execute(
        sql`update messaging_registrations set business_phone = ${staffHandset}`,
      );
      const secondLocationId = "00000000-0000-4000-8000-000000000003";
      await tx.execute(
        sql`insert into locations (id, practice_id) values (${secondLocationId}, ${practiceId})`,
      );
      await tx.execute(sql`insert into location_messaging (id, location_id, practice_id, sender_e164) values
        (gen_random_uuid(), ${secondLocationId}, ${practiceId}, '+12025550178')`);
      expect(await active()).toBeNull();
      await tx.execute(
        sql`update locations set deleted_at = now() where id = ${secondLocationId}`,
      );
      expect(await active()).not.toBeNull();
      await tx.execute(sql`update practices set recovery_hold = true`);
      expect(await load()).toMatchObject({
        senderE164: null,
        enrollmentOpen: false,
      });

      await tx.execute(
        sql`update messaging_registrations set deleted_at = now()`,
      );
      expect(await load()).toBeNull();
      vi.stubEnv("OPENVPM_SMS_STAFF_PILOT_PRACTICE_ID", "");
      expect(await load()).toBeNull();
      await tx.execute(
        sql`update messaging_registrations set program_kind = 'clinic'`,
      );
      expect(await load()).toMatchObject({
        programKind: "clinic",
        displayName: "Synthetic practice",
      });
      vi.stubEnv("OPENVPM_SMS_STAFF_PILOT_PRACTICE_ID", practiceId);
      expect(await load()).toBeNull();
      await tx.execute(sql`delete from messaging_registrations`);
      expect(await load()).toBeNull();
    });
  },
);
