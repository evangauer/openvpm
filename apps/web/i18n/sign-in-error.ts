import type { useTranslations } from "use-intl";
import { loginRetryAfterSeconds } from "@/lib/login-error-message";

export type SignInFailure =
  | { kind: "credentials"; error: string | null | undefined }
  | { kind: "unavailable" };

/** What the sign-in page says when signing in fails. */
export function signInErrorMessage(
  failure: SignInFailure,
  t: ReturnType<typeof useTranslations<"auth.signIn">>,
): string {
  if (failure.kind === "unavailable") return t("unavailable");

  const retryAfter = loginRetryAfterSeconds(failure.error);
  if (retryAfter === null) return t("invalid");

  const minutes = Math.max(1, Math.ceil(retryAfter / 60));
  return minutes <= 60
    ? t("rateLimitedMinutes", { count: minutes })
    : t("rateLimitedHours", { count: Math.ceil(minutes / 60) });
}
