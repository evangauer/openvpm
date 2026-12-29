import type auth from "@/messages/en/auth.json";
import type { Language } from "./config";

/** Makes a misspelled text key a type error. Join the English files of all areas with `&`. */
declare module "use-intl" {
  interface AppConfig {
    Locale: Language;
    Messages: typeof auth;
  }
}
