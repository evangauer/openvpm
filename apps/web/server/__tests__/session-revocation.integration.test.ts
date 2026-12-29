import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { hash } from "bcryptjs";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import type { Session, User } from "next-auth";
import type { JWT } from "next-auth/jwt";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../../../../packages/db/schema/index";

const mocks = vi.hoisted(() => ({
  currentSession: null as unknown,
  setCookie: vi.fn(),
  sendStaffInviteEmail: vi.fn(async (_mail: { inviteUrl: string }) => ({
    success: true,
  })),
}));

vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendStaffInviteEmail: mocks.sendStaffInviteEmail,
}));

// Route handlers read the session cookie through NextAuth; here the decoded
// session is supplied directly so each request presents a chosen JWT.
vi.mock("next-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-auth")>()),
  getServerSession: vi.fn(async () => mocks.currentSession),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({ set: mocks.setCookie }),
}));

const integration =
  process.env.SESSION_REVOCATION_DB_INTEGRATION === "1"
    ? describe
    : describe.skip;

type Authorize = (
  credentials: Record<"email" | "password", string>,
  req: { headers: Record<string, string> },
) => Promise<User | null>;

const PASSWORD = "correct-horse-battery";

integration("Staff session revocation PostgreSQL contract", () => {
  const adminUrl = process.env.DATABASE_URL;
  const appPassword = process.env.OPENPIMS_APP_DB_PASSWORD;
  const databaseName = `openpims_session_revocation_${randomUUID().replaceAll("-", "")}`;
  const originalEnv = { ...process.env };
  let admin: ReturnType<typeof postgres>;
  let owner: ReturnType<typeof postgres> | undefined;
  let ownerDb: ReturnType<typeof drizzle<typeof schema>>;
  let practiceId: string;
  let authorize: Authorize;

  async function addUser(
    role: (typeof schema.userRoleEnum.enumValues)[number],
    clinicId = practiceId,
  ) {
    const email = `${role}-${randomUUID()}@example.invalid`;
    const [user] = await ownerDb
      .insert(schema.users)
      .values({
        practiceId: clinicId,
        email,
        passwordHash: await hash(PASSWORD, 4),
        name: "Synthetic Staff",
        role,
        isVeterinarian: role === "veterinarian",
        emailVerifiedAt: new Date(),
      })
      .returning();
    return user!;
  }

  /** Sign in through the real credentials provider and NextAuth callbacks. */
  async function signIn(email: string): Promise<Session> {
    const { authOptions } = await import("@/lib/auth");
    const user = await authorize(
      { email, password: PASSWORD },
      { headers: {} },
    );
    if (!user) throw new Error("sign-in failed");
    const token = (await authOptions.callbacks!.jwt!({
      token: {} as JWT,
      user,
      account: null,
    })) as JWT;
    return authOptions.callbacks!.session!({
      session: { user: { email, name: user.name }, expires: "" } as Session,
      token,
      user,
      newSession: undefined,
      trigger: "update",
    } as never) as Promise<Session>;
  }

  async function callerAs(session: unknown) {
    mocks.currentSession = session;
    const { createTRPCContext } = await import("../trpc");
    const { appRouter } = await import("../routers/_app");
    return appRouter.createCaller(await createTRPCContext());
  }

  async function sessionVersionOf(userId: string) {
    const [row] = await ownerDb
      .select({ sessionVersion: schema.users.sessionVersion })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    return row!.sessionVersion;
  }

  beforeAll(async () => {
    if (!adminUrl) throw new Error("DATABASE_URL is required");
    if (!appPassword) throw new Error("OPENPIMS_APP_DB_PASSWORD is required");
    if (!/^openpims_session_revocation_[a-f0-9]+$/.test(databaseName))
      throw new Error("unsafe database name");
    const ownerUrl = new URL(adminUrl);
    ownerUrl.pathname = `/${databaseName}`;
    ownerUrl.search = "";
    ownerUrl.hash = "";
    admin = postgres(adminUrl, { max: 1 });
    await admin.unsafe(`create database "${databaseName}"`);
    for (const command of ["db:migrate", "db:rls"]) {
      execFileSync("pnpm", ["--filter", "@openpims/db", command], {
        cwd: resolve(process.cwd(), "../.."),
        env: { ...process.env, DATABASE_URL: ownerUrl.toString() },
        stdio: "pipe",
        timeout: 60_000,
      });
    }
    owner = postgres(ownerUrl.toString(), { max: 2 });
    ownerDb = drizzle(owner, { schema });
    const [practice] = await ownerDb
      .insert(schema.practices)
      .values({
        name: "Synthetic Session Clinic",
        // Past the first day, when a clinic may send only a few emails.
        createdAt: new Date("2026-01-01T09:00:00.000Z"),
      })
      .returning();
    practiceId = practice!.id;

    // The app under test connects as the least-privilege role, as in production.
    const appUrl = new URL(ownerUrl);
    appUrl.username = "openpims_app";
    appUrl.password = appPassword;
    process.env.DATABASE_URL = appUrl.toString();
    process.env.NEXTAUTH_SECRET = "integration-secret-at-least-32-characters";
    delete process.env.NEXT_PUBLIC_DEMO_MODE;
    delete process.env.HOSTED_BILLING_ENABLED;

    const { authOptions } = await import("@/lib/auth");
    authorize = (
      authOptions.providers[0] as unknown as { options: { authorize: Authorize } }
    ).options.authorize;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  }, 120_000);

  afterAll(async () => {
    process.env = originalEnv;
    const { db } = await import("@openpims/db/client");
    await (db as unknown as { $client?: { end(): Promise<void> } }).$client
      ?.end()
      .catch(() => undefined);
    globalThis.__openpimsDb = undefined;
    await owner?.end();
    if (admin) {
      await admin.unsafe(
        `drop database if exists "${databaseName}" with (force)`,
      );
      await admin.end();
    }
  }, 60_000);

  it("carries the account's session version into the signed session", async () => {
    const vet = await addUser("veterinarian");
    const session = await signIn(vet.email);
    expect(session.user.sessionVersion).toBe(1);
    expect(session.user.role).toBe("veterinarian");
  });

  it("applies a role change made outside the app on the very next request", async () => {
    await addUser("admin");
    const target = await addUser("admin");
    const session = await signIn(target.email);
    const before = await callerAs(session);
    await expect(before.settings.deploymentNotices()).resolves.toBeTruthy();

    // No version bump: the database role alone must take effect.
    await ownerDb
      .update(schema.users)
      .set({ role: "viewer" })
      .where(eq(schema.users.id, target.id));

    const after = await callerAs(session);
    await expect(after.settings.deploymentNotices()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      after.settings.updateUser({ id: target.id, name: "Renamed" }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Your account has read-only (viewer) access.",
    });
  });

  it("signs a demoted admin out everywhere and keeps unrelated edits harmless", async () => {
    const actor = await signIn((await addUser("admin")).email);
    const target = await addUser("admin");
    const targetSession = await signIn(target.email);

    // A name-only edit leaves the target's sessions alone.
    await (await callerAs(actor)).settings.updateUser({
      id: target.id,
      name: "Still Admin",
    });
    expect(await sessionVersionOf(target.id)).toBe(1);
    // Re-saving the same role is not a role change.
    await (await callerAs(actor)).settings.updateUser({
      id: target.id,
      role: "admin",
    });
    expect(await sessionVersionOf(target.id)).toBe(1);
    await expect(
      (await callerAs(targetSession)).settings.deploymentNotices(),
    ).resolves.toBeTruthy();

    await (await callerAs(actor)).settings.updateUser({
      id: target.id,
      role: "technician",
    });
    expect(await sessionVersionOf(target.id)).toBe(2);
    await expect(
      (await callerAs(targetSession)).settings.deploymentNotices(),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // Promotion takes the other update path and also revokes.
    await (await callerAs(actor)).settings.updateUser({
      id: target.id,
      role: "admin",
    });
    expect(await sessionVersionOf(target.id)).toBe(3);

    // Signing in again issues a session for the current generation.
    const fresh = await signIn(target.email);
    expect(fresh.user.sessionVersion).toBe(3);
    await expect(
      (await callerAs(fresh)).settings.deploymentNotices(),
    ).resolves.toBeTruthy();
  });

  it("signs the account out everywhere after a password reset", async () => {
    const vet = await addUser("veterinarian");
    const session = await signIn(vet.email);
    await expect(
      (await callerAs(session)).auth.me(),
    ).resolves.toMatchObject({ id: vet.id });

    const { createAuthToken } = await import("@/lib/auth-tokens");
    const { db } = await import("@openpims/db/client");
    const { withSystem } = await import("@/lib/tenant-db");
    const token = await withSystem(db, (tx) =>
      createAuthToken({
        userId: vet.id,
        email: vet.email,
        type: "password_reset",
        db: tx,
      }),
    );
    await (await callerAs(null)).auth.resetPassword({
      token,
      password: "a-brand-new-passphrase",
    });

    expect(await sessionVersionOf(vet.id)).toBe(2);
    await expect((await callerAs(session)).auth.me()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  it("does not revive old sessions when a deactivated account is restored", async () => {
    const actor = await signIn((await addUser("admin")).email);
    const tech = await addUser("technician");
    const session = await signIn(tech.email);

    await (await callerAs(actor)).settings.deactivateUser({ id: tech.id });
    await expect((await callerAs(session)).auth.me()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await (await callerAs(actor)).settings.restoreUser({ id: tech.id });

    expect(await sessionVersionOf(tech.id)).toBe(3);
    await expect((await callerAs(session)).auth.me()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    // Restoring an account that is already active leaves its sessions alone.
    const current = await signIn(tech.email);
    await (await callerAs(actor)).settings.restoreUser({ id: tech.id });
    expect(await sessionVersionOf(tech.id)).toBe(3);
    await expect((await callerAs(current)).auth.me()).resolves.toMatchObject({
      id: tech.id,
    });
  });

  /** The token in the invitation that was mailed last. */
  const mailedInvite = () =>
    new URL(
      mocks.sendStaffInviteEmail.mock.lastCall![0].inviteUrl,
    ).searchParams.get("token")!;

  async function userByEmail(email: string) {
    const [user] = await ownerDb
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, email));
    return user!;
  }

  it("lets an admin invite someone again after the first link expired", async () => {
    const admin = await callerAs(await signIn((await addUser("admin")).email));
    const email = `invited-${randomUUID()}@example.invalid`;
    await admin.settings.inviteStaff({ email, role: "technician" });
    const expired = mailedInvite();
    await ownerDb
      .update(schema.authTokens)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.authTokens.email, email));
    const { cleanupExpiredAuthArtifacts } = await import("@/lib/auth-tokens");
    expect((await cleanupExpiredAuthArtifacts()).authTokensDeleted).toBe(1);

    await admin.settings.inviteStaff({ email, role: "veterinarian" });
    const visitor = await callerAs(null);
    const password = "a-brand-new-passphrase";
    await expect(
      visitor.auth.acceptInvite({ token: expired, password }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await visitor.auth.acceptInvite({ token: mailedInvite(), password });
    expect(await userByEmail(email)).toMatchObject({
      role: "veterinarian",
      isVeterinarian: true,
      emailVerifiedAt: expect.any(Date),
    });

    // Once they have joined, an invitation can't change their account.
    const sent = mocks.sendStaffInviteEmail.mock.calls.length;
    const again = await callerAs(await signIn((await addUser("admin")).email));
    await expect(
      again.settings.inviteStaff({ email, role: "viewer" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.sendStaffInviteEmail).toHaveBeenCalledTimes(sent);
    expect((await userByEmail(email)).role).toBe("veterinarian");
  });

  it("doesn't let an admin invite themselves out of their role", async () => {
    const { email } = await addUser("admin");
    const admin = await callerAs(await signIn(email));
    await expect(
      admin.settings.inviteStaff({ email, role: "viewer" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await userByEmail(email)).role).toBe("admin");
  });

  it("keeps an invited provider's visits when they are invited again", async () => {
    const admin = await callerAs(await signIn((await addUser("admin")).email));
    const email = `invited-${randomUUID()}@example.invalid`;
    await admin.settings.inviteStaff({ email, role: "veterinarian" });
    const { id } = await userByEmail(email);
    const [location] = await ownerDb
      .insert(schema.locations)
      .values({ practiceId, name: "Main", isPrimary: true })
      .returning();
    const [visit] = await ownerDb
      .insert(schema.appointments)
      .values({
        practiceId,
        locationId: location!.id,
        doctorId: id,
        startTime: new Date("2027-01-04T15:00:00.000Z"),
        endTime: new Date("2027-01-04T15:30:00.000Z"),
      })
      .returning();

    await expect(
      admin.settings.inviteStaff({ email, role: "front_desk" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Reassign active appointments before removing veterinarian provider access.",
    });
    await admin.settings.inviteStaff({ email, role: "veterinarian" });
    expect(await userByEmail(email)).toMatchObject({
      role: "veterinarian",
      isVeterinarian: true,
      sessionVersion: 1,
    });

    await ownerDb
      .update(schema.appointments)
      .set({ status: "cancelled" })
      .where(eq(schema.appointments.id, visit!.id));
    await admin.settings.inviteStaff({ email, role: "admin" });
    expect(await userByEmail(email)).toMatchObject({
      role: "admin",
      isVeterinarian: false,
      sessionVersion: 2,
    });

    // An administrator who also sees patients stays a provider.
    await admin.settings.updateUser({ id, isVeterinarian: true });
    await admin.settings.inviteStaff({ email, role: "admin" });
    expect(await userByEmail(email)).toMatchObject({
      role: "admin",
      isVeterinarian: true,
      sessionVersion: 2,
    });
  });

  /** Until the request waits for someone else's lock, or has ended. */
  async function waitingOrEnded(request: Promise<unknown>) {
    let ended = false;
    request.then(
      () => (ended = true),
      () => (ended = true),
    );
    await vi.waitUntil(async () => {
      const waiting = await owner!`
        select 1 from pg_stat_activity
        where datname = ${databaseName} and wait_event_type = 'Lock'`;
      return ended || waiting.length > 0;
    });
    return ended ? "ended" : "waiting";
  }

  it("keeps an admin when one steps down while the other is invited as something else", async () => {
    const [clinic] = await ownerDb
      .insert(schema.practices)
      .values({
        name: "Synthetic Two-Admin Clinic",
        createdAt: new Date("2026-01-01T09:00:00.000Z"),
      })
      .returning();
    const first = await addUser("admin", clinic!.id);
    const admin = await callerAs(await signIn(first.email));
    const email = `invited-${randomUUID()}@example.invalid`;
    await admin.settings.inviteStaff({ email, role: "admin" });

    let inviting!: Promise<unknown>;
    await owner!.begin(async (tx) => {
      const steppingDown = tx as unknown as ReturnType<typeof postgres>;
      await steppingDown`select pg_advisory_xact_lock(
        hashtext(${`settings:staff-admin-roster:${clinic!.id}`}))`;
      await steppingDown`update users set role = 'viewer' where id = ${first.id}`;
      inviting = admin.settings.inviteStaff({ email, role: "viewer" });
      await waitingOrEnded(inviting);
    });
    await expect(inviting).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "A practice must keep at least one active admin user.",
    });
    expect((await userByEmail(email)).role).toBe("admin");
  });

  it("lets someone join while they are being invited again", async () => {
    const admin = await callerAs(await signIn((await addUser("admin")).email));
    const email = `invited-${randomUUID()}@example.invalid`;
    await admin.settings.inviteStaff({ email, role: "technician" });

    let inviting!: Promise<unknown>;
    await owner!.begin(async (tx) => {
      const joining = tx as unknown as ReturnType<typeof postgres>;
      await joining`update auth_tokens set used_at = now() where email = ${email}`;
      inviting = admin.settings.inviteStaff({ email, role: "viewer" });
      await waitingOrEnded(inviting);
      await joining`
        update users set email_verified_at = now() where email = ${email}`;
    });
    await expect(inviting).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await userByEmail(email)).toMatchObject({
      role: "technician",
      emailVerifiedAt: expect.any(Date),
    });
  });

  it("mails a link only once the invitation is saved, and says when it can't", async () => {
    const admin = await callerAs(await signIn((await addUser("admin")).email));
    const email = `invited-${randomUUID()}@example.invalid`;
    const saved: unknown[] = [];
    mocks.sendStaffInviteEmail.mockImplementationOnce(async () => {
      saved.push(await userByEmail(email));
      return { success: false };
    });
    await expect(
      admin.settings.inviteStaff({ email, role: "technician" }),
    ).rejects.toMatchObject({
      code: "BAD_GATEWAY",
      message:
        "Staff access was saved, but the invitation email could not be sent. Please retry the invite in a moment.",
    });
    expect(saved).toMatchObject([{ email, role: "technician" }]);

    // The account exists, so the activity log has to say who made it.
    await vi.waitFor(async () => {
      const entries = await owner!`
        select user_id from audit_log
        where action = 'inviteStaff' and changes ->> 'email' = ${email}`;
      expect(entries).toHaveLength(1);
    });

    await admin.settings.inviteStaff({ email, role: "technician" });
    await (await callerAs(null)).auth.acceptInvite({
      token: mailedInvite(),
      password: "a-brand-new-passphrase",
    });
    expect((await userByEmail(email)).emailVerifiedAt).toBeTruthy();
  });

  it("waits for a colleague who is saving the invited person's hours", async () => {
    const [clinic] = await ownerDb
      .insert(schema.practices)
      .values({
        name: "Synthetic Hours Clinic",
        createdAt: new Date("2026-01-01T09:00:00.000Z"),
      })
      .returning();
    const [location] = await ownerDb
      .insert(schema.locations)
      .values({ practiceId: clinic!.id, name: "Main", isPrimary: true })
      .returning();
    const admin = await callerAs(
      await signIn((await addUser("admin", clinic!.id)).email),
    );
    const email = `invited-${randomUUID()}@example.invalid`;
    await admin.settings.inviteStaff({ email, role: "veterinarian" });
    const { id } = await userByEmail(email);

    let inviting!: Promise<unknown>;
    await owner!.begin(async (tx) => {
      const colleague = tx as unknown as ReturnType<typeof postgres>;
      await colleague`select pg_advisory_xact_lock(
        hashtext(${`settings:staff-admin-roster:${clinic!.id}`}))`;
      inviting = admin.settings.inviteStaff({ email, role: "technician" });
      expect(await waitingOrEnded(inviting)).toBe("waiting");
      await colleague`
        insert into staff_schedules
          (practice_id, user_id, location_id, day_of_week, start_time, end_time)
        values (${clinic!.id}, ${id}, ${location!.id}, 1, '09:00', '17:00')`;
      // Waiting here must not keep the clinic itself from being changed.
      await colleague`
        update practices set phone = '555-0100' where id = ${clinic!.id}`;
    });
    await expect(inviting).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Clear this provider's working hours before removing veterinarian provider access.",
    });
    expect(await userByEmail(email)).toMatchObject({
      role: "veterinarian",
      isVeterinarian: true,
    });
  });

  it("lets two admins of a hosted clinic invite people at the same moment", async () => {
    const [clinic] = await ownerDb
      .insert(schema.practices)
      .values({
        name: "Synthetic Hosted Clinic",
        createdAt: new Date("2026-01-01T09:00:00.000Z"),
        subscriptionTier: "cloud",
        billingStatus: "active",
      })
      .returning();
    const admins = await Promise.all(
      [1, 2].map(async () => signIn((await addUser("admin", clinic!.id)).email)),
    );
    process.env.HOSTED_BILLING_ENABLED = "true";
    try {
      const callers = [await callerAs(admins[0]), await callerAs(admins[1])];
      for (let round = 1; round <= 5; round += 1) {
        const emails = [1, 2].map(
          () => `invited-${randomUUID()}@example.invalid`,
        );
        await Promise.all(
          callers.map((admin, i) =>
            admin!.settings.inviteStaff({ email: emails[i]!, role: "viewer" }),
          ),
        );
        for (const email of emails)
          expect(await userByEmail(email)).toMatchObject({ role: "viewer" });
      }
    } finally {
      delete process.env.HOSTED_BILLING_ENABLED;
    }
  });

  it("lets other staff changes through while an invitation is being sent", async () => {
    const admin = await callerAs(await signIn((await addUser("admin")).email));
    const tech = await addUser("technician");
    const email = `invited-${randomUUID()}@example.invalid`;
    await admin.settings.inviteStaff({ email, role: "technician" });

    let deliver!: () => void;
    const delivered = new Promise<void>((done) => (deliver = done));
    const sent = mocks.sendStaffInviteEmail.mock.calls.length;
    mocks.sendStaffInviteEmail.mockImplementationOnce(async () => {
      await delivered;
      return { success: true };
    });
    const inviting = admin.settings.inviteStaff({ email, role: "viewer" });
    await vi.waitUntil(
      () => mocks.sendStaffInviteEmail.mock.calls.length > sent,
    );
    const changing = admin.settings.updateUser({
      id: tech.id,
      role: "front_desk",
    });
    const outcome = await waitingOrEnded(changing);
    deliver();
    await Promise.all([inviting, changing]);
    expect(outcome).toBe("ended");
    expect((await userByEmail(email)).role).toBe("viewer");
  });

  it("keeps sessions issued before versioning until the account is bumped", async () => {
    const vet = await addUser("veterinarian");
    const { sessionVersion: _omitted, ...legacyUser } = (
      await signIn(vet.email)
    ).user;
    const legacy = { user: legacyUser, expires: "" };

    await expect((await callerAs(legacy)).auth.me()).resolves.toMatchObject({
      id: vet.id,
    });

    await ownerDb
      .update(schema.users)
      .set({ sessionVersion: 2 })
      .where(eq(schema.users.id, vet.id));
    await expect((await callerAs(legacy)).auth.me()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});
