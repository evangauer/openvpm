import type { Language, Translation } from "./config";

export type MessageTree = { [key: string]: string | MessageTree };

/** The interface text of one area of the app. */
export type Catalog<Text extends MessageTree = MessageTree> = {
  english: Text;
  load(language: Translation): Promise<Text>;
};

export function isMessageTree(value: unknown): value is MessageTree {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The translation, with the English text wherever it has none. */
export function withEnglish<Text extends MessageTree>(
  english: Text,
  translation: MessageTree,
): Text {
  const messages: MessageTree = { ...english };
  for (const [key, translated] of Object.entries(translation)) {
    if (translated === "") continue;
    const source = english[key];
    messages[key] =
      isMessageTree(source) && isMessageTree(translated)
        ? withEnglish(source, translated)
        : translated;
  }
  return messages as Text;
}

/**
 * English comes with the page. `importMessages` gets a translation once someone
 * picks that language, so nobody downloads text they don't read.
 */
export function defineCatalog<Text extends MessageTree>(
  english: Text,
  importMessages: (language: Language) => Promise<{ default: MessageTree }>,
): Catalog<Text> {
  // React needs the same promise each time it asks.
  const loaded = new Map<Translation, Promise<Text>>();
  return {
    english,
    load(language) {
      let messages = loaded.get(language);
      if (!messages) {
        messages = importMessages(language).then(
          (file) => withEnglish(english, file.default),
          // Offline, or this area has no translation yet.
          () => english,
        );
        loaded.set(language, messages);
      }
      return messages;
    },
  };
}
