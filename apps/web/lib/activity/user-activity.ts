import { sql } from "drizzle-orm";
import type { Database } from "@openpims/db/client";
import { runAfterResponse } from "@/lib/after-response";
import { withTenant } from "@/lib/tenant-db";

/**
 * Coarse "last active" markers for staff users and their practice, used only
 * for weekly and monthly active counts. Writes happen after the response, at
 * most about once an hour per user, and never wait on a row lock.
 */
export const ACTIVITY_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
const MAX_TRACKED_USERS = 5_000;

const lastTouchByUser = new Map<string, number>();

/**
 * In-process throttle: true at most once per interval per user. A database
 * condition repeats the check, so several server processes still write at
 * most once an hour per row.
 */
export function shouldTouchActivity(
  userId: string,
  now: number = Date.now(),
): boolean {
  const previous = lastTouchByUser.get(userId);
  if (previous !== undefined && now - previous < ACTIVITY_TOUCH_INTERVAL_MS) {
    return false;
  }
  lastTouchByUser.delete(userId);
  lastTouchByUser.set(userId, now);
  if (lastTouchByUser.size > MAX_TRACKED_USERS) {
    // Oldest entries first (Map keeps insertion order).
    for (const key of lastTouchByUser.keys()) {
      lastTouchByUser.delete(key);
      if (lastTouchByUser.size <= MAX_TRACKED_USERS) break;
    }
  }
  return true;
}

export function resetActivityThrottleForTests(): void {
  lastTouchByUser.clear();
}

/**
 * Stamp `last_active_at` on the user and the practice when the stored value is
 * missing or older than an hour. `skip locked` means a row another
 * transaction is holding is simply left for the next request.
 */
export async function recordActivity(
  database: Database,
  input: { userId: string; practiceId: string },
): Promise<void> {
  await withTenant(database, input.practiceId, async (tx) => {
    await tx.execute(sql`
      update users set last_active_at = now()
      where id = (
        select id from users
        where id = ${input.userId}
          and practice_id = ${input.practiceId}
          and deleted_at is null
          and (last_active_at is null or last_active_at < now() - interval '1 hour')
        for update skip locked
      )
    `);
    await tx.execute(sql`
      update practices set last_active_at = now()
      where id = (
        select id from practices
        where id = ${input.practiceId}
          and deleted_at is null
          and (last_active_at is null or last_active_at < now() - interval '1 hour')
        for update skip locked
      )
    `);
  });
}

/** Called for every authenticated tRPC request; cheap when throttled. */
export function noteAuthenticatedActivity(
  database: Database,
  input: { userId: string; practiceId: string },
  now: number = Date.now(),
): void {
  if (!shouldTouchActivity(input.userId, now)) return;
  runAfterResponse("activity", () => recordActivity(database, input));
}
