import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommunityInvite } from "@/components/onboarding/community-invite";
import { UnlistedCountryNote } from "@/components/onboarding/unlisted-country-note";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("community invitations", () => {
  it("opens the same blank form from setup, settings and unsupported countries", () => {
    vi.stubGlobal("React", React);
    vi.stubEnv("NEXT_PUBLIC_DEMO_MODE", "false");
    const setup = renderToStaticMarkup(
      createElement(CommunityInvite, { dismissible: true }),
    );
    const settings = renderToStaticMarkup(createElement(CommunityInvite, {}));
    const unlisted = renderToStaticMarkup(
      createElement(UnlistedCountryNote, {}),
    );
    for (const markup of [setup, settings, unlisted]) {
      expect(markup).toContain('href="https://app.openvpm.com/community"');
      expect(markup).toContain('rel="noopener noreferrer"');
      expect(markup).not.toContain("<form");
    }
    expect(setup).toContain('type="button"');
    expect(setup).toContain(">Skip</button>");
    expect(unlisted).toContain("Hosted workspaces are not available");
  });

  it("hides setup and settings invitations on the public demo", () => {
    vi.stubEnv("NEXT_PUBLIC_DEMO_MODE", "true");
    expect(renderToStaticMarkup(createElement(CommunityInvite, {}))).toBe("");
  });
});
