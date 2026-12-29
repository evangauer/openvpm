import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import {
  clients,
  communications,
  locationMessaging,
  locations,
  messagingRegistrations,
  practices,
  smsConsentEvents,
  smsProviderEvents,
  smsSendAttemptEvents,
  smsSendAttempts,
  smsSuppressions,
  users,
} from "@openpims/db";
import {
  disposableClinic,
  type DisposableClinic,
} from "@/server/__tests__/helpers/disposable-clinic";
import {
  staffPilotConsentDisclosure,
  STAFF_PILOT_MESSAGES,
} from "../staff-pilot-disclosure";
import { STAFF_PILOT_CONSENT_SOURCE } from "../staff-pilot";
import { sendSms, SMS_COMPLIANCE_FOOTER } from "@/lib/sms-dispatch";

type Deferred = Promise<void> | (() => Promise<void>);
const deferred = vi.hoisted(() => [] as Deferred[]);
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (work: Deferred) => deferred.push(work),
}));

const sender = "+12025550102";
const handset = "+12025550107";
const displayName = "Synthetic staff pilot";
const disclosure = staffPilotConsentDisclosure(displayName, sender);

async function seedPilot(fixture: DisposableClinic) {
  const practiceId = randomUUID();
  const locationId = randomUUID();
  const clientId = randomUUID();
  const profileId = randomUUID();
  const userId = randomUUID();
  // Pick a timezone where it is currently noon. PostgreSQL and the webhook
  // verifier continue using the same real clock.
  const gmtOffset = new Date().getUTCHours() - 12;
  const timezone = `Etc/GMT${gmtOffset >= 0 ? "+" : ""}${gmtOffset}`;
  const owner = fixture.ownerDb;
  await owner.insert(practices).values({
    id: practiceId,
    name: displayName,
    timezone,
    subscriptionTier: "cloud",
    billingStatus: "active",
    country: "US",
  });
  const [operator] = await owner
    .insert(users)
    .values({
      id: userId,
      practiceId,
      email: "pilot-operator@example.invalid",
      passwordHash: "not-a-login",
      name: "Synthetic operator",
      role: "admin",
    })
    .returning();
  await owner
    .insert(locations)
    .values({ id: locationId, practiceId, name: "Synthetic pilot" });
  await owner.insert(messagingRegistrations).values({
    practiceId,
    provider: "telnyx",
    programKind: "staff_pilot",
    entityType: "PRIVATE_PROFIT",
    legalName: displayName,
    displayName,
    taxIdEncrypted: "synthetic",
    taxIdLast4: "0000",
    contactFirstName: "Synthetic",
    contactLastName: "Operator",
    contactEmail: "test@example.invalid",
    businessPhone: "+12025550199",
    street: "1 Test Road",
    city: "Test",
    state: "NY",
    postalCode: "10001",
    website: "https://example.invalid",
    privacyPolicyUrl: "https://example.invalid/privacy",
    termsUrl: "https://example.invalid/terms",
    complianceAttestedAt: new Date(),
    complianceAttestedBy: userId,
    campaignUsecase: "ACCOUNT_NOTIFICATION",
    status: "active",
    providerBrandStatus: "VERIFIED",
    providerCampaignStatus: "MNO_PROVISIONED",
    providerBrandId: "synthetic-brand",
    providerCampaignId: "synthetic-campaign",
    staffPilotSenderE164: sender,
    staffPilotMessagingProfileId: profileId,
  });
  await owner.insert(locationMessaging).values({
    practiceId,
    locationId,
    provider: "telnyx",
    numberSource: "purchased",
    messagingProfileId: profileId,
    senderE164: sender,
    registrationStatus: "active",
    enabled: true,
    providerProfileReady: true,
    providerProfileSyncedAt: new Date(),
    a2pBrandId: "synthetic-brand",
    a2pCampaignId: "synthetic-campaign",
  });
  // A restored contact projection alone cannot authorize a send.
  await owner.insert(clients).values({
    id: clientId,
    practiceId,
    firstName: "Synthetic",
    lastName: "Staff",
    phone: handset,
    smsConsent: true,
    smsConsentAt: new Date(Date.now() - 60_000),
    smsConsentSource: STAFF_PILOT_CONSENT_SOURCE,
    smsConsentDisclosure: disclosure.snapshot,
  });
  return { practiceId, locationId, profileId, clientId, operator: operator! };
}

