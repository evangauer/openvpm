import { createTranslator } from "use-intl";
import messages from "@/messages/en/auth.json";
import { signInErrorMessage } from "../sign-in-error";

const t = createTranslator({
  locale: "en",
  messages,
  namespace: "auth.signIn",
});

/** What the sign-in page says in English for an error from the server. */
export function englishSignInError(error: string | undefined): string {
  return signInErrorMessage({ kind: "credentials", error }, t);
}
