import {
  and,
  count,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  min,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  apiKeys,
  appointments,
  auditLog,
  clients,
  portalSessions,
  practices,
  users,
  webhooks,
} from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { generateCalendarFeedToken } from "@/lib/calendar/tokens";
import {
  PORTAL_ACCESS_TOKEN_TTL_MS,
  PORTAL_SESSION_ABSOLUTE_TTL_MS,
} from "@/lib/portal/tokens";

/**
 * What stays behind when someone's account is closed. The calendar link, API
 * keys and webhooks belong to the clinic, so on their own they keep working
 * for whoever copied or made them. The same goes for passwords an admin chose
 * for others. Booked visits keep their doctor until someone else takes them.
 */

type StaffAccessDb = Pick<Database, "select" | "insert" | "update">;

export interface SharedAccess {
  /** Who may have the clinic's calendar link. Empty when there is none. */
  calendarLinkHolders: string[];
  /** `madeBy` is null when the activity log doesn't say who made it. */
  keys: {
    id: string;
    name: string;
    lastUsedAt: Date | null;
    madeBy: string | null;
  }[];
  webhooks: { id: string; host: string; madeBy: string | null }[];
}

/** Someone else can take these. A visit under way stays with its doctor. */
export const canChangeDoctor = inArray(appointments.status, [
  "scheduled",
  "confirmed",
]);

/** Visits to come that someone else can take. */
export function stillBooked(practiceId: string) {
  return and(
    eq(appointments.practiceId, practiceId),
    isNull(appointments.deletedAt),
    canChangeDoctor,
    gte(appointments.endTime, sql`now()`),
  );
}

export async function visitsBookedWith(
  db: StaffAccessDb,
  practiceId: string,
  doctorId: string,
): Promise<{ count: number; next: Date | null }> {
  const [booked] = await db
    .select({ count: count(), next: min(appointments.startTime) })
    .from(appointments)
    .where(and(stillBooked(practiceId), eq(appointments.doctorId, doctorId)));
  return { count: booked?.count ?? 0, next: booked?.next ?? null };
}

/**
 * Everyone may have copied something, except who was invited and never came.
 * Having no sign-in on record proves nothing, because sign-ins weren't always
 * recorded. Someone can also skip the invitation by resetting their password.
 */
function mayHaveSignedIn(db: StaffAccessDb, practiceId: string) {
  const invitedEmail = sql`lower(trim(${auditLog.changes} ->> 'email'))`;
  return or(
    isNotNull(users.emailVerifiedAt),
    isNotNull(users.lastActiveAt),
    inArray(
      users.id,
      db
        .select({ id: auditLog.userId })
        .from(auditLog)
        .where(eq(auditLog.practiceId, practiceId)),
    ),
    notInArray(
      sql`lower(${users.email})`,
      db
        .select({ email: invitedEmail })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.practiceId, practiceId),
            eq(auditLog.entityType, "settings"),
            eq(auditLog.action, "inviteStaff"),
            isNotNull(invitedEmail),
          ),
        ),
    ),
  );
}

/** The address can carry a secret, so only its host is shown. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "an unknown address";
  }
}

/** Working keys and webhooks. The activity log knows who made them. */
async function keysAndWebhooks(
  db: StaffAccessDb,
  practiceId: string,
  theirs: (
    madeAt: typeof apiKeys.createdAt | typeof webhooks.createdAt,
  ) => SQL | undefined,
): Promise<Pick<SharedAccess, "keys" | "webhooks">> {
  const making = (
    entityType: "apiKeys" | "webhooks",
    id: typeof apiKeys.id | typeof webhooks.id,
  ) =>
    and(
      eq(auditLog.practiceId, practiceId),
      eq(auditLog.entityType, entityType),
      eq(auditLog.action, "create"),
      eq(auditLog.entityId, id),
    );
  const maker = and(
    eq(users.id, auditLog.userId),
    eq(users.practiceId, practiceId),
  );
  const keys = await db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      lastUsedAt: apiKeys.lastUsedAt,
      madeBy: users.name,
    })
    .from(apiKeys)
    .leftJoin(auditLog, making("apiKeys", apiKeys.id))
    .leftJoin(users, maker)
    .where(
      and(
        eq(apiKeys.practiceId, practiceId),
        isNull(apiKeys.deletedAt),
        theirs(apiKeys.createdAt),
      ),
    )
    .orderBy(desc(apiKeys.createdAt));
  const hooks = await db
    .select({ id: webhooks.id, url: webhooks.url, madeBy: users.name })
    .from(webhooks)
    .leftJoin(auditLog, making("webhooks", webhooks.id))
    .leftJoin(users, maker)
    .where(
      and(
        eq(webhooks.practiceId, practiceId),
        eq(webhooks.active, true),
        isNull(webhooks.deletedAt),
        theirs(webhooks.createdAt),
      ),
    )
    .orderBy(desc(webhooks.createdAt));
  return {
    keys,
    webhooks: hooks.map(({ url, ...hook }) => ({ ...hook, host: hostOf(url) })),
  };
}

