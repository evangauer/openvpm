import { describe, expect, it } from "vitest";
import { loginRateLimitedErrorCode } from "@/lib/login-error-message";
import { englishSignInError } from "./english-sign-in-error";

describe("sign-in errors", () => {
  it.each([
    [1, "1 minute"],
    [60, "1 minute"],
    [61, "2 minutes"],
    [299.2, "5 minutes"],
    [60 * 60, "60 minutes"],
    [60 * 60 + 1, "2 hours"],
    [23 * 60 * 60 - 30, "23 hours"],
  ])("says when to try again after %d seconds", (seconds, wait) => {
    expect(englishSignInError(loginRateLimitedErrorCode(seconds))).toBe(
      `Too many sign-in attempts. Try again in ${wait}.`,
    );
  });

  it.each(["CredentialsSignin", "LoginRateLimited:abc", undefined])(
    "says that the email or password is wrong for %s",
    (error) => {
      expect(englishSignInError(error)).toBe("Invalid email or password");
    },
  );
});
