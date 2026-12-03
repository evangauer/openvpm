/** Only staff workspace pages and inert view selectors can round-trip through Checkout. */
const DASHBOARD_PATH =
  /^\/(?:agent|billing|care-reminders|clients|controlled-substances|encounters|forms|inbox|inventory|lab-reports|lab-results|migration-archive|patients|recalls|records|reports|schedule|scribe|settings|whiteboard)(?:\/[a-zA-Z0-9_-]+)*\/?$/;
const VIEW_QUERY =
  /^(?:tab|view|date|patientId|clientId|appointmentId)=[a-zA-Z0-9_-]{1,80}$/;

export function isCheckoutReturnPath(value: string): boolean {
  if (value.length > 512 || /[^a-zA-Z0-9_/?=&-]/.test(value)) return false;
  const [path, query, extra] = value.split("?");
  if (extra !== undefined || !(path === "/" || DASHBOARD_PATH.test(path!)))
    return false;
  return (
    query === undefined ||
    query.split("&").every((pair) => VIEW_QUERY.test(pair))
  );
}

export function workspaceCheckoutReturn(path: string, search: string): string {
  if (!isCheckoutReturnPath(path)) return "settings";
  const query = search
    .slice(1)
    .split("&")
    .filter((pair) => VIEW_QUERY.test(pair))
    .join("&");
  const candidate = query ? `${path}?${query}` : path;
  return isCheckoutReturnPath(candidate) ? candidate : path;
}
