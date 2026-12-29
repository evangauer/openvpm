import jsPDF, { type jsPDFOptions } from "jspdf";

/**
 * No PDF font has every character. jsPDF's built-in fonts only have those of
 * Windows-1252: English and Western European letters and common punctuation.
 * They print anything else as two unrelated characters, so "BUN ≤ 30" came out
 * as `BUN "d 30`, "⅓ tablet" as `!S tablet` and a yen price as "ÿå1,200". An
 * embedded font has more letters, and jsPDF leaves out what it lacks.
 *
 * These PDFs go to owners and other clinics, so such characters are written out
 * instead. One without a clear equivalent becomes "?" and is never left out: a
 * gap could change what a record says.
 */
type FontLacks = (text: string) => boolean;

const builtInFontLacks: FontLacks = (text) =>
  /[^\t\n\r\x20-\x7e\xa0-\xff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/u.test(text);

/** Whether the font in use lacks any character of a text. */
function currentFontLacks(doc: jsPDF): FontLacks {
  const font = doc.getFont();
  if (font.isStandardFont) return builtInFontLacks;
  return (text) =>
    Array.from(text).some((char) => {
      const code = char.codePointAt(0)!;
      if (char === "\n" || char === "\r") return false;
      // jsPDF cannot print above U+FFFF, where most emoji are.
      return code > 0xffff || !font.metadata.characterToGlyph(code);
    });
}

/** Zero-width characters, direction marks and the like, often from pasted text. */
const INVISIBLE =
  /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Variation_Selector}\p{Emoji_Modifier}]/gu;

const SUPERSCRIPTS = /[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+/gu;
const FRACTIONS = /(\d?)([\u2150-\u215e])/gu;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const GREEK = /\p{Script=Greek}/u;

const SYMBOLS: Record<string, string> = {
  // The gap jsPDF prints for a tab in a built-in font.
  "\t": " ".repeat(8),
  "≥": ">=",
  "≤": "<=",
  "≈": "~",
  "−": "-",
  "‐": "-",
  "‑": "-",
  "‒": "-",
  "―": "—",
  "⁄": "/",
  "∕": "/",
  "⋅": "·",
  "′": "'",
  "″": '"',
  "ʼ": "’",
  "ʻ": "‘",
  "●": "•",
  "▪": "•",
  "■": "•",
  "◦": "•",
  "☐": "[ ]",
  "☑": "[x]",
  // Word's own checked box.
  "☒": "[x]",
  "⚠": "(!)",
  // The Greek letter. The micro sign prints.
  "μ": "µ",
  // Letters that have no separate accent to drop.
  "ł": "l",
  "Ł": "L",
  "đ": "d",
  "Đ": "D",
  "ı": "i",
};

/** Kept apart from the letters and digits next to them. */
const WORDS: Record<string, string> = {
  "≠": "not =",
  "→": "->",
  "⇒": "->",
  "←": "<-",
  "↔": "<->",
  "↑": "(up)",
  "↓": "(down)",
  "✓": "(yes)",
  "✔": "(yes)",
  "✅": "(yes)",
  "✗": "(no)",
  "✘": "(no)",
  "❌": "(no)",
  "√": "(check)",
  // Not the Greek letter, but the same key on a Mac.
  "∆": "delta",
  "♀": "female",
  "♂": "male",
  "℞": "Rx",
  "₴": "UAH",
};

const GREEK_LETTERS: Record<string, string> = {
  α: "alpha",
  β: "beta",
  γ: "gamma",
  δ: "delta",
  Δ: "delta",
  ω: "omega",
};

function writeSuperscript(run: string, lacks: FontLacks): string {
  // ¹, ² and ³ print, so "m²" stays. "10⁶" must not become "106".
  if (!lacks(run)) return run;
  const plain = run.normalize("NFKC").replace(/−/g, "-");
  return /\d/.test(plain) ? `^${plain}` : plain;
}

function writeCharacter(char: string, lacks: FontLacks): string {
  const symbol = SYMBOLS[char];
  if (symbol !== undefined) return symbol;
  // "₂" is a 2, "㎎" is mg, "￥" is ¥, and a thin space is a space.
  const compatible = char.normalize("NFKC");
  if (!lacks(compatible)) return compatible;
  // "ș" is still readable as "s".
  const withoutAccents = char.normalize("NFD").replace(/\p{M}/gu, "");
  return lacks(withoutAccents) ? "?" : withoutAccents;
}

/** Rewrite text so the PDF font prints what it says. */
export function pdfText(
  value: string,
  lacks: FontLacks = builtInFontLacks,
): string {
  const text = value.normalize("NFC");
  if (!lacks(text)) return text;

  const chars = Array.from(
    text
      // Line breaks as Word and some web pages write them.
      .replace(/[\v\f\u2028\u2029]/g, "\n")
      .replace(INVISIBLE, "")
      .replace(SUPERSCRIPTS, (run) => writeSuperscript(run, lacks))
      // "1⅓" is one and a third, not 11/3.
      .replace(
        FRACTIONS,
        (match, before: string, fraction: string) =>
          lacks(fraction)
            ? `${before && `${before} `}${fraction.normalize("NFKC").replace("⁄", "/")}`
            : match,
      ),
  );

  let out = "";
  chars.forEach((char, index) => {
    if (!lacks(char)) {
      out += char;
      return;
    }
    const previous = chars[index - 1] ?? "";
    const next = chars[index + 1] ?? "";
    // "β-lactam" becomes "beta-lactam". A Greek word is not spelled out.
    const word =
      WORDS[char] ??
      (GREEK.test(previous) || GREEK.test(next)
        ? undefined
        : GREEK_LETTERS[char]);
    if (word === undefined) {
      out += writeCharacter(char, lacks);
      return;
    }
    if (LETTER_OR_DIGIT.test(out.slice(-1))) out += " ";
    out += word;
    if (LETTER_OR_DIGIT.test(next)) out += " ";
  });
  return out;
}

/**
 * A jsPDF document that writes, measures and wraps text through `pdfText`, for
 * the built-in fonts and for one added with `addFont`.
 */
export function createPdf(options?: jsPDFOptions): jsPDF {
  const doc = new jsPDF(options);
  const printable = (value: string) => pdfText(value, currentFontLacks(doc));
  const text = doc.text.bind(doc);
  const splitTextToSize = doc.splitTextToSize.bind(doc);
  const getTextWidth = doc.getTextWidth.bind(doc);

  doc.text = (value, ...rest) =>
    text(Array.isArray(value) ? value.map(printable) : printable(value), ...rest);
  doc.splitTextToSize = (value: string, ...rest) =>
    splitTextToSize(printable(value), ...rest);
  doc.getTextWidth = (value) => getTextWidth(printable(value));
  return doc;
}
