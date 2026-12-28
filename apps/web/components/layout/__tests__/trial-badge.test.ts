import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ useQuery: vi.fn() }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { role: "admin" } },
  }),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: { subscription: { get: { useQuery: mocks.useQuery } } },
}));
vi.mock("../preview-allotments", () => ({ PreviewPill: () => null }));

const { TrialBadge } = await import("../trial-badge");

const NOW = new Date("2026-06-27T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

function badge(clinic: Record<string, unknown>) {
  mocks.useQuery.mockReturnValue({
    isLoading: false,
    error: null,
    data: {
      billingEnforced: true,
      billingStatus: "trialing",
      hasSubscription: false,
      hasFullAccess: true,
      trialEndsAt: null,
      previewEndsAt: null,
      previewRemaining: null,
      previewActive: false,
      timezone: "America/New_York",
      ...clinic,
    },
  });
  return renderToStaticMarkup(React.createElement(TrialBadge));
}

describe("trial badge", () => {
  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("counts down a trial that is still running", () => {
    expect(badge({ trialEndsAt: new Date(NOW.getTime() + 5 * DAY) })).toContain(
      "5 days left in trial",
    );
    expect(badge({ trialEndsAt: new Date(NOW.getTime() + 60_000) })).toContain(
      "Trial ends today",
    );
  });

  it("says an ended trial has ended, however long ago", () => {
    for (const ago of [60_000, 90 * DAY]) {
      const markup = badge({
        hasFullAccess: false,
        trialEndsAt: new Date(NOW.getTime() - ago),
      });
      expect(markup).toContain("Trial ended, read only · Turn it back on");
      expect(markup).toContain('href="/settings?tab=billing"');
      expect(markup).not.toContain("Trial ends today");
      expect(markup).not.toContain("Activate account");
    }
  });
});
