/**
 * Why something failed, safe to log. A failed query's own message repeats every
 * value it was given, email addresses included; the database's reason doesn't.
 */
export function errorReason(error: unknown): string {
  const reason =
    error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return reason instanceof Error ? reason.message : String(reason);
}
