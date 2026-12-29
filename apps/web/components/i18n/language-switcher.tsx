"use client";

import { startTransition, useOptimistic } from "react";
import { languageChoices, LANGUAGES, type Language } from "@/i18n/config";
import { useLanguage } from "./language-provider";

const choices = languageChoices();

/** Shows nothing until there is a second language to offer. */
export function LanguageSwitcher() {
  const { language, chooseLanguage, text } = useLanguage();
  // Shows the new choice while its text is loading.
  const [selected, setSelected] = useOptimistic(language);

  if (choices.length < 2) return null;

  return (
    <label className="mt-6 flex items-center justify-center gap-2">
      <span className="text-sm text-muted-foreground">{text.language}</span>
      <select
        value={selected}
        onChange={(event) => {
          const next = event.target.value as Language;
          startTransition(() => {
            setSelected(next);
            chooseLanguage(next);
          });
        }}
        className="rounded-md border border-input bg-background px-2 py-1 text-sm text-foreground"
      >
        {choices.map((choice) => (
          <option key={choice} value={choice} lang={choice}>
            {LANGUAGES[choice].name}
          </option>
        ))}
      </select>
    </label>
  );
}
