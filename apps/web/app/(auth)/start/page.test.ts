import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquisitionFromSearchParams } from "@/lib/acquisition";
import { inBuilderArm } from "@/lib/build/catalog";
import { usesClinicBuilder } from "@/lib/registration-entry";

vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("@/components/build/build-flow", () => ({ BuildFlow: () => null }));
vi.mock("../register/register-form", () => ({ default: () => null }));

const { default: StartPage } = await import("./page");
const { default: RegisterPage } = await import("../register/page");

const visitors = Array.from(
  { length: 40 },
  (_, i) => `b85f9426-5b40-45e3-93a5-${String(i).padStart(12, "0")}`,
);

function share(percent: number) {
  vi.stubEnv("HOSTED_BUILDER_PERCENT", String(percent));
}

/** Follow redirects like a browser, from a link to the signup it opens. */
async function open(link: string, storedVisitor = visitors[0]!) {
  let url = new URL(link, "https://app.example.test");
  for (let hops = 0; hops < 5; hops += 1) {
    const page = url.pathname === "/start" ? StartPage : RegisterPage;
    const query: Record<string, string[]> = {};
    for (const key of url.searchParams.keys()) {
      query[key] = url.searchParams.getAll(key);
    }
    try {
      await page({ searchParams: Promise.resolve(query) });
    } catch (error) {
      const target = (error as Error).message.replace(/^redirect:/, "");
      if (target === (error as Error).message) throw error;
      url = new URL(target, url);
      continue;
    }
    if (url.pathname === "/start") return { signup: "builder", url, hops };
    // The register page can only see the URL. The form then checks the
    // visitor id this browser has stored.
    const funnelId =
      acquisitionFromSearchParams(url.searchParams)?.funnelId ?? storedVisitor;
    if (
      !usesClinicBuilder({
        cardRequired: process.env.HOSTED_NO_CARD_TRIAL !== "true",
        builderPercent: Number(process.env.HOSTED_BUILDER_PERCENT),
        funnelId,
      })
    ) {
      return { signup: "standard", url, hops };
    }
    url.searchParams.set("funnel_id", funnelId);
    url = new URL(`/start${url.search}`, url);
  }
  throw new Error(`Redirect loop from ${link}`);
}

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
  it("applies the rollout share to direct links as well as /register", async () => {
    share(0);
    expect((await open("/start")).signup).toBe("standard");
    expect((await open("/register")).signup).toBe("standard");
    share(100);
    expect(await open("/start")).toMatchObject({ signup: "builder", hops: 0 });
    expect((await open("/register")).signup).toBe("builder");
  });

  it("gives a visitor the same signup from either link, without looping", async () => {
    share(50);
    const opened = new Set<string>();
    for (const id of visitors) {
      const expected = inBuilderArm(id, 50) ? "builder" : "standard";
      opened.add(expected);
      for (const path of ["/start", "/register"]) {
        // With the id in the link, and with it only in the browser.
        expect((await open(`${path}?funnel_id=${id}`)).signup).toBe(expected);
        expect((await open(path, id)).signup).toBe(expected);
      }
    }
    expect(opened).toEqual(new Set(["builder", "standard"]));
  });

  it("keeps where the visitor came from", async () => {
    share(0);
    const query = `?source=nav&utm_medium=organic&tag=a&tag=b&funnel_id=${visitors[1]}`;
    const { url } = await open(`/start${query}`);
    expect(url.pathname + url.search).toBe(`/register${query}`);
  });

  it("reopens a saved build in the builder whatever the share is", async () => {
    share(0);
    expect((await open("/start?resume=saved-build-token")).signup).toBe("builder");
  });

  it("leaves the builder available when trials need no card", async () => {
    vi.stubEnv("HOSTED_NO_CARD_TRIAL", "true");
    share(0);
    expect((await open("/start")).signup).toBe("builder");
    expect((await open("/register")).signup).toBe("standard");
  });

  it("keeps self-hosted clinics on standard signup", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "false");
    share(100);
    await expect(
      StartPage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow("redirect:/register");
  });
});
