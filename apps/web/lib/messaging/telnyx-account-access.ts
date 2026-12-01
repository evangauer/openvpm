import { envValue } from "./env";
import { fetchTelnyx } from "./telnyx-http";

/** Check the deployed key without returning or logging account inventory. */
export async function checkTelnyxAccountAccess() {
  const key = envValue("TELNYX_API_KEY");
  if (!key) return "missing_key";

  try {
    const response = await fetchTelnyx(
      "https://api.telnyx.com/v2/phone_numbers?page%5Bsize%5D=1",
      {
        method: "GET",
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
        cache: "no-store",
        redirect: "error",
      },
    );
    // Only the status and content type are needed. Discard the response body.
    void response.body?.cancel().catch(() => {});
    if (response.status === 401) return "invalid_key";
    if (response.status === 403) return "permission_denied";
    if (response.status === 429) return "rate_limited";
    if (
      response.status === 200 &&
      response.headers.get("content-type")?.includes("application/json")
    ) {
      return "connected";
    }
    return "provider_error";
  } catch {
    return "unreachable";
  }
}
