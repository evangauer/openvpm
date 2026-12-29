import { mailableName } from "@/lib/email-html";

/**
 * Signup never asks for a name, so an account starts with one made from the
 * email address: "jane.smith@clinic.com" becomes "Jane Smith".
 */
export function nameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? "";
  const words = local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1));
  return words.join(" ") || "Practice Owner";
}

const TITLE = /^(dr|doctor|mr|mrs|ms|mx|miss|prof|professor)\.?$/i;
const LETTERS_AFTER_NAME =
  /^(d\.?v\.?m|v\.?m\.?d|bvsc|bvms|bvetmed|mrcvs|ph\.?d|cvt|rvt|lvt|cvpm)\.?$/i;

/**
 * What to call someone in a personal email: "Sam", or "Dr. Rivera" when the
 * name has a title. Null means "Hi there", which is also the answer for a name
 * made from the address, because "Hi Info" and "Hi Frontdesk" are worse, and
 * for a name with a web address or phone number in it.
 */
export function greetingName(
  name: string | null | undefined,
  email: string,
): string | null {
  const given = name?.trim();
  if (!given || given === nameFromEmail(email)) return null;
  const [first, ...rest] = given
    .split(",")[0]!
    .split(/\s+/)
    .filter((word) => word && !LETTERS_AFTER_NAME.test(word));
  if (!first) return null;
  const surname = rest.at(-1);
  const greeting = !TITLE.test(first)
    ? first
    : surname
      ? `${first} ${surname}`
      : null;
  return greeting && greeting.length <= 40
    ? mailableName(greeting, "") || null
    : null;
}
