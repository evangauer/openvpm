import { describe, expect, it } from "vitest";
import {
  setupRecoveryAttempt,
  setupRecoveryCopy,
  setupRecoveryDedupeKey,
  setupRecoveryState,
} from "../setup-recovery";

const NOW = new Date("2026-08-11T16:00:00Z");
const TRIAL_END = new Date("2026-08-20T16:00:00Z");

const trial = {
  billingStatus: "trialing",
  createdAt: "2026-08-01T12:00:00Z",
  trialEndsAt: TRIAL_END,
  previewEndsAt: null,
  stripeSubscriptionId: null,
  recipientVerified: true,
  activated: false,
} as const;

describe("setup recovery policy", () => {
  it("derives the saved stage and authoritative last progress", () => {
    const state = setupRecoveryState(
      {
        onboardingState: {
          onboardingIntent: "replace",
          onboardingIntentSelectedAt: "2026-08-08T12:00:00Z",
          journeyStepId: "data",
          journeyLastProgressAt: "2026-08-09T12:00:00Z",
        },
      },
      "2026-08-07T12:00:00Z",
    );

    expect(state).toEqual({
      selfHost: false,
      helpRequested: false,
      stage: "data",
      lastProgressAt: new Date("2026-08-09T12:00:00Z"),
    });
    expect(setupRecoveryCopy(state.stage)).toMatchObject({
      stepTitle: "bringing in your clinic records",
    });
  });

  it("maps retired setup chores to the shortened data step", () => {
    expect(
      setupRecoveryState(
        { onboardingState: { journeyStepId: "phone" } },
        "2026-08-07T12:00:00Z",
      ).stage,
    ).toBe("data");
  });

  it("sends the first reminder after one stalled day", () => {
    const state = setupRecoveryState({}, "2026-08-09T12:00:00Z");
    expect(
      setupRecoveryAttempt({
        now: NOW,
        ...trial,
        state,
        existingEmailCount: 0,
        lastEmailAt: null,
      }),
    ).toBe(1);
  });

  it("waits three stalled days and three days after email one before email two", () => {
    const state = setupRecoveryState({}, "2026-08-01T12:00:00Z");
    const input = {
      now: NOW,
      ...trial,
      state,
      existingEmailCount: 1,
    } as const;

    expect(
      setupRecoveryAttempt({
        ...input,
        lastEmailAt: "2026-08-09T12:00:00Z",
      }),
    ).toBeNull();
    expect(
      setupRecoveryAttempt({
        ...input,
        lastEmailAt: "2026-08-07T12:00:00Z",
      }),
    ).toBe(2);
  });

  it.each([
    ["self host", { onboardingState: { onboardingIntent: "self_host" } }],
    [
      "help requested",
      { onboardingState: { setupHelpRequestedAt: "2026-08-10T12:00:00Z" } },
    ],
  ])("does not automate mail when setup is %s", (_label, settings) => {
    expect(
      setupRecoveryAttempt({
        now: NOW,
        ...trial,
        state: setupRecoveryState(settings, "2026-08-01T12:00:00Z"),
        existingEmailCount: 0,
        lastEmailAt: null,
      }),
    ).toBeNull();
  });

  it("stops after two emails and near trial end", () => {
    const state = setupRecoveryState({}, "2026-08-01T12:00:00Z");
    const base = {
      now: NOW,
      ...trial,
      state,
      lastEmailAt: "2026-08-07T12:00:00Z",
    };
    expect(
      setupRecoveryAttempt({
        ...base,
        trialEndsAt: TRIAL_END,
        existingEmailCount: 2,
      }),
    ).toBeNull();
    expect(
      setupRecoveryAttempt({
        ...base,
        trialEndsAt: "2026-08-12T12:00:00Z",
        existingEmailCount: 0,
      }),
    ).toBeNull();
  });

  it("uses wizard completion as progress toward the first real visit", () => {
    const state = setupRecoveryState({
      onboardingCompletedAt: "2026-08-11T15:00:00Z",
      onboardingState: { journeyStepId: "data", journeyLastProgressAt: "2026-08-01T12:00:00Z" },
    }, "2026-08-01T12:00:00Z");
    expect(state.stage).toBe("first_day");
    const input = { ...trial, state, now: NOW, existingEmailCount: 0, lastEmailAt: null };
    expect(setupRecoveryAttempt(input)).toBeNull();
    const nextDay = { ...input, now: new Date("2026-08-12T15:00:00Z") };
    expect(setupRecoveryAttempt(nextDay)).toBe(1);
    expect(setupRecoveryAttempt({ ...nextDay, activated: true })).toBeNull();
  });

  it("only includes open previews without a trial or subscription", () => {
    const input = {
      ...trial,
      billingStatus: "none",
      previewEndsAt: new Date(NOW.getTime() + 1),
      trialEndsAt: null,
      state: setupRecoveryState({}, "2026-08-01T12:00:00Z"),
      now: NOW,
      existingEmailCount: 0,
      lastEmailAt: null,
    };
    expect(setupRecoveryAttempt(input)).toBe(1);
    for (const change of [
      { previewEndsAt: NOW },
      { previewEndsAt: null },
      { trialEndsAt: TRIAL_END },
      { stripeSubscriptionId: "sub_example" },
      { billingStatus: "trialing", trialEndsAt: "2026-08-13T16:00:00Z" },
    ]) {
      expect(setupRecoveryAttempt({ ...input, ...change })).toBeNull();
    }
  });

  it("reminds a clinic that paid at signup during its first month only", () => {
    const paid = {
      ...trial,
      billingStatus: "active",
      createdAt: "2026-07-13T16:00:00Z",
      trialEndsAt: null,
      stripeSubscriptionId: "sub_example",
      state: setupRecoveryState({}, "2026-07-13T16:00:00Z"),
      now: NOW,
      existingEmailCount: 0,
      lastEmailAt: null,
    };
    expect(setupRecoveryAttempt(paid)).toBe(1);
    for (const change of [
      { createdAt: "2026-07-12T16:00:00Z" },
      { activated: true },
      { billingStatus: "past_due" },
      { billingStatus: "canceled" },
      { existingEmailCount: 2, lastEmailAt: "2026-08-01T12:00:00Z" },
    ]) {
      expect(setupRecoveryAttempt({ ...paid, ...change })).toBeNull();
    }
  });

  it("uses a bounded campaign-versioned dedupe key", () => {
    expect(
      setupRecoveryDedupeKey("00000000-0000-0000-0000-0000000000aa", 2),
    ).toBe("lc:setup-recovery:v1:00000000-0000-0000-0000-0000000000aa:2");
  });
});
