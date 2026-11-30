const AUTH_ROUTES = ["/login", "/register", "/verify-email", "/start"];

const WORKSPACE_TOOLS = new Set([
  "/scribe", "/tools/discharge-instructions", "/agent", "/schedule",
  "/whiteboard", "/patients", "/clients", "/lab-results", "/records",
  "/billing", "/billing/new", "/inbox", "/inventory", "/reports", "/settings",
]);

/** A new clinic/demo can open the tool, never another workspace's record or token. */
export function workspaceToolNextPath(value: string | null | undefined): string | undefined {
  const safe = safeAuthNextPath(value, "/");
  const parsed = new URL(safe, "https://app.openvpm.invalid");
  const path = parsed.pathname;
  // This tab selects the booking tool itself; arbitrary query values and all
  // patient, encounter, account and capability context are still discarded.
  if (path === "/settings" && parsed.searchParams.get("tab") === "booking") return "/settings?tab=booking";
  return WORKSPACE_TOOLS.has(path) ? path : undefined;
}

/** Billing recovery takes precedence over a requested tool after cancelled checkout. */
export function loginNextPath(value: string | null | undefined, checkout: string | null): string {
  return checkout === "cancelled" ? "/settings?tab=billing" : safeAuthNextPath(value, "/post-login");
}

export function signupCheckoutReturnPath(state: "success" | "cancelled", next?: string): string {
  const params = new URLSearchParams({ checkout: state });
  const tool = workspaceToolNextPath(next);
  if (tool) params.set("next", tool);
  return `/login?${params.toString()}`;
}

/** Keep post-auth redirects same-origin and out of authentication loops. */
export function safeAuthNextPath(
  value: string | null | undefined,
  fallback: string,
): string {
  if (
    !value ||
    value.length > 2_048 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    /[\\\r\n]/.test(value)
  ) {
    return fallback;
  }

  try {
    const base = "https://app.openvpm.invalid";
    const parsed = new URL(value, base);
    if (parsed.origin !== base) return fallback;
    if (AUTH_ROUTES.some((route) => parsed.pathname.startsWith(route))) {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}
