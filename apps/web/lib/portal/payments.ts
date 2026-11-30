import { isSafeCheckoutRedirectUrl } from "@/lib/checkout-redirect";

export type PortalPaymentStatus = "success" | "cancelled";

export interface PortalPaymentBanner {
  kind: "success" | "info";
  message: string;
}

// Checkout's return URL does not prove capture: the webhook may still be
// processing, or may cancel the authorization after the invoice changes.
const checkoutReturnMessage =
  "You returned from checkout. Confirmed payments and current balances are shown below. Processing may take a moment.";
const selectedInvoiceCheckoutReturnMessage =
  "You returned from checkout. Review the selected invoice below for confirmed payments and its current balance. Processing may take a moment.";

export function buildPortalPaymentReturnUrl(input: {
  origin: string;
  status: PortalPaymentStatus;
  invoiceId?: string;
}): string {
  const origin = input.origin.replace(/\/$/, "");
  const params = new URLSearchParams({ payment: input.status });
  if (input.invoiceId) {
    params.set("invoice", input.invoiceId);
  }
  return `${origin}/portal/invoices?${params.toString()}`;
}

export function buildInvoicePaymentReturnUrl(input: {
  origin: string;
  token: string;
  status: PortalPaymentStatus;
}): string {
  const origin = input.origin.replace(/\/$/, "");
  const params = new URLSearchParams({ payment: input.status });
  return `${origin}/pay/${encodeURIComponent(input.token)}?${params.toString()}`;
}

export function portalPaymentBanner(
  status: string | null,
  invoiceId?: string | null,
): PortalPaymentBanner | null {
  if (status === "success") {
    return {
      kind: "info",
      message: invoiceId
        ? selectedInvoiceCheckoutReturnMessage
        : checkoutReturnMessage,
    };
  }
  if (status === "cancelled") {
    return {
      kind: "info",
      message: "Checkout was canceled. Review your current invoice balance below before trying again.",
    };
  }
  return null;
}

export function isSafePortalCheckoutRedirectUrl(
  value: unknown,
): value is string {
  return isSafeCheckoutRedirectUrl(value);
}
