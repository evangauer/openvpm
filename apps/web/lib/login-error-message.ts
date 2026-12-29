/**
 * Sign-in error codes shared by the credentials provider and the login page.
 * Client-safe: no server imports.
 */

const LOGIN_RATE_LIMITED_PREFIX = "LoginRateLimited:";

/** Error code thrown from `authorize`; NextAuth returns it to `signIn()` as `error`. */
export function loginRateLimitedErrorCode(retryAfterSeconds: number): string {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  return `${LOGIN_RATE_LIMITED_PREFIX}${seconds}`;
}

export function loginRetryAfterSeconds(error: string | null | undefined): number | null {
  if (!error?.startsWith(LOGIN_RATE_LIMITED_PREFIX)) return null;
  const seconds = Number(error.slice(LOGIN_RATE_LIMITED_PREFIX.length));
  return Number.isInteger(seconds) && seconds > 0 ? seconds : null;
}
