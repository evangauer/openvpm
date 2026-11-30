import { describe, expect, it } from "vitest";
import {
  careReminderDeliveryDecision,
  careReminderDeliveryPreview,
  type ReminderCandidate,
  type ReminderDeliveryContext,
} from "../care-reminder-preview";
const now = new Date("2026-12-01T17:00:00Z");
const candidate: ReminderCandidate = {
  reminderId: "reminder",
  practiceId: "practice",
  status: "open",
  title: "Recheck",
  dueDate: "2026-12-02",
  imported: false,
  patientId: "maple",
  patientName: "Maple",
  patientStatus: "active",
  species: "canine",
  clientId: "casey",
  clientName: "Casey",
  clientEmail: "casey@fictional-care-check.net",
  clientPhone: "+12025551212",
  preferredContactMethod: "sms",
  smsConsent: true,
  smsConsentAt: null,
  smsConsentSource: null,
  smsConsentDisclosure: null,
  emailSuppressionReason: null,
  lastContactedAt: null,
  snoozedUntil: null,
  updatedAt: now,
};
const context = {
  practice: {
    id: "practice",
    name: "Fictional Clinic",
    timezone: "America/New_York",
    phone: "+12025550100",
    address: null,
    recoveryHold: false,
  },
  sender: {
    locationId: "location",
    provider: "telnyx",
    providerProfileReady: true,
  },
  hosted: false,
  displayName: "Registered Fictional Clinic",
  setupBlock: null,
  smsSuppressedPhones: new Set<string>(),
  practiceSettings: {
    analyticsExcluded: false,
    demoClientIds: new Set<string>(),
    demoPatientIds: new Set<string>(),
  },
} as ReminderDeliveryContext;
const decision = (
  patch: Partial<ReminderCandidate> = {},
  ctx: ReminderDeliveryContext = context,
  date = now,
) => careReminderDeliveryDecision({ ...candidate, ...patch }, "sms", ctx, date);
describe("reviewed reminder delivery preview", () => {
  it("explains contact, consent, suppression and clinic readiness precisely", () => {
    expect(decision()).toEqual({ eligible: true, reason: null });
    expect(decision({ clientPhone: null }).reason).toMatch(
      /valid mobile number/,
    );
    expect(decision({ smsConsent: false }).reason).toMatch(
      /has not agreed to texts/,
    );
    expect(
      decision(
        {},
        { ...context, smsSuppressedPhones: new Set([candidate.clientPhone!]) },
      ).reason,
    ).toMatch(/opted out/);
    expect(
      decision({}, { ...context, setupBlock: "Complete texting setup" }).reason,
    ).toBe("Complete texting setup");
    for (const timezone of ["", "Invalid/Timezone"])
      expect(
        decision(
          {},
          { ...context, practice: { ...context.practice, timezone } },
        ).reason,
      ).toMatch(/valid clinic timezone/);
    expect(
      decision({}, context, new Date("2026-12-01T03:00:00Z")).reason,
    ).toMatch(/quiet hours/);
    expect(decision({}, { ...context, hosted: true }).reason).toMatch(
      /consent date, source, and disclosure/,
    );
    expect(
      decision(
        {
          smsConsentAt: now,
          smsConsentSource: "Recorded form",
          smsConsentDisclosure: "Explicit texting consent",
        },
        { ...context, hosted: true },
      ).eligible,
    ).toBe(true);
  });
  it("does not promote test data, closed/snoozed tasks or inactive patients into sends", () => {
    for (const status of ["completed", "dismissed"] as const)
      expect(decision({ status }).eligible).toBe(false);
    for (const patientStatus of ["inactive", "deceased"] as const)
      expect(decision({ patientStatus }).eligible).toBe(false);
    expect(decision({ snoozedUntil: "2026-12-02" }).reason).toContain("Resume");
    expect(decision({ snoozedUntil: "2026-12-01" }).eligible).toBe(true);
    expect(decision({ clientEmail: "fixture@example.invalid" }).reason).toMatch(
      /reserved test contact/,
    );
    expect(
      decision(
        {},
        { ...context, practice: { ...context.practice, recoveryHold: true } },
      ).reason,
    ).toMatch(/recovery/);
  });
  it("binds the full canonical SMS payload, recipient and chart identity to review", () => {
    const preview = careReminderDeliveryPreview(candidate, "sms", context);
    expect(preview.content).toMatch(
      /^Registered Fictional Clinic: Reminder for Maple:/,
    );
    expect(preview.content).toMatch(
      /Reply STOP to opt out or HELP for help\.$/,
    );
    for (const change of [
      { clientPhone: "+12025551213" },
      { clientId: "other-owner" },
      { patientName: "Juniper" },
      { title: "New title" },
      { dueDate: "2026-12-04" },
      { updatedAt: new Date(now.getTime() + 1) },
    ])
      expect(
        careReminderDeliveryPreview({ ...candidate, ...change }, "sms", context)
          .fingerprint,
      ).not.toBe(preview.fingerprint);
    expect(
      careReminderDeliveryPreview(candidate, "sms", {
        ...context,
        displayName: "Changed registered clinic",
      }).fingerprint,
    ).not.toBe(preview.fingerprint);
    expect(
      careReminderDeliveryPreview(
        { ...candidate, title: "Reply STOP to opt out" },
        "sms",
        context,
      ),
    ).toMatchObject({
      eligible: false,
      reason: expect.stringContaining("Do not add STOP"),
    });
  });
});
