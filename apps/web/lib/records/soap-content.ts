/**
 * Formatting that an editor, import or API client can save in a note. Notes are
 * also typed as plain text, where "PCV <normal, WBC >normal" is not a tag, and
 * an export can cut a note off in the middle of a tag. What isn't clearly
 * formatting counts as text: a bit of code in a note is better than a lost result.
 * Postgres reads the same patterns to search notes: use only syntax both
 * understand, and give every text just one way to match.
 */
const NAME = "[a-z][a-z0-9:._-]*";
/**
 * Space in a tag, and any text in it without the given signs. Neither can hold a
 * blank line: a tag that runs into one was cut off, and what follows is other text.
 * Only Office puts one in a tag itself, when it describes a picture.
 */
const SPACE = "(?:[ \\t\\r\\f]+(?:\\n[ \\t\\r\\f]*)?|\\n[ \\t\\r\\f]*)";
const textWithout = (signs: string) =>
  `[^${signs}\\n]*(?:\\n[ \\t\\r\\f]*(?:\\n[ \\t\\r\\f]*(?:Description automatically|AI-generated)|[^${signs} \\t\\r\\f\\n])[^${signs}\\n]*)*(?:\\n[ \\t\\r\\f]*)?`;
const REST_OF_TAG = `${textWithout("<>")}>`;

/** Comments, styles and scripts: what they hold was never part of the note. */
export const HTML_CODE_PATTERN = [
  // Also "<!--[if !supportLists]-->", which a browser leaves before each bullet of a Word list.
  "<!--(?:-?>|(?!-?>|\\[if[^<>]*\\]>)[^-<\\n]*(?:(?:-(?!-!?>)|<(?!!--)|\\n(?![ \\t\\r\\f]*\\n))[^-<\\n]*)*--!?>)",
  // Word's own comments are long and easily cut off, so a later arrow "-->" can't end them.
  "<!--\\[if[^<>]*\\]>(?:[ \\t\\r\\n\\f]*(?:<!--(?: ?--)?|--)>|(?![ \\t\\r\\n\\f]*-->)[^<]*(?:<(?!!--|!\\[endif\\]--)[^<]*)*<!\\[endif\\]--!?>)",
  `<(?:script|style)(?=[ \\t\\r\\n\\f>])${REST_OF_TAG}[^<]*(?:<(?!/?(?:script|style))[^<]*)*</(?:script|style)${SPACE}?>`,
  `<(?:!doctype|!\\[(?:end)?if|\\?xml)${REST_OF_TAG}`,
].join("|");
/** Takes the place of that code, so that a tag cut off just before it still ends there. */
export const REMOVED_CODE = "<!---->";

/** Nobody types these, so they are tags even in a note without a single end tag. */
const LONE_TAGS =
  "br|div|em|font|h[1-6]|hr|img|input|li|meta|ol|p|span|tbody|td|th|thead|ul|wbr";
/** Some of these are things people type, as in "recheck in <time>" or "blood type <B>". */
const PAIRED_TAGS =
  "a|abbr|acronym|address|applet|area|article|aside|audio|b|base|basefont|bdi|bdo|big|blink|blockquote|body|button|canvas|caption|center|cite|code|col|colgroup|data|datalist|dd|del|details|dfn|dialog|dir|dl|dt|embed|fieldset|figcaption|figure|footer|form|frame|frameset|google-sheets-html-origin|head|header|hgroup|html|i|iframe|image|ins|kbd|label|legend|link|listing|main|map|mark|marquee|menu|meter|nav|nobr|noembed|noframes|noscript|object|optgroup|option|output|param|picture|pre|progress|q|rb|rp|rt|rtc|ruby|s|samp|script|search|section|select|slot|small|source|strike|strong|style|sub|summary|sup|svg|table|template|textarea|tfoot|time|title|tr|track|tt|u|var|video|xml|xmp|(?:[movwx]|st[0-9]|u[0-9]):[a-z]+";

const ATTRIBUTE = `[^ \\t\\r\\n\\f"'<>=/]+${SPACE}?=`;
const BARE_ATTRIBUTE =
  "(?:border|checked|compact|contenteditable|controls|disabled|download|hidden|multiple|noshade|nowrap|open|readonly|required|reversed|selected|x:num|x:str|_?[a-z]+[-_][a-z0-9:._-]*)";
const TAG_END = `${SPACE}?(?:/${SPACE}?)?>`;
/** What follows the name of a tag that is written the way HTML asks for. */
const properAttributes = (notInQuotes: string) =>
  `(?:${SPACE}(?:${ATTRIBUTE}${SPACE}?(?:"${textWithout(`"${notInQuotes}`)}"|'${textWithout(`'${notInQuotes}`)}'|[^ \\t\\r\\n\\f"'<>]+)|${BARE_ATTRIBUTE}))*${TAG_END}`;
/** What can follow it otherwise: from the first value on, anything up to ">". */
const BARE_ATTRIBUTES = `(?:${SPACE}${BARE_ATTRIBUTE})*`;
const FROM_FIRST_VALUE = `${SPACE}${ATTRIBUTE}${REST_OF_TAG}`;

