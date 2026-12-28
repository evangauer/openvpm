import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlatformAdmin, platformAdminEmails } from "../platform-admin";

beforeEach(() => {
  vi.stubEnv("HOSTED_BILLING_ENABLED", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("platform admin allowlist", () => {
  it("normalizes configured operator emails", () => {
    vi.stubEnv(
      "PLATFORM_ADMIN_EMAILS",
      " ops@example.com, Lead@Example.com , ,"
    );

    expect(platformAdminEmails()).toEqual([
      "ops@example.com",
      "lead@example.com",
    ]);
  });

  it("trims and lowercases the caller email before checking access", () => {
    vi.stubEnv("PLATFORM_ADMIN_EMAILS", "ops@example.com");

    expect(isPlatformAdmin({ email: " OPS@example.com " })).toBe(true);
  });

  it("does not match blank or missing callers", () => {
    vi.stubEnv("PLATFORM_ADMIN_EMAILS", "ops@example.com");

    expect(isPlatformAdmin({ email: "   " })).toBe(false);
    expect(isPlatformAdmin({ email: null })).toBe(false);
    expect(isPlatformAdmin({})).toBe(false);
    expect(isPlatformAdmin(null)).toBe(false);
    expect(isPlatformAdmin(undefined)).toBe(false);
  });

  it("grants nobody access while the list is empty", () => {
    vi.stubEnv("PLATFORM_ADMIN_EMAILS", " , ");

    expect(
      isPlatformAdmin({ email: "ops@example.com", emailVerifiedAt: new Date() })
    ).toBe(false);
    expect(isPlatformAdmin({ email: "" })).toBe(false);
  });
});

describe("platform admin access on the hosted service", () => {
  beforeEach(() => {
    vi.stubEnv("PLATFORM_ADMIN_EMAILS", "ops@example.com");
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
  });

  it("refuses a listed address until its owner confirms it", () => {
    expect(isPlatformAdmin({ email: "ops@example.com" })).toBe(false);
    expect(
      isPlatformAdmin({ email: "ops@example.com", emailVerifiedAt: null })
    ).toBe(false);
  });

  it("allows a listed address once it is confirmed", () => {
    expect(
      isPlatformAdmin({
        email: "ops@example.com",
        emailVerifiedAt: new Date("2026-09-01T12:00:00Z"),
      })
    ).toBe(true);
    expect(
      isPlatformAdmin({
        email: "ops@example.com",
        emailVerifiedAt: "2026-09-01T12:00:00.000Z",
      })
    ).toBe(true);
  });

  it("does not let a confirmed address in unless it is listed", () => {
    expect(
      isPlatformAdmin({
        email: "clinic@example.com",
        emailVerifiedAt: new Date("2026-09-01T12:00:00Z"),
      })
    ).toBe(false);
  });
});
