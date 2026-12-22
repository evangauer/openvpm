import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("@/components/build/build-flow", () => ({ BuildFlow: () => null }));
vi.mock("../register/register-form", () => ({ default: () => null }));

const { default: StartPage } = await import("./page");
const { default: RegisterPage } = await import("../register/page");

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
  vi.stubEnv("HOSTED_NO_CARD_TRIAL", "false");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("choosing a signup", () => {
  it.each(["0", "50", "100"])("uses one form with legacy rollout %s", async (share) => {
    vi.stubEnv("HOSTED_BUILDER_PERCENT", share);
    const funnel_id = "b85f9426-5b40-45e3-93a5-5bae6d5c3029";
    await expect(StartPage({
      searchParams: Promise.resolve({ source: "nav", tag: ["a", "b"], funnel_id }),
    })).rejects.toThrow(`redirect:/register?source=nav&tag=a&tag=b&funnel_id=${funnel_id}`);
    expect(await RegisterPage()).toBeTruthy();
    expect(await StartPage({ searchParams: Promise.resolve({ resume: "saved" }) })).toBeTruthy();
  });

  it("also simplifies card-free trials", async () => {
    vi.stubEnv("HOSTED_NO_CARD_TRIAL", "true");
    await expect(StartPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("redirect:/register");
  });

  it("keeps self-hosted clinics on standard signup", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "false");
    await expect(
      StartPage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow("redirect:/register");
  });
});