const END_TAG = `</${NAME}${SPACE}?>`;
export const HTML_TAG_PATTERN = [
  REMOVED_CODE,
  END_TAG,
  // A quoted value can hold ">". With one, any name will do.
  `<${NAME}(?=[^<>]*=${SPACE}?["'])${properAttributes("<")}`,
  `<(?:${LONE_TAGS})${BARE_ATTRIBUTES}(?:${FROM_FIRST_VALUE}|${TAG_END})`,
  `<(?:${PAIRED_TAGS})${BARE_ATTRIBUTES}(?:${FROM_FIRST_VALUE}|${TAG_END}(?=.*?</[a-z]))`,
].join("|");

/** Text next to tidy tags, with signs that can't start a tag, as in "BUN <30, ALT >100". */
const TIDY_TEXT = "(?:[^<]|<[^a-z/<])*";
const TIDY_ATTRIBUTES = properAttributes("<>");
/**
 * A whole note in which every "<" before a name belongs to a proper tag, such as
 * one from our editor. TIDY_TAG_PATTERN finds the same tags in it as the pattern
 * above, which takes Postgres 50 times as long.
 */
export const TIDY_NOTE_PATTERN = `^${TIDY_TEXT}(?:(?:(?:<(?:${LONE_TAGS}|${PAIRED_TAGS})${TIDY_ATTRIBUTES}|${END_TAG})${TIDY_TEXT})*${END_TAG}${TIDY_TEXT})?(?:<(?:${LONE_TAGS})${TIDY_ATTRIBUTES}${TIDY_TEXT})*$`;
export const TIDY_TAG_PATTERN = `</?[a-z][^<>]*>|${REMOVED_CODE}`;

