import { afterEach, describe, expect, it, vi } from "vitest";
import {
  externallyVisibleRequestOrigin,
  isSameOriginRequest,
} from "../request-origin";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("request origin validation", () => {
  it("uses Host and forwarded protocol across a reverse proxy", () => {
    const request = new Request("http://internal-next:3000/api/portal/session", {
      headers: {
        host: "portal.example.test",
        "x-forwarded-proto": "https",
        origin: "https://portal.example.test",
      },
    });

    expect(externallyVisibleRequestOrigin(request)).toBe(
      "https://portal.example.test",
    );
    expect(isSameOriginRequest(request)).toBe(true);
  });

  it("does not trust a spoofed forwarded host over Host", () => {
    const request = new Request("https://internal-next/api/portal/session", {
      headers: {
        host: "portal.example.test",
        "x-forwarded-host": "attacker.example",
        origin: "https://attacker.example",
      },
    });

    expect(externallyVisibleRequestOrigin(request)).toBe(
      "https://portal.example.test",
    );
    expect(isSameOriginRequest(request)).toBe(false);
  });

  it("accepts only the site's own address behind a proxy that hides HTTPS", () => {
    vi.stubEnv("NEXTAUTH_URL", "https://portal.example.test/");
    const from = (origin: string) =>
      new Request("http://internal-next:3000/api/portal/session", {
        headers: { host: "portal.example.test", origin },
      });

    expect(isSameOriginRequest(from("https://portal.example.test"))).toBe(true);
    expect(isSameOriginRequest(from("https://attacker.example"))).toBe(false);
    expect(isSameOriginRequest(from("null"))).toBe(false);

    vi.stubEnv("NEXTAUTH_URL", "");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    expect(isSameOriginRequest(from("https://portal.example.test"))).toBe(false);
  });

  it("allows requests without Origin for non-browser clients", () => {
    const request = new Request("https://portal.example.test/api/portal/session");
    expect(isSameOriginRequest(request)).toBe(true);
  });
});
