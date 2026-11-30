import { describe, expect, it } from "vitest";
import { safeAuthNextPath, workspaceToolNextPath, loginNextPath, signupCheckoutReturnPath } from "../auth-redirect";

describe("safeAuthNextPath", () => {
  it("preserves an internal billing destination", () => {
    expect(
      safeAuthNextPath("/settings?tab=billing", "/post-login"),
    ).toBe("/settings?tab=billing");
  });

  it.each([
    "https://evil.example/path",
    "//evil.example/path",
    "/\\evil.example/path",
    "/login?next=/settings",
    "/register",
    "/verify-email?token=secret",
    "/start?next=/login",
  ])("rejects unsafe or looping destination %s", (value) => {
    expect(safeAuthNextPath(value, "/post-login")).toBe("/post-login");
  });
});

describe("tool destination across clinic boundaries", () => {
  it.each(["/scribe", "/tools/discharge-instructions", "/agent"])("keeps the tool %s without record context", path => {
    expect(workspaceToolNextPath(`${path}?patientId=private&token=secret#visit`)).toBe(path);
    expect(new URL(signupCheckoutReturnPath("success", path), "https://app.test").searchParams.get("next")).toBe(path);
  });
  it.each(["/patients/private-id", "/records/visit", "/portal/private-token", "/login", "/start", "//evil.test/scribe", "https://evil.test/scribe"])("drops unsafe or record destination %s", value => {
    expect(workspaceToolNextPath(value)).toBeUndefined();
    expect(signupCheckoutReturnPath("success", value)).toBe("/login?checkout=success");
  });
  it("prioritizes cancelled checkout recovery while successful checkout returns to the tool", () => {
    expect(loginNextPath("/scribe", "cancelled")).toBe("/settings?tab=billing");
    expect(loginNextPath("/scribe", "success")).toBe("/scribe");
    expect(loginNextPath("//evil.test", "success")).toBe("/post-login");
  });
  it("keeps the invoice composer and only the supported booking tab", () => {
    expect(workspaceToolNextPath("/billing/new?clientId=private")).toBe("/billing/new");
    expect(workspaceToolNextPath("/settings?tab=booking&token=private")).toBe("/settings?tab=booking");
    expect(workspaceToolNextPath("/settings?tab=private")).toBe("/settings");
  });
});