const HTML_CODE_RE = new RegExp(HTML_CODE_PATTERN, "gi");
const HTML_TAG_RE = new RegExp(HTML_TAG_PATTERN, "gis");
const HTML_TAG_OR_SIGN_RE = new RegExp(
  `(${HTML_TAG_PATTERN})|[<>]|&(?!#?[a-z0-9]+;)`,
  "gis",
);
const PROPER_TAG_RE = new RegExp(`^<${NAME}${properAttributes("<")}$`, "i");
/** What HTML reads differently from typed text; "&para" alone is already "¶". */
const TYPED_SIGN_RE =
  /[<>]|&(?!(?:amp|apos|gt|lt|nbsp|quot|#\d+|#x[a-f0-9]+);)/gi;
const SIGN_AS_HTML: Record<string, string> = {
  "<": "&lt;",
  ">": "&gt;",
  "&": "&amp;",
};
const WHITESPACE_RE = /\s+/g;

export const SOAP_SECTION_MAX_LENGTH = 10000;

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

/** Old Windows pages wrote "5–10 mg" as "5&#150;10 mg"; every browser reads 128 to 159 this way. */
const WINDOWS_CHARACTERS =
  "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";

function decodeEntity(entity: string): string {
  const value = entity.slice(1, -1).toLowerCase();
  if (!value.startsWith("#")) return HTML_ENTITIES[value] ?? " ";
  const codePoint = value.startsWith("#x")
    ? Number.parseInt(value.slice(2), 16)
    : Number.parseInt(value.slice(1), 10);
  if (codePoint >= 128 && codePoint < 160) return WINDOWS_CHARACTERS[codePoint - 128]!;
  return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : " ";
}

const decodeEntities = (text: string) =>
  text.replace(/&(?:amp|apos|gt|lt|nbsp|quot|#\d+|#x[a-f0-9]+);/gi, decodeEntity);

/** A section without its formatting, keeping the line breaks it was typed with. */
export function soapVisibleText(value: string | null | undefined): string {
  return decodeEntities(
    (value ?? "").replace(HTML_CODE_RE, REMOVED_CODE).replace(HTML_TAG_RE, " "),
  ).trim();
}

export function soapSectionText(value: string | null | undefined): string {
  return soapVisibleText(value).replace(WHITESPACE_RE, " ");
}

/** Tags the editor shows, or leaves out without moving the text around them. */
const EDITOR_TAGS = new Set(
  "a abbr acronym b bdi bdo big blockquote br cite code data del dfn div em font h1 h2 h3 h4 h5 h6 hr i ins kbd label li mark nobr ol p pre q s samp small span strike strong sub sup time tt u ul var wbr".split(
    " ",
  ),
);
/** Tags whose text has a line of its own. */
const LINE_TAGS = new Set(
  "address article aside caption center dd dt figcaption footer header legend option section summary title tr".split(
    " ",
  ),
);

/**
 * The editor would join two table cells ("T4" and "2.1" to "T42.1") and drop a
 * title with its text. Everything it can't show becomes a line or a space.
 * It would also take the text after a missing quote for an attribute, so only a
 * proper tag keeps its attributes.
 */
function editorTag(tag: string): string {
  const [start = "", end, name = ""] = /^<(\/?)([a-z][^ \t\r\n\f/>]*)/i.exec(tag) ?? [];
  if (EDITOR_TAGS.has(name.toLowerCase())) {
    return end || PROPER_TAG_RE.test(tag) ? tag : `${start}>`;
  }
  if (LINE_TAGS.has(name.toLowerCase())) return `<${end}div>`;
  return " ";
}

/** One at a time, as another attribute's text can hold "href=" as well. */
const ATTRIBUTE_RE =
  /([^ \t\r\n\f"'<>/=]+)(?:[ \t\r\n\f]*=[ \t\r\n\f]*(?:"([^"]*)"|'([^']*)'|([^ \t\r\n\f"'<>]+)))?/g;

function linkTarget(linkTag: string): string {
  for (const [, name, inDouble, inSingle, bare] of linkTag.slice(2).matchAll(ATTRIBUTE_RE)) {
    if (name!.toLowerCase() === "href") {
      return decodeEntities(inDouble ?? inSingle ?? bare ?? "").trim();
    }
  }
  return "";
}

/**
 * The address behind a link such as "Handout", to follow its name as text. Our
 * editor has no links, so saving the note would lose it. Most links are typed
 * addresses, which already say where they go.
 */
function addressBehind(linkTag: string, name: string): string {
  const target = linkTarget(linkTag);
  const [, person] = /^(?:mailto|tel|sms):([^?]*)/i.exec(target) ?? [];
  const isPhone = /^(?:tel|sms):/i.test(target);
  const address =
    person ?? (/^(?:(?:https?|ftp|file):)?\/\/./i.test(target) ? target : "");
  const essence = (text: string) =>
    isPhone ? text.replace(/\D/g, "") : text.replace(/\s/g, "").toLowerCase();
  // A name can leave out how the address starts, or a phone number's country.
  const said = isPhone
    ? essence(address).slice(-10)
    : essence(address).replace(/^(?:[a-z]+:)?\/\/|\/$/g, "");
  return essence(name).includes(said)
    ? ""
    : ` (${address.replace(/[<>&]/g, (sign) => SIGN_AS_HTML[sign]!)})`;
}

/**
 * A saved section for the rich-text editor, which reads its input as HTML.
 * Text typed as plain text would lose "<normal, WBC >" and its line breaks.
 */
export function soapSectionHtml(value: string | null | undefined): string {
  const text = (value ?? "").trim();
  const note = text.replace(HTML_CODE_RE, REMOVED_CODE);
  if (note.search(HTML_TAG_RE) >= 0) {
    let link: { tag: string; nameAt: number } | undefined;
    // The next link ends one that has no end tag, and so does the note.
    const endLink = (at: number) => {
      const address = link
        ? addressBehind(link.tag, soapSectionText(note.slice(link.nameAt, at)))
        : "";
      link = undefined;
      return address;
    };
    const html = note.replace(
      HTML_TAG_OR_SIGN_RE,
      (match, tag: string | undefined, at: number) => {
        if (!tag) return SIGN_AS_HTML[match]!;
        if (!/^<\/?a[ \t\r\n\f>]/i.test(tag)) return editorTag(tag);
        const address = endLink(at);
        if (tag[1] === "/") return address + editorTag(tag);
        link = { tag, nameAt: at + tag.length };
        return (address && `${address} `) + editorTag(tag);
      },
    );
    return (
      (html + endLink(note.length))
        // The editor drops a line break between two tags, and joins their text.
        .replace(/>\r?\n\s*</g, "> <")
        .replace(/<div>\s+/g, "<div>")
    );
  }
  return text
    .replace(TYPED_SIGN_RE, (sign) => SIGN_AS_HTML[sign]!)
    .split(/(?:\r?\n){2,}/)
    .filter(Boolean)
    .map((paragraph) => `<p>${paragraph.replace(/\r?\n/g, "<br>")}</p>`)
    .join("");
}

const SECTION_NAMES = {
  subjective: "Subjective",
  objective: "Objective",
  assessment: "Assessment",
  plan: "Plan",
} as const;

/** Says which sections are too long to save. Formatting counts toward the limit. */
export function soapLengthMessage(sections: {
  [K in keyof typeof SECTION_NAMES]?: string | null;
}): string | null {
  const messages = Object.entries(SECTION_NAMES).flatMap(([key, name]) => {
    const length = sections[key as keyof typeof SECTION_NAMES]?.length ?? 0;
    const over = length - SOAP_SECTION_MAX_LENGTH;
    if (over <= 0) return [];
    const characters = over === 1 ? "character" : "characters";
    return `${name} is ${over.toLocaleString("en-US")} ${characters} too long to save.`;
  });
  return messages.join(" ") || null;
}

export function normalizeSoapSection(
  value: string | null | undefined
): string | undefined {
  if (!soapSectionText(value)) {
    return undefined;
  }
  return value?.trim();
}

export function hasSoapContent(sections: {
  subjective?: string | null;
  objective?: string | null;
  assessment?: string | null;
  plan?: string | null;
}): boolean {
  return [
    sections.subjective,
    sections.objective,
    sections.assessment,
    sections.plan,
  ].some((section) => Boolean(normalizeSoapSection(section)));
}
