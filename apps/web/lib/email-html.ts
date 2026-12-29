/**
 * Building blocks for the hand-written emails in `@/lib/email`.
 *
 * Names in those emails are typed by people we may know nothing about: anyone
 * can sign up, and anyone can ask for a visit on a clinic's booking page. So
 * text is escaped here, once, for every template, and markup has its own type:
 * a plain string can't be passed off as part of an email.
 */
export class EmailHtml {
  constructor(private readonly markup: string) {}

  toString(): string {
    return this.markup;
  }
}

type EmailValue =
  | string
  | number
  | EmailHtml
  | EmailHtml[]
  | false
  | null
  | undefined;

function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function render(value: EmailValue): string {
  if (value === false || value === null || value === undefined) return "";
  if (value instanceof EmailHtml) return value.toString();
  if (Array.isArray(value)) return value.map(render).join("");
  return escapeText(String(value));
}

/** Markup with every inserted value escaped, except other `emailHtml`. */
export function emailHtml(
  strings: TemplateStringsArray,
  ...values: EmailValue[]
): EmailHtml {
  return new EmailHtml(
    strings.reduce(
      (markup, part, index) => markup + render(values[index - 1]) + part,
    ),
  );
}

const MAILABLE_NAME_MAX_LENGTH = 80;
// Mail programs turn addresses and phone numbers into links, even in plain
// text, so a name that contains one could send the reader anywhere.
const CONTAINS_ADDRESS =
  /:\/\/|www\.|@|[^\s.][.。]\p{L}{2}|(?:\d{1,3}\.){3}\d/iu;
const IN_A_NUMBER = "[\\s().+/\\p{Pd}]*";
const CONTAINS_PHONE = new RegExp(`\\p{Nd}(?:${IN_A_NUMBER}\\p{Nd}){6}`, "u");
const DAY = "(?:0?[1-9]|[12]\\d|3[01])";
/** 2026-12-28, 12/28/2026 or 28.12.26, unless a number goes on before or after it. */
const DATE = new RegExp(
  `(?<!\\p{Nd}${IN_A_NUMBER})(?:(?:19|20)\\d\\d([-./])${DAY}\\1${DAY}|${DAY}([-./])${DAY}\\2(?:19|20)?\\d\\d)(?!${IN_A_NUMBER}\\p{Nd})`,
  "gu",
);
/** The dot in "St.Mary's" or "J.R.Smith", which is no address with a space. */
const SHORTENED_WORD = /(?<![\p{L}\p{N}])(\p{Lu}\p{L}{0,2}\.)(?=\p{Lu})/gu;
/** Written inside emoji and in scripts such as Persian, but never seen. */
const JOINERS = /[\u200c\u200d]/g;
const SPACE_OR_INVISIBLE = /(?:(?![\u200c\u200d])[\s\p{Cc}\p{Cf}])+/gu;

/** The name as a mail program reads it when it looks for links. */
function asRead(name: string): string {
  return name.normalize("NFKC").replace(JOINERS, "");
}

/**
 * A typed name as it may appear in an email to someone who might not know who
 * typed it, or `fallback` when it isn't just a name.
 */
export function mailableName(
  value: string | null | undefined,
  fallback: string,
): string {
  let name = (value ?? "").replace(SPACE_OR_INVISIBLE, " ").trim();
  if (CONTAINS_ADDRESS.test(asRead(name))) {
    name = name.replace(SHORTENED_WORD, "$1 ");
  }
  const read = asRead(name);
  if (
    !read ||
    name.length > MAILABLE_NAME_MAX_LENGTH ||
    CONTAINS_ADDRESS.test(read) ||
    CONTAINS_PHONE.test(read.replace(DATE, ""))
  ) {
    return fallback;
  }
  return name;
}
