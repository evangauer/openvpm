import { toast } from "sonner";
import { fetchWithClientTimeout } from "@/lib/client-fetch";
import {
  announceSignOut,
  leaveSignedInPage,
  unsavedChangesInAnyTab,
} from "@/lib/signed-in-page";

const BODY_LIMIT_MS = 5_000;

/** The limit on a request ends with the headers, and the rest can still stall. */
function readJson<T>(response: Response): Promise<T> {
  return Promise.race([
    response.json() as Promise<T>,
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error("No answer")), BODY_LIMIT_MS);
    }),
  ]);
}

/**
 * Asks next-auth to end the session; false when it didn't. next-auth's own
 * signOut() leaves the page either way, and lands on a bare confirmation
 * screen, still signed in, when it couldn't get a token first.
 */
async function endStaffSession(): Promise<boolean> {
  const tokenResponse = await fetchWithClientTimeout("/api/auth/csrf");
  if (!tokenResponse.ok) return false;
  const { csrfToken } = await readJson<{ csrfToken: string }>(tokenResponse);
  const response = await fetchWithClientTimeout("/api/auth/signout", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrfToken, callbackUrl: "/login", json: "true" }),
  });
  if (
    !response.ok ||
    !response.headers.get("content-type")?.includes("application/json")
  ) {
    return false;
  }
  // The browser dropped the session when the headers came, so without the rest
  // of the answer the person is signed out all the same.
  const answer = await readJson<{ url?: string }>(response).catch(() => null);
  return !answer?.url?.includes("csrf=true");
}

let signingOut = false;

/** Ends the staff session and takes records off the screen in every tab. */
export async function signOutStaff(): Promise<void> {
  if (signingOut) return;
  signingOut = true;
  try {
    if (
      (await unsavedChangesInAnyTab("staff")) &&
      !window.confirm(
        "Some changes aren't saved, here or in another tab. Sign out and lose them?",
      )
    ) {
      return;
    }

    const notice = toast.loading("Signing out…");
    if (await endStaffSession().catch(() => false)) {
      announceSignOut("staff");
      leaveSignedInPage(() => window.location.assign("/login"));
    } else {
      toast.error(
        "You're still signed in. Check your connection and try again.",
        { id: notice },
      );
    }
  } finally {
    signingOut = false;
  }
}
