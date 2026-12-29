"use client";

import * as React from "react";
import {
  defineCatalog,
  type Catalog,
  type MessageTree,
} from "@/i18n/catalog";
import { DEFAULT_LANGUAGE, type Language } from "@/i18n/config";
import { savedLanguage, saveLanguage } from "@/i18n/saved-language";
import english from "@/messages/en/root.json";

const root = defineCatalog(
  english,
  (language) => import(`../../messages/${language}/root.json`),
);

const LanguageContext = React.createContext<{
  language: Language;
  /** Switches the whole page, and remembers the choice in this browser. */
  chooseLanguage: (language: Language) => void;
  text: typeof english;
}>({ language: DEFAULT_LANGUAGE, chooseLanguage: () => {}, text: english });

export function useLanguage() {
  return React.useContext(LanguageContext);
}

/** One of the few plain texts that every page needs, such as the error page. */
export function RootText({ id }: { id: keyof typeof english }) {
  return useLanguage().text[id];
}

export function useCatalog<Text extends MessageTree>(
  catalog: Catalog<Text>,
  language: Language,
): Text {
  return language === DEFAULT_LANGUAGE
    ? catalog.english
    : React.use(catalog.load(language));
}

/**
 * Pages are built once, in English, and are the same for everyone. That keeps
 * them fast, so the language must never be read from the request. The browser
 * switches to the saved language after the page has loaded.
 *
 * The switch is a transition: the page stays as it is until every translation
 * it needs is there, and then changes at once.
 *
 * This is part of every page, so it does without `use-intl`. Pages with
 * translated text get that from `AreaMessages`.
 */
export function LanguageProvider({ children }: { children: React.ReactNode }) {
  const [language, setLanguage] = React.useState<Language>(DEFAULT_LANGUAGE);
  const text = useCatalog(root, language);

  React.useEffect(() => {
    React.startTransition(() => setLanguage(savedLanguage()));
  }, []);

  React.useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  const value = React.useMemo(
    () => ({
      language,
      chooseLanguage(next: Language) {
        saveLanguage(next);
        React.startTransition(() => setLanguage(next));
      },
      text,
    }),
    [language, text],
  );

  return (
    <LanguageContext.Provider value={value}>
      {children}
    </LanguageContext.Provider>
  );
}
