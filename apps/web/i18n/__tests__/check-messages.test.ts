import { describe, expect, it } from "vitest";
import { checkMessages } from "../check-messages";

const en = {
  auth: { signIn: { submit: "Sign in", wait: "Wait {count} minutes" } },
};

describe("checkMessages", () => {
  it("accepts a partial translation and counts what it has", () => {
    const { problems, coverage } = checkMessages({
      en: { auth: en },
      it: { auth: { auth: { signIn: { submit: "Accedi", wait: "" } } } },
    });
    expect(problems).toEqual([]);
    expect(coverage).toContainEqual({ language: "it", translated: 1, total: 2 });
    expect(coverage).toContainEqual({
      language: "es-419",
      translated: 0,
      total: 2,
    });
  });

  it.each([
    [
      "a text English does not have",
      { auth: { signIn: { sumbit: "Accedi" } } },
      "it/auth: auth.signIn.sumbit is not in en/auth.",
    ],
    [
      "a different placeholder",
      { auth: { signIn: { wait: "Attendi {minuti} minuti" } } },
      "it/auth: auth.signIn.wait must use {count} like the English text. It has {minuti}.",
    ],
    [
      "a text that cannot be read",
      { auth: { signIn: { wait: "Attendi {count, plural, one {" } } },
      "it/auth: auth.signIn.wait is not valid.",
    ],
  ])("reports %s", (_name, it, problem) => {
    const { problems } = checkMessages({ en: { auth: en }, it: { auth: it } });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(problem);
  });

  it("reports an unknown language and a group kept in two files", () => {
    expect(checkMessages({ en: { auth: en }, xx: {} }).problems).toEqual([
      "xx: add this language to i18n/config.ts.",
    ]);
    expect(checkMessages({ en: { auth: en, other: en } }).problems).toEqual([
      'en/other: "auth" is already in en/auth. Give each group one file.',
    ]);
  });

  it("compares placeholders inside plurals and tags", () => {
    const text =
      "{count, plural, one {<b>{name}</b> has # visit} other {<b>{name}</b> has # visits}}";
    const { problems } = checkMessages({
      en: { area: { group: { text } } },
      it: { area: { group: { text: text.replaceAll("<b>{name}</b>", "{name}") } } },
    });
    expect(problems).toEqual([
      "it/area: group.text must use {b}, {count}, {name} like the English text. It has {count}, {name}.",
    ]);
  });
});