/** What one person may keep when their account is closed. */
export async function accessHeldBy(
  db: StaffAccessDb,
  practiceId: string,
  person: { id: string; name: string; role: string },
): Promise<SharedAccess> {
  const [account] = await db
    .select({
      clinicHasLink: sql<boolean>`${practices.calendarFeedToken} is not null`,
    })
    .from(users)
    .innerJoin(practices, eq(practices.id, users.practiceId))
    .where(
      and(
        eq(users.id, person.id),
        eq(users.practiceId, practiceId),
        mayHaveSignedIn(db, practiceId),
      ),
    )
    .limit(1);
  if (!account) return { calendarLinkHolders: [], keys: [], webhooks: [] };
  return {
    calendarLinkHolders: account.clinicHasLink ? [person.name] : [],
    ...(await keysAndWebhooks(db, practiceId, () =>
      or(
        eq(auditLog.userId, person.id),
        // Only admins make these. One whose maker isn't on record is shown
        // for every admin who leaves rather than for nobody.
        person.role === "admin" ? isNull(auditLog.userId) : undefined,
      ),
    )),
  };
}

/** What people who already left may still have. */
export async function accessHeldByFormerStaff(
  db: StaffAccessDb,
  practiceId: string,
): Promise<SharedAccess> {
  // Turning the link on again keeps the first one. If the log doesn't say when
  // the link was made, everyone who ever left may have it.
  const linkMadeAt = db
    .select({
      at: sql`coalesce(
        max(${auditLog.createdAt}) filter (where ${auditLog.action} = 'rotateCalendarFeed'),
        min(${auditLog.createdAt}),
        '-infinity'
      )`,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.practiceId, practiceId),
        eq(auditLog.entityType, "appointments"),
        inArray(auditLog.action, ["enableCalendarFeed", "rotateCalendarFeed"]),
      ),
    );
  const holders = await db
    .select({ name: users.name })
    .from(users)
    .innerJoin(
      practices,
      and(
        eq(practices.id, users.practiceId),
        isNotNull(practices.calendarFeedToken),
      ),
    )
    .where(
      and(
        eq(users.practiceId, practiceId),
        gt(users.deletedAt, linkMadeAt),
        mayHaveSignedIn(db, practiceId),
      ),
    )
    .orderBy(desc(users.deletedAt));
  const formerAdmin = alias(users, "former_admin");
  return {
    calendarLinkHolders: holders.map(({ name }) => name),
    ...(await keysAndWebhooks(db, practiceId, (madeAt) =>
      or(
        isNotNull(users.deletedAt),
        // Nobody on record: any admin who left after it was made.
        and(
          isNull(auditLog.userId),
          exists(
            db
              .select({ id: formerAdmin.id })
              .from(formerAdmin)
              .where(
                and(
                  eq(formerAdmin.practiceId, practiceId),
                  eq(formerAdmin.role, "admin"),
                  gt(formerAdmin.deletedAt, madeAt),
                ),
              ),
          ),
        ),
      ),
    )),
  };
}

const OWN_PASSWORD_ACTIONS = ["resetPassword", "acceptInvite"] as const;

/** Notes that someone chose a password that nobody else knows. */
export async function recordOwnPassword(
  db: StaffAccessDb,
  user: { id: string; practiceId: string },
  action: (typeof OWN_PASSWORD_ACTIONS)[number],
  ip?: string | null,
): Promise<void> {
  await db.insert(auditLog).values({
    practiceId: user.practiceId,
    userId: user.id,
    entityType: "auth",
    action,
    entityId: user.id,
    ipAddress: ip ?? null,
  });
}

/**
 * Colleagues who still sign in with the password one person chose for them, or
 * with one chosen by anybody who has left.
 */
