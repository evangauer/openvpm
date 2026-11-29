/**
 * Count the carrier segments an outbound SMS body is sent as, the unit texting
 * is billed in. Matches how carriers and providers split messages:
 *
 * - GSM-7 when every character is in the GSM 03.38 alphabet: 160 septets in a
 *   single segment, 153 per segment once the message is split. Characters in
 *   the extension table (e.g. € [ ] { } ^ ~ | \) take two septets, and that
 *   pair is never split across segments.
 * - UCS-2 otherwise (any emoji, curly quote, or other character outside
 *   GSM-7): 70 UTF-16 code units in a single segment, 67 per segment once
 *   split. A surrogate pair (most emoji) is never split across segments.
 *
 * Count the final body as sent, including the clinic name and opt-out footer.
 */

const GSM7_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
  "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM7_EXTENDED = "\f^{}\\[~]|€";

const GSM7_BASIC_SET = new Set(Array.from(GSM7_BASIC));
const GSM7_EXTENDED_SET = new Set(Array.from(GSM7_EXTENDED));

export const GSM7_SINGLE_SEGMENT = 160;
export const GSM7_MULTI_SEGMENT = 153;
export const UCS2_SINGLE_SEGMENT = 70;
export const UCS2_MULTI_SEGMENT = 67;

export type SmsEncoding = "GSM-7" | "UCS-2";

export interface SmsSegmentCount {
  encoding: SmsEncoding;
  /** Septets (GSM-7) or UTF-16 code units (UCS-2) in the body. */
  units: number;
  segments: number;
}

/** Whether every character of `body` can be sent in GSM-7. */
export function isGsm7(body: string): boolean {
  for (const char of body) {
    if (!GSM7_BASIC_SET.has(char) && !GSM7_EXTENDED_SET.has(char)) return false;
  }
  return true;
}

/** Pack per-character sizes into segments without splitting a character. */
function packSegments(sizes: number[], single: number, multi: number): number {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total === 0) return 0;
  if (total <= single) return 1;
  let segments = 1;
  let used = 0;
  for (const size of sizes) {
    if (used + size > multi) {
      segments++;
      used = 0;
    }
    used += size;
  }
  return segments;
}

export function countSmsSegments(body: string): SmsSegmentCount {
  const chars = Array.from(body);
  if (isGsm7(body)) {
    const sizes = chars.map((char) => (GSM7_EXTENDED_SET.has(char) ? 2 : 1));
    return {
      encoding: "GSM-7",
      units: sizes.reduce((sum, size) => sum + size, 0),
      segments: packSegments(sizes, GSM7_SINGLE_SEGMENT, GSM7_MULTI_SEGMENT),
    };
  }
  // A code point outside the Basic Multilingual Plane is a surrogate pair.
  const sizes = chars.map((char) => char.length);
  return {
    encoding: "UCS-2",
    units: sizes.reduce((sum, size) => sum + size, 0),
    segments: packSegments(sizes, UCS2_SINGLE_SEGMENT, UCS2_MULTI_SEGMENT),
  };
}

/** Billable text segments for one outbound message (at least 1 if non-empty). */
export function smsSegmentsFor(body: string): number {
  return countSmsSegments(body).segments;
}
