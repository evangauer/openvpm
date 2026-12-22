/** Amounts and dates in billing emails to clinics. */

export function billingMoney(
  cents: number | null | undefined,
  currency: string | null | undefined,
): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: (currency ?? "usd").toUpperCase(),
  }).format((cents ?? 0) / 100);
}

export function billingDate(date: Date, timeZone?: string | null): string {
  const options: Intl.DateTimeFormatOptions = {
    timeZone: timeZone?.trim() || "UTC",
    month: "long",
    day: "numeric",
    year: "numeric",
  };
  try {
    return date.toLocaleDateString("en-US", options);
  } catch {
    // An unrecognized stored time zone must not stop a billing email.
    return date.toLocaleDateString("en-US", { ...options, timeZone: "UTC" });
  }
}
