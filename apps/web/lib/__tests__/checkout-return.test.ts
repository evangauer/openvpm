import { describe, expect, it } from "vitest";
import { checkoutReturnFrom, withCheckoutReturn } from "@/lib/checkout-return";

describe("checkout return", () => {
  it("reads a signup return from URL params or page props", () => {
    expect(
      checkoutReturnFrom(new URLSearchParams("checkout=success&from=signup")),
    ).toEqual({ result: "success", from: "signup" });
    expect(checkoutReturnFrom({ checkout: ["cancelled"], from: "signup" })).toEqual({
      result: "cancelled",
      from: "signup",
    });
  });

  it("treats an unknown source as the in-app billing page", () => {
    expect(
      checkoutReturnFrom(new URLSearchParams("checkout=success&from=elsewhere")),
    ).toEqual({ result: "success", from: "settings" });
  });

  it("recognizes a return to the page a preview clinic started from", () => {
    expect(
      checkoutReturnFrom(new URLSearchParams("view=week&checkout=success&from=preview")),
    ).toEqual({ result: "success", from: "preview" });
  });

  it("recognizes a return to guided setup", () => {
    expect(
      checkoutReturnFrom(new URLSearchParams("setup=resume&checkout=success")),
    ).toEqual({ result: "success", from: "setup" });
  });

  it("ignores anything that is not a known Checkout result", () => {
    expect(checkoutReturnFrom(new URLSearchParams("checkout=done"))).toBeNull();
    expect(checkoutReturnFrom(new URLSearchParams(""))).toBeNull();
    expect(checkoutReturnFrom(null)).toBeNull();
  });

  it("carries the return onto an in-app path without dropping its query", () => {
    expect(
      withCheckoutReturn("/settings?tab=billing", {
        result: "success",
        from: "signup",
      }),
    ).toBe("/settings?tab=billing&checkout=success&from=signup");
    expect(withCheckoutReturn("/", null)).toBe("/");
  });
});