export async function passwordsKnownTo(
  db: StaffAccessDb,
  practiceId: string,
  who: { personId: string } | "former staff",
): Promise<string[]> {
  const chooser = alias(users, "chooser");
  const ownChoice = alias(auditLog, "own_choice");
  const colleagues = await db
    .select({ name: users.name })
    .from(users)
    .innerJoin(
      auditLog,
      and(
        eq(auditLog.practiceId, practiceId),
        eq(auditLog.entityType, "settings"),
        eq(auditLog.action, "createUser"),
        eq(auditLog.entityId, users.id),
      ),
    )
    .innerJoin(
      chooser,
      and(eq(chooser.id, auditLog.userId), eq(chooser.practiceId, practiceId)),
    )
    .where(
      and(
        eq(users.practiceId, practiceId),
        isNull(users.deletedAt),
        who === "former staff"
          ? isNotNull(chooser.deletedAt)
          : eq(chooser.id, who.personId),
        notExists(
          db
            .select({ id: ownChoice.id })
            .from(ownChoice)
            .where(
              and(
                eq(ownChoice.practiceId, practiceId),
                eq(ownChoice.entityType, "auth"),
                inArray(ownChoice.action, [...OWN_PASSWORD_ACTIONS]),
                eq(ownChoice.entityId, users.id),
              ),
            ),
        ),
      ),
    )
    .orderBy(users.name);
  return colleagues.map(({ name }) => name);
}

/**
 * Ends the keys and webhooks an admin picked, in the caller's transaction. What
 * someone else ended in the meantime is skipped.
 */
export async function endKeysAndWebhooks(
  db: StaffAccessDb,
  practiceId: string,
  end: { keyIds?: string[]; webhookIds?: string[] },
): Promise<void> {
  if (end.keyIds?.length) {
    await db
      .update(apiKeys)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(apiKeys.practiceId, practiceId),
          inArray(apiKeys.id, end.keyIds),
          isNull(apiKeys.deletedAt),
        ),
      );
  }
  if (end.webhookIds?.length) {
    await db
      .update(webhooks)
      .set({ active: false })
      .where(
        and(
          eq(webhooks.practiceId, practiceId),
          inArray(webhooks.id, end.webhookIds),
          isNull(webhooks.deletedAt),
        ),
      );
  }
}

/**
 * Gives the clinic a new calendar link, in a transaction of its own. The link
 * is part of the clinic's row, which stays locked while the assistant answers
 * or messages go out. Fails when that takes too long.
 */
export async function replaceCalendarLink(
  tx: Pick<Database, "execute" | "insert" | "update">,
  by: { practiceId: string; userId: string; ip?: string | null },
): Promise<boolean> {
  await tx.execute(sql`set local lock_timeout = '5s'`);
  const replaced = await tx
    .update(practices)
    .set({ calendarFeedToken: generateCalendarFeedToken() })
    .where(
      and(
        eq(practices.id, by.practiceId),
        isNull(practices.deletedAt),
        // Never turns on a link the clinic didn't ask for.
        isNotNull(practices.calendarFeedToken),
      ),
    )
    .returning({ id: practices.id });
  if (replaced.length === 0) return false;
  // Written with the change, not after it: this entry decides who may still
  // have the current link.
  await tx.insert(auditLog).values({
    practiceId: by.practiceId,
    userId: by.userId,
    entityType: "appointments",
    action: "rotateCalendarFeed",
    ipAddress: by.ip ?? null,
  });
  return true;
}

/**
 * A client's sign-in link works for whoever opens it first, also for the one
 * who made it. Ends what such links opened; the client can get a new one.
 */
export async function endClientSignInsFrom(
  db: StaffAccessDb,
  practiceId: string,
  personId: string,
): Promise<void> {
  const madeAfter = new Date(
    Date.now() - PORTAL_SESSION_ABSOLUTE_TTL_MS - PORTAL_ACCESS_TOKEN_TTL_MS,
  );
  const theirClients = db
    .select({ id: auditLog.entityId })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.practiceId, practiceId),
        eq(auditLog.userId, personId),
        eq(auditLog.entityType, "clients"),
        eq(auditLog.action, "rotatePortalAccessToken"),
        gt(auditLog.createdAt, madeAfter),
      ),
    );
  await db
    .update(clients)
    .set({ portalAccessTokenExpiresAt: sql`now()` })
    .where(
      and(
        eq(clients.practiceId, practiceId),
        inArray(clients.id, theirClients),
        isNull(clients.portalAccessTokenUsedAt),
        gt(clients.portalAccessTokenExpiresAt, sql`now()`),
      ),
    );
  await db
    .update(portalSessions)
    .set({ revokedAt: sql`now()`, revokedReason: "staff_access_reset" })
    .where(
      and(
        eq(portalSessions.practiceId, practiceId),
        inArray(portalSessions.clientId, theirClients),
        isNull(portalSessions.revokedAt),
      ),
    );
}
