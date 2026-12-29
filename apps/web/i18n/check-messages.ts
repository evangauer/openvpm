import { IntlMessageFormat } from "intl-messageformat";
import { isMessageTree, type MessageTree } from "./catalog";
import { DEFAULT_LANGUAGE, isLanguage, LANGUAGES } from "./config";

/** Texts by language and area, as in `messages/<language>/<area>.json`. */
export type MessageFiles = Record<string, Record<string, MessageTree>>;

export type MessageCheck = {
  problems: string[];
  /** How many of the English texts each translation has. */
  coverage: { language: string; translated: number; total: number }[];
};

/**
 * Finds what would show up as wrong or missing text in the app. An untranslated
 * text is not a problem, because it shows in English.
 */
export function checkMessages(files: MessageFiles): MessageCheck {
  const problems: string[] = [];
  const english = files[DEFAULT_LANGUAGE] ?? {};

  const areaOfGroup = new Map<string, string>();
  for (const [area, tree] of Object.entries(english)) {
    for (const group of Object.keys(tree)) {
      const other = areaOfGroup.get(group);
      if (other) {
        problems.push(
          `en/${area}: "${group}" is already in en/${other}. Give each group one file.`,
        );
      }
      areaOfGroup.set(group, area);
    }
    for (const [key, text] of listTexts(tree)) {
      const { error } = parse(text, DEFAULT_LANGUAGE);
      if (error) problems.push(`en/${area}: ${key} is not valid. ${error}`);
    }
  }

  for (const folder of Object.keys(files)) {
    if (!isLanguage(folder)) {
      problems.push(`${folder}: add this language to i18n/config.ts.`);
    }
  }

  const coverage: MessageCheck["coverage"] = [];
  for (const language of Object.keys(LANGUAGES)) {
    if (language === DEFAULT_LANGUAGE) continue;
    let translated = 0;
    let total = 0;
    for (const tree of Object.values(english)) total += listTexts(tree).size;

    for (const [area, tree] of Object.entries(files[language] ?? {})) {
      const sources = listTexts(english[area] ?? {});
      for (const [key, text] of listTexts(tree)) {
        const source = sources.get(key);
        if (source === undefined) {
          problems.push(`${language}/${area}: ${key} is not in en/${area}.`);
          continue;
        }
        if (text === "") continue;
        translated += 1;

        const { names, error } = parse(text, language);
        if (error) {
          problems.push(`${language}/${area}: ${key} is not valid. ${error}`);
          continue;
        }
        const expected = parse(source, DEFAULT_LANGUAGE).names;
        if (names.join() !== expected.join()) {
          problems.push(
            `${language}/${area}: ${key} must use {${expected.join("}, {")}} like the English text. It has {${names.join("}, {")}}.`,
          );
        }
      }
    }
    coverage.push({ language, translated, total });
  }

  return { problems, coverage };
}

function listTexts(tree: MessageTree, prefix = ""): Map<string, string> {
  const texts = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    if (isMessageTree(value)) {
      for (const [path, text] of listTexts(value, `${prefix}${key}.`)) {
        texts.set(path, text);
      }
    } else {
      texts.set(prefix + key, value);
    }
  }
  return texts;
}

type MessagePart = {
  type: number;
  value?: string;
  children?: MessagePart[];
  options?: Record<string, { value: MessagePart[] }>;
};
/** Plain text and the "#" inside a plural. Every other part has a name. */
const UNNAMED_PARTS = [0, 7];

/** The names a text fills in, such as "count" in "{count} minutes". */
function parse(text: string, language: string) {
  const names = new Set<string>();
  const collect = (parts: MessagePart[]) => {
    for (const part of parts) {
      if (part.value && !UNNAMED_PARTS.includes(part.type)) names.add(part.value);
      if (part.children) collect(part.children);
      for (const option of Object.values(part.options ?? {})) {
        collect(option.value);
      }
    }
  };
  try {
    collect(new IntlMessageFormat(text, language).getAst() as MessagePart[]);
    return { names: [...names].sort(), error: undefined };
  } catch (error) {
    return { names: [], error: String(error) };
  }
}
