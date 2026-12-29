"use client";

import { Suspense, useState } from "react";
import { signIn } from "next-auth/react";
import { useTranslations } from "use-intl";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import {
  AUTH_EMAIL_MAX_LENGTH,
  isAuthEmailLengthValid,
} from "@/lib/auth-input-policy";
import { AUTH_PASSWORD_MAX_LENGTH } from "@/lib/auth-password-policy";
import { PawMark } from "@/components/brand/paw-mark";
import { DemoLogin } from "@/components/demo/demo-login";
import { LanguageSwitcher } from "@/components/i18n/language-switcher";
import { signInErrorMessage, type SignInFailure } from "@/i18n/sign-in-error";
import { isValidEmail } from "@/lib/utils";
import { safeAuthNextPath } from "@/lib/auth-redirect";
import { checkoutReturnFrom } from "@/lib/checkout-return";

const DEMO_MODE = process.env.NEXT_PUBLIC_DEMO_MODE?.trim() === "true";

function checkoutResultInNext(next: string | null): string | null {
  if (!next?.startsWith("/")) return null;
  try {
    return (
      checkoutReturnFrom(new URL(next, "https://app.openvpm.invalid").searchParams)
        ?.result ?? null
    );
  } catch {
    return null;
  }
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-surface">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
        </div>
      }
    >
      {DEMO_MODE ? <DemoLogin /> : <PracticeLogin />}
    </Suspense>
  );
}

function PracticeLogin() {
  const t = useTranslations("auth.signIn");
  const router = useRouter();
  const searchParams = useSearchParams();
  // Stripe returns signups to /post-login; a signed-out browser arrives here
  // with that return inside `next`.
  const checkoutState =
    searchParams.get("checkout") ?? checkoutResultInNext(searchParams.get("next"));
  const nextPath = safeAuthNextPath(
    searchParams.get("next"),
    checkoutState === "cancelled" ? "/settings?tab=billing" : "/post-login",
  );
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [failure, setFailure] = useState<SignInFailure | null>(null);
  const [loading, setLoading] = useState(false);
  const passwordMeetsPolicy =
    password.length > 0 && password.length <= AUTH_PASSWORD_MAX_LENGTH;
  const canSubmit =
    isAuthEmailLengthValid(email) && isValidEmail(email) && passwordMeetsPolicy;
  const errorMessage = failure ? signInErrorMessage(failure, t) : "";

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!canSubmit || loading) return;
    setFailure(null);
    setLoading(true);
    try {
      const result = await signIn("credentials", {
        email: email.trim().toLowerCase(),
        password,
        redirect: false,
      });
      if (result?.error) {
        setFailure({ kind: "credentials", error: result.error });
      } else if (result?.ok) {
        router.push(nextPath);
        router.refresh();
      } else {
        setFailure({ kind: "unavailable" });
      }
    } catch {
      setFailure({ kind: "unavailable" });
    } finally {
      setLoading(false);
    }
  }

  return (
    <main
      id="main-content"
      className="flex min-h-screen items-center justify-center bg-surface p-4"
    >
      <div className="w-full max-w-md rounded-lg border border-border bg-card p-8">
        <div className="mb-6 text-center">
          <span className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <PawMark className="h-6 w-6" />
          </span>
          <h1 className="font-heading text-2xl font-bold text-foreground">
            OpenVPM
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        {/* Checkout status stays in English until billing copy is extracted. */}
        {(checkoutState === "success" || checkoutState === "cancelled") && (
          <div
            role="status"
            className="mb-6 rounded-md border border-primary/20 bg-primary/5 p-4 text-sm leading-6"
          >
            {checkoutState === "success"
              ? "Checkout completed. Sign in to open your clinic workspace. Your billing status updates after Stripe confirms checkout."
              : "Your account is saved, but your subscription has not started. Sign in to resume secure checkout in Plan & Billing. No subscription charge was made."}
          </div>
        )}
        <form onSubmit={handleSubmit} className="space-y-4">
          {errorMessage && (
            <div
              role="alert"
              className="rounded-md border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
            >
              {errorMessage}
            </div>
          )}
          <div>
            <label
              htmlFor="email"
              className="mb-1.5 block text-sm font-medium text-foreground"
            >
              {t("email")}
            </label>
            <input
              id="email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
              maxLength={AUTH_EMAIL_MAX_LENGTH}
              className="min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              placeholder={t("emailPlaceholder")}
              autoComplete="email"
            />
          </div>
          <div>
            <label
              htmlFor="password"
              className="mb-1.5 block text-sm font-medium text-foreground"
            >
              {t("password")}
            </label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
              maxLength={AUTH_PASSWORD_MAX_LENGTH}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              placeholder={t("passwordPlaceholder")}
              autoComplete="current-password"
            />
          </div>
          <button
            type="submit"
            disabled={!canSubmit || loading}
            className="min-h-11 w-full rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
          >
            {loading ? t("submitting") : t("submit")}
          </button>
        </form>
        <p className="mt-4 text-center text-sm text-muted-foreground">
          <Link
            href="/forgot-password"
            className="text-primary hover:underline"
          >
            {t("forgotPassword")}
          </Link>
        </p>
        <p className="mt-2 text-center text-sm text-muted-foreground">
          {t("noAccount")}{" "}
          <Link
            href={
              nextPath === "/post-login"
                ? "/register"
                : `/register?next=${encodeURIComponent(nextPath)}`
            }
            className="text-primary hover:underline"
          >
            {t("register")}
          </Link>
        </p>
        <LanguageSwitcher />
      </div>
    </main>
  );
}
