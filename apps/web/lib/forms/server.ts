import { createHash, randomInt } from "node:crypto";
import { formSlug } from "./answers";
import { FormSchema, type Form, type FormAnswers } from "./schema";

const LINK_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** `<form name>-<10 random characters>`: readable, and never guessable from another link. */
export function newFormLinkId(name: string): string {
  let suffix = "";
  for (let index = 0; index < 10; index++) suffix += LINK_ALPHABET[randomInt(LINK_ALPHABET.length)];
  return `${formSlug(name).slice(0, 40)}-${suffix}`;
}

/** JSON with object keys sorted, so the same answers always hash the same. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/** A fingerprint of one send: the same retry matches, a changed retry doesn't. */
export function formSubmissionDigest(input: { formId: string | null; revision: number; answers: FormAnswers }): string {
  return createHash("sha256").update(stableJson(input)).digest("hex");
}

/** A stored definition, re-checked on every read; null if it no longer validates. */
export function storedForm(definition: unknown): Form | null {
  const parsed = FormSchema.safeParse(definition);
  return parsed.success ? parsed.data : null;
}
