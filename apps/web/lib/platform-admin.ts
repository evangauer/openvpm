import { billingEnforced } from "@/lib/billing/plans";

/**
 * Platform (operator) admin — distinct from a practice's own "admin" role. These
 * are OpenVPM staff who can see the cross-tenant operations dashboard. Gated by
 * an env allowlist so there's no in-app way to escalate into it.
 */

export function platformAdminEmails(): string[] {
  return (process.env.PLATFORM_ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

type PlatformAdminCandidate = {
  email?: string | null;
  emailVerifiedAt?: Date | string | null;
};

/**
 * On the hosted service anyone can sign up with an address they don't own, so
 * a listed address counts only once its owner has confirmed it. Self-hosted
 * installs don't send confirmation emails, so there the list alone decides.
 */
export function isPlatformAdmin(user?: PlatformAdminCandidate | null): boolean {
  const normalizedEmail = user?.email?.trim().toLowerCase();
  if (!normalizedEmail) return false;
  if (!platformAdminEmails().includes(normalizedEmail)) return false;
  return !billingEnforced() || Boolean(user?.emailVerifiedAt);
}
