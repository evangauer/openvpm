import { DEFAULT_LANGUAGE, languageChoices, type Language } from "./config";

// Not a cookie: only the browser reads it, and Safari forgets a cookie set by
// a page after a week.
const KEY = "openvpm:language";

/** The language picked in this browser, if it is still offered, or English. */
export function savedLanguage(): Language {
  try {
    const saved = window.localStorage.getItem(KEY);
    return (
      languageChoices().find((language) => language === saved) ??
      DEFAULT_LANGUAGE
    );
  } catch {
    // Storage is blocked.
    return DEFAULT_LANGUAGE;
  }
}

export function saveLanguage(language: Language): void {
  try {
    window.localStorage.setItem(KEY, language);
  } catch {
    // Storage is blocked. The choice lasts until the page is closed.
  }
}
