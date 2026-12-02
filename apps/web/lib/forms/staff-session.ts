import { getServerSession } from "next-auth";
import { and, eq, isNull } from "drizzle-orm";
import { practices, users } from "@openpims/db";
import { db } from "@openpims/db/client";
import { authOptions } from "@/lib/auth";
import { nextAuthSecretRejected } from "@/lib/auth-secret";
import { sessionVersionIsCurrent } from "@/lib/session-version";
import { withSystem } from "@/lib/tenant-db";

/** The signed-in staff member behind a route request, checked against the database, or null. */
export async function activeStaff(): Promise<{ userId: string; practiceId: string; role: string } | null> {
  if (nextAuthSecretRejected()) return null;
  const session = await getServerSession(authOptions);
  if (!session?.user?.id || !session.user.practiceId) return null;
  const [user] = await withSystem(db, (tx) =>
    tx
      .select({ id: users.id, role: users.role, sessionVersion: users.sessionVersion })
      .from(users)
      .innerJoin(practices, and(eq(practices.id, users.practiceId), isNull(practices.deletedAt)))
      .where(
        and(
          eq(users.id, session.user.id),
          eq(users.practiceId, session.user.practiceId),
          isNull(users.deletedAt),
        ),
      )
      .limit(1),
  );
  if (!user || !sessionVersionIsCurrent(session.user.sessionVersion, user.sessionVersion)) return null;
  return { userId: user.id, practiceId: session.user.practiceId, role: user.role };
}
