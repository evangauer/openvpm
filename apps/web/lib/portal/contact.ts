/** Only link unambiguous telephone numbers; never concatenate an extension. */
export function portalClinicPhoneHref(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const match = value.trim().match(/^(\+?[\d().\s-]+?)(?:\s*(?:ext\.?|extension|x|#)\s*(\d{1,8}))?$/i);
  if (!match) return null;
  const number = match[1]!.replace(/[().\s-]/g, "");
  if (!/^\+?\d{5,15}$/.test(number)) return null;
  return `tel:${number}${match[2] ? `;ext=${match[2]}` : ""}`;
}
