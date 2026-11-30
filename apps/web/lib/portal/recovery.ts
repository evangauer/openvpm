import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { practices } from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { nextAuthSecret } from "@/lib/auth-secret";

export const PORTAL_RECOVERY_CONTEXT_TTL_MS = 90 * 86400000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function signature(value: string) {
  const secret = nextAuthSecret();
  if (!secret) throw Error("NEXTAUTH_SECRET is required for portal help links");
  return createHmac("sha256", secret).update(`openvpm:portal-clinic-contact:${value}`).digest();
}

/** Clinic contact only. Contains no client identity and cannot authenticate a portal session. */
export function createPortalRecoveryContext(practiceId: string, now = new Date()) {
  if (!uuid.test(practiceId)) throw Error("Invalid clinic");
  const value = `pc1.${practiceId.toLowerCase()}.${Math.floor((now.getTime() + PORTAL_RECOVERY_CONTEXT_TTL_MS) / 1000)}`;
  return `${value}.${signature(value).toString("base64url")}`;
}

export function verifyPortalRecoveryContext(context: unknown, now = new Date()): string | null {
  if (typeof context !== "string" || context.length > 160) return null;
  const parts = context.split(".");
  if (parts.length !== 4 || parts[0] !== "pc1" || !uuid.test(parts[1]!) || !/^\d{10}$/.test(parts[2]!) || !/^[A-Za-z0-9_-]{43}$/.test(parts[3]!)) return null;
  const expires = Number(parts[2]) * 1000;
  if (expires <= now.getTime() || expires > now.getTime() + PORTAL_RECOVERY_CONTEXT_TTL_MS + 300000) return null;
  try {
    const actual = Buffer.from(parts[3]!, "base64url"), expected = signature(parts.slice(0, 3).join("."));
    return actual.length === expected.length && timingSafeEqual(actual, expected) ? parts[1]! : null;
  } catch { return null; }
}

export async function loadPortalRecoveryContact(db: Pick<Database, "select">, context: unknown, now = new Date()) {
  const practiceId = verifyPortalRecoveryContext(context, now);
  if (!practiceId) return null;
  const [clinic] = await db.select({ name: practices.name, phone: practices.phone, email: practices.email }).from(practices)
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt))).limit(1);
  return clinic ?? null;
}
