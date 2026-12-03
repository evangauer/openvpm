/**
 * Where a clinic arrives after Stripe Checkout, and what it says about the
 * return. Only these fixed values travel in the URL, so a crafted link can't
 * smuggle anything else through the sign-in landing.
 */

export const CHECKOUT_RESULTS = ["success", "cancelled"] as const;
export type CheckoutResult = (typeof CHECKOUT_RESULTS)[number];

/** Which Checkout the clinic came back from. */
export const CHECKOUT_SOURCES = ["signup", "settings", "setup", "preview"] as const;
export type CheckoutSource = (typeof CHECKOUT_SOURCES)[number];

export interface CheckoutReturn {
  result: CheckoutResult;
  from: CheckoutSource;
}

type ParamReader =
  | Pick<URLSearchParams, "get">
  | Record<string, string | string[] | undefined>;

function read(params: ParamReader, name: string): string | undefined {
  if (typeof (params as URLSearchParams).get === "function") {
    return (params as URLSearchParams).get(name) ?? undefined;
  }
  const value = (params as Record<string, string | string[] | undefined>)[
    name
  ];
  return Array.isArray(value) ? value[0] : value;
}

/** The validated Checkout return in these params, or null when there is none. */
export function checkoutReturnFrom(
  params: ParamReader | null | undefined,
): CheckoutReturn | null {
  if (!params) return null;
  const result = read(params, "checkout");
  if (!CHECKOUT_RESULTS.includes(result as CheckoutResult)) return null;
  const from = read(params, "from");
  return {
    result: result as CheckoutResult,
    from: CHECKOUT_SOURCES.includes(from as CheckoutSource)
      ? (from as CheckoutSource)
      : // In-app Checkout from guided setup returns with `setup=resume`.
        read(params, "setup") === "resume"
        ? "setup"
        : "settings",
  };
}

/** Carry a Checkout return onto an in-app path. */
export function withCheckoutReturn(
  path: string,
  checkoutReturn: CheckoutReturn | null,
): string {
  if (!checkoutReturn) return path;
  const url = new URL(path, "https://app.openvpm.invalid");
  url.searchParams.set("checkout", checkoutReturn.result);
  url.searchParams.set("from", checkoutReturn.from);
  return `${url.pathname}${url.search}${url.hash}`;
}
