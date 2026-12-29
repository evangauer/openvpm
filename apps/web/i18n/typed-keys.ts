import { useTranslations } from "use-intl";

/** Checked by `pnpm type-check`: a misspelled text key must not compile. */
export function typedKeys(): void {
  const signIn = useTranslations("auth.signIn");
  signIn("submit");
  signIn("rateLimitedMinutes", { count: 2 });
  // @ts-expect-error There is no such key.
  signIn("missingKey");
  // @ts-expect-error There is no such group.
  useTranslations("auth.missingGroup");
}