it.skipIf(process.env.SMS_STAFF_PILOT_DB_INTEGRATION !== "1")(
  "delivers one enrolled Inbox template under tenant RLS and honors the next signed STOP",
  async () => {
    const fixture = await disposableClinic();
    try {
      const { practiceId, locationId, clientId, profileId, operator } =
        await seedPilot(fixture);
      vi.stubEnv("DATABASE_URL", fixture.appUrl);
      vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
      vi.stubEnv("NEXT_PUBLIC_DEMO_MODE", "false");
      vi.stubEnv("MESSAGING_SENDING_ENABLED", "true");
      vi.stubEnv("MESSAGING_INBOUND_ENABLED", "true");
      vi.stubEnv("MESSAGING_PROVISIONING_ENABLED", "false");
      vi.stubEnv("MESSAGING_SENDING_PRACTICE_IDS", practiceId);
      vi.stubEnv("MESSAGING_SENDING_LOCATION_IDS", locationId);
      vi.stubEnv("OPENVPM_SMS_STAFF_PILOT_PRACTICE_ID", practiceId);
      vi.stubEnv("OPENVPM_SMS_STAFF_PILOT_RECIPIENTS", handset);
      vi.stubEnv("MESSAGING_PROVIDER", "telnyx");
      vi.stubEnv("TELNYX_API_KEY", "KEY_synthetic_transport_only");
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      vi.stubEnv(
        "TELNYX_PUBLIC_KEY",
        publicKey
          .export({ format: "der", type: "spki" })
          .subarray(-32)
          .toString("base64"),
      );

      const providerMessageId = randomUUID();
      const carrier = vi.fn(
        async (url: string | URL | Request, init?: RequestInit) => {
          expect(String(url)).toBe("https://api.telnyx.com/v2/messages");
          expect(init?.method).toBe("POST");
          expect(JSON.parse(String(init?.body))).toMatchObject({
            to: handset,
            from: sender,
            text: `${displayName}: ${STAFF_PILOT_MESSAGES[0]} ${SMS_COMPLIANCE_FOOTER}`,
          });
          return Response.json({ data: { id: providerMessageId } });
        },
      );
      vi.stubGlobal("fetch", carrier);
      const [{ communicationsRouter }, { POST }] = await Promise.all([
        import("@/server/routers/communications"),
        import("@/app/api/webhooks/telnyx/route"),
      ]);
      const inbox = communicationsRouter.createCaller({
        db: fixture.db,
        session: {
          expires: "2099-01-01",
          user: {
            id: operator.id,
            practiceId,
            email: operator.email,
            name: operator.name,
            role: operator.role,
          },
        },
      });
      const send = async () => {
        const result = await inbox.create({
          clientId,
          channel: "sms",
          direction: "outbound",
          content: STAFF_PILOT_MESSAGES[0],
          requestId: randomUUID(),
        });
        // Its entry in the activity log is already being written.
        expect(deferred).toHaveLength(1);
        await deferred.shift();
        return result;
      };
      const inbound = (
        keyword: "START" | "STOP",
        id: string = randomUUID(),
      ) => ({
        id,
        body: JSON.stringify({
          data: {
            id: randomUUID(),
            event_type: "message.received",
            occurred_at: new Date().toISOString(),
            payload: {
              id,
              from: { phone_number: handset },
              to: [{ phone_number: sender }],
              messaging_profile_id: profileId,
              text: keyword,
              autoresponse_type: keyword.toLowerCase(),
            },
          },
        }),
      });
      const capture = async ({ body }: ReturnType<typeof inbound>) => {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signed = sign(
          null,
          Buffer.from(`${timestamp}|${body}`),
          privateKey,
        ).toString("base64");
        const response = await POST(
          new Request("http://localhost/api/webhooks/telnyx", {
            method: "POST",
            body,
            headers: {
              "telnyx-timestamp": timestamp,
              "telnyx-signature-ed25519": signed,
            },
          }),
        );
        expect(response.status).toBe(200);
        expect(deferred).toHaveLength(1);
        return deferred.shift() as () => Promise<void>;
      };

      // The genuine unprivileged pool cannot see the practice without a tenant
      // context. A raw preflight query in sendSms therefore breaks this test.
      expect(
        await fixture.db
          .select({ id: practices.id })
          .from(practices)
          .where(eq(practices.id, practiceId)),
      ).toEqual([]);
      await expect(send()).rejects.toThrow("matching inbound START");
      expect(carrier).not.toHaveBeenCalled();

      const delayedStarts = [];
      vi.stubEnv("MESSAGING_INBOUND_ENABLED", "false");
      const closed = inbound("START");
      delayedStarts.push({ event: closed, project: await capture(closed) });
      vi.stubEnv("MESSAGING_INBOUND_ENABLED", "true");

      vi.stubEnv("OPENVPM_SMS_STAFF_PILOT_RECIPIENTS", "+12025550109");
      const unlisted = inbound("START");
      delayedStarts.push({ event: unlisted, project: await capture(unlisted) });
      vi.stubEnv("OPENVPM_SMS_STAFF_PILOT_RECIPIENTS", handset);

      await fixture.ownerDb
        .update(locationMessaging)
        .set({ senderE164: null, messagingProfileId: null })
        .where(eq(locationMessaging.locationId, locationId));
      const unassigned = inbound("START");
      delayedStarts.push({
        event: unassigned,
        project: await capture(unassigned),
      });
      await fixture.ownerDb
        .update(locationMessaging)
        .set({ senderE164: sender, messagingProfileId: profileId })
        .where(eq(locationMessaging.locationId, locationId));

      await fixture.ownerDb
        .update(clients)
        .set({ phone: null })
        .where(eq(clients.id, clientId));
      const unknownHandset = inbound("START");
      delayedStarts.push({
        event: unknownHandset,
        project: await capture(unknownHandset),
      });
      await fixture.ownerDb
        .update(clients)
        .set({ phone: handset })
        .where(eq(clients.id, clientId));

      // The owner and application cannot retroactively give an existing fact
      // enrollment authority through a normal event update.
      await expect(fixture.owner`update sms_provider_events set staff_pilot_enrollment_client_id = ${clientId}
        where provider_message_id = ${closed.id}`).rejects.toMatchObject({
        code: "55000",
      });

      // A redelivery may change the event ID without changing the actual
      // message. Process that redelivery first to exercise replay-before-work.
      const differentEventId = await capture(inbound("START", closed.id));
      await differentEventId();

      for (const { event, project } of delayedStarts) {
        const replay = await capture(event);
        await replay();
        await project();
        const receipts = await fixture.ownerDb
          .select({
            kind: smsProviderEvents.inboundClassification,
            enrollmentClientId: smsProviderEvents.staffPilotEnrollmentClientId,
          })
          .from(smsProviderEvents)
          .where(eq(smsProviderEvents.providerMessageId, event.id));
        expect(receipts).toHaveLength(event === closed ? 2 : 1);
        expect(
          receipts.every(
            (row) => row.kind === "start" && row.enrollmentClientId === null,
          ),
        ).toBe(true);
      }

      // A captured decision belongs to one contact even if ownership of the
      // handset changes before projection. The replacement must text START.
      const beforeReassignment = inbound("START");
      const projectReassigned = await capture(beforeReassignment);
      await fixture.ownerDb
        .update(clients)
        .set({ phone: null })
        .where(eq(clients.id, clientId));
      const [replacement] = await fixture.ownerDb
        .insert(clients)
        .values({
          practiceId,
          firstName: "Synthetic",
          lastName: "Replacement",
          phone: handset,
        })
        .returning({ id: clients.id });
      await projectReassigned();
      const [captured] = await fixture.ownerDb
        .select({ clientId: smsProviderEvents.staffPilotEnrollmentClientId })
        .from(smsProviderEvents)
        .where(eq(smsProviderEvents.providerMessageId, beforeReassignment.id));
      expect(captured?.clientId).toBe(clientId);
      await fixture.ownerDb
        .update(clients)
        .set({ phone: null })
        .where(eq(clients.id, replacement!.id));
      await fixture.ownerDb
        .update(clients)
        .set({ phone: handset })
        .where(eq(clients.id, clientId));

      expect(
        await fixture.ownerDb
          .select({ id: smsConsentEvents.id })
          .from(smsConsentEvents)
          .where(eq(smsConsentEvents.practiceId, practiceId)),
      ).toEqual([]);
      await expect(send()).rejects.toThrow("matching inbound START");
      expect(carrier).not.toHaveBeenCalled();
      const fresh = inbound("START");
      const projectOriginal = await capture(fresh);
      const projectDuplicate = await capture(inbound("START", fresh.id));
      await projectDuplicate();
      await projectOriginal();
      const startId = fresh.id;
      const [grant] = await fixture.ownerDb
        .select({
          providerMessageId: smsProviderEvents.providerMessageId,
          eventState: smsProviderEvents.state,
          enrollmentClientId: smsProviderEvents.staffPilotEnrollmentClientId,
          profileId: smsProviderEvents.messagingProfileId,
          phone: smsProviderEvents.fromE164,
          senderE164: smsProviderEvents.toE164,
          action: smsConsentEvents.action,
          disclosure: smsConsentEvents.disclosure,
          version: smsConsentEvents.disclosureVersion,
          source: smsConsentEvents.source,
        })
        .from(smsProviderEvents)
        .innerJoin(
          smsConsentEvents,
          and(
            eq(
              smsProviderEvents.providerMessageId,
              smsConsentEvents.providerMessageId,
            ),
            eq(smsProviderEvents.practiceId, smsConsentEvents.practiceId),
            eq(smsProviderEvents.locationId, smsConsentEvents.locationId),
          ),
        )
        .where(
          and(
            eq(smsConsentEvents.clientId, clientId),
            eq(smsProviderEvents.providerMessageId, startId),
            eq(smsProviderEvents.staffPilotEnrollmentClientId, clientId),
          ),
        );
      expect(grant).toEqual({
        providerMessageId: startId,
        eventState: "projected",
        enrollmentClientId: clientId,
        profileId,
        phone: handset,
        senderE164: sender,
        action: "granted",
        disclosure: disclosure.snapshot,
        version: disclosure.version,
        source: STAFF_PILOT_CONSENT_SOURCE,
      });

      const sent = await send();
      expect(sent).toMatchObject({ status: "sent", providerMessageId });
      const [attempt] = await fixture.ownerDb
        .select({
          outcome: smsSendAttemptEvents.outcome,
          providerId: smsSendAttemptEvents.providerMessageId,
        })
        .from(smsSendAttempts)
        .innerJoin(
          smsSendAttemptEvents,
          eq(smsSendAttemptEvents.attemptId, smsSendAttempts.id),
        )
        .where(
          and(
            eq(smsSendAttempts.communicationId, sent!.id),
            eq(smsSendAttempts.source, "inbox"),
          ),
        );
      expect(attempt).toEqual({
        outcome: "accepted",
        providerId: providerMessageId,
      });

      const [queued] = await fixture.ownerDb
        .insert(communications)
        .values({
          practiceId,
          clientId,
          channel: "sms",
          direction: "outbound",
          status: "pending",
          content: STAFF_PILOT_MESSAGES[0],
        })
        .returning({ id: communications.id });
      await (
        await capture(inbound("STOP"))
      )();
      await expect(send()).rejects.toThrow(/not consented|opted out/);
      // A queued Inbox delivery that already passed compose-time checks must
      // still be rejected by the final dispatch boundary after STOP.
      const lateDispatch = await sendSms({
        practiceId,
        locationId,
        clientId,
        communicationId: queued!.id,
        source: "inbox",
        sourceId: queued!.id,
        idempotencyKey: queued!.id,
        to: handset,
        body: STAFF_PILOT_MESSAGES[0],
      });
      expect(lateDispatch).toMatchObject({
        success: false,
        outcome: "definite_failure",
      });
      expect(lateDispatch.error).toMatch(/consent|opted out/i);
      const [suppression] = await fixture.ownerDb
        .select({
          phone: smsSuppressions.phone,
          reason: smsSuppressions.reason,
        })
        .from(smsSuppressions)
        .where(eq(smsSuppressions.practiceId, practiceId));
      expect(suppression).toEqual({ phone: handset, reason: "stop" });
      expect(carrier).toHaveBeenCalledTimes(1);
    } finally {
      deferred.length = 0;
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await fixture.close();
    }
  },
  240_000,
);
