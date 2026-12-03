import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostedAiAccessDecision } from "../ai-access";
import {
  allottedPreviewState,
  previewBalance,
  PREVIEW_ENDED,
  PREVIEW_LABELS,
  PREVIEW_LIMITS,
  previewLimitMessage,
  TRIAL_ACTION,
  type PreviewResource,
} from "../preview-allotments";
import {
  isCheckoutReturnPath,
  workspaceCheckoutReturn,
} from "../checkout-return-path";

const now = new Date("2026-01-10T00:00:00Z");
const practice = {
  billingStatus: "none",
  tier: "free",
  previewEndsAt: new Date("2026-01-11"),
  trialEndsAt: null,
  stripeSubscriptionId: null,
  billingSetupRecorded: false,
};
beforeEach(() => {
  vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
  vi.stubEnv("HOSTED_PREVIEW_ALLOTMENTS_ENABLED", "true");
});
afterEach(() => vi.unstubAllEnvs());

describe("preview access and refusals", () => {
  it("subtracts durable quantities independently and keeps empty counters at their full allowance", () => {
    expect(previewBalance([{ resource: "ai", used: 6 }, { resource: "uploadBytes", used: 1024 }]))
      .toEqual({ ai: 14, forms: 10, email: 25, uploadBytes: PREVIEW_LIMITS.uploadBytes - 1024 });
    expect(previewBalance([{ resource: "forms", used: 20 }]).forms).toBe(0);
  });
  it.each([
    [true, true, "active", true],
    [true, false, null, false],
    [false, true, null, true],
    [false, false, null, true],
  ] as const)("hosted %s, allotments %s", (hosted, flag, state, allowed) => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", String(hosted));
    vi.stubEnv("HOSTED_PREVIEW_ALLOTMENTS_ENABLED", String(flag));
    expect(allottedPreviewState(practice, now)).toBe(state);
    expect(hostedAiAccessDecision(practice, { now }).allowed).toBe(allowed);
  });
  it("ends at the exact deadline and recognizes a converted trial", () => {
    expect(
      hostedAiAccessDecision(practice, { now: practice.previewEndsAt }).message,
    ).toBe(PREVIEW_ENDED);
    const trial = {
      ...practice,
      billingStatus: "trialing",
      trialEndsAt: practice.previewEndsAt,
      stripeSubscriptionId: "sub_fixture",
      billingSetupRecorded: true,
    };
    expect(allottedPreviewState(trial, now)).toBeNull();
    expect(hostedAiAccessDecision(trial, { now }).allowed).toBe(true);
  });
  it.each(Object.keys(PREVIEW_LIMITS) as PreviewResource[])(
    "names the %s limit and the trial action",
    (resource) => {
      expect(previewLimitMessage(resource)).toContain(PREVIEW_LABELS[resource]);
      expect(previewLimitMessage(resource)).toContain(TRIAL_ACTION);
    },
  );
});

describe("checkout return paths", () => {
  it.each([
    "/",
    "/settings?tab=billing",
    "/forms/4bade6",
    "/records/new-soap/a-b",
    "/schedule?date=2026-11-20&view=week",
  ])("returns to %s", (path) => {
    expect(isCheckoutReturnPath(path)).toBe(true);
  });
  it.each([
    "https://elsewhere.example/forms",
    "//elsewhere.example",
    "/api/auth/signout",
    "/post-login",
    "/forms/../api",
    "/forms/%2e%2e/api",
    "/forms\\elsewhere",
    "/forms?next=https://elsewhere.example",
    "/settings?tab=billing\n",
    "/forms#top",
    "/forms?view=one?view=two",
  ])("rejects %j", (path) => {
    expect(isCheckoutReturnPath(path)).toBe(false);
  });
  it("retains safe view state and drops unrelated navigation parameters", () => {
    expect(
      workspaceCheckoutReturn("/settings", "?returnTo=elsewhere&tab=billing"),
    ).toBe("/settings?tab=billing");
    expect(workspaceCheckoutReturn("//elsewhere.example", "")).toBe("settings");
  });
});
