/**
 * Languages of the interface, each under the name its speakers use. This does
 * not select a country, currency or date format. Those follow the clinic's
 * region in `lib/locale`.
 *
 * Clinics are offered a language once it is `reviewed`: a native speaker has
 * read all of it, and it covers the screens a clinic uses every day.
 */
export const LANGUAGES = {
  en: { name: "English", reviewed: true },
  uk: { name: "Українська", reviewed: false },
  "es-419": { name: "Español (Latinoamérica)", reviewed: false },
  it: { name: "Italiano", reviewed: false },
} as const;

export type Language = keyof typeof LANGUAGES;

/** Every page is built in English, and English fills gaps in a translation. */
export const DEFAULT_LANGUAGE = "en" satisfies Language;

export type Translation = Exclude<Language, typeof DEFAULT_LANGUAGE>;

export function isLanguage(value: string): value is Language {
  return Object.keys(LANGUAGES).includes(value);
}

/** Drafts can be picked during development, where they are written. */
export function languageChoices(
  showDrafts = process.env.NODE_ENV === "development",
): Language[] {
  return (Object.keys(LANGUAGES) as Language[]).filter(
    (language) => showDrafts || LANGUAGES[language].reviewed,
  );
}
