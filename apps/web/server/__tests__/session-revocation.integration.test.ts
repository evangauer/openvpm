import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { hash } from "bcryptjs";
import { drizzle } from "drizzle-orm/postgres-js";
import { and, eq, isNull } from "drizzle-orm";
import type { Session, User } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { NextRequest } from "next/server";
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
    name = "Synthetic Staff",
  ) {
    const email = `${role}-${randomUUID()}@example.invalid`;
    const [user] = await ownerDb
      .insert(schema.users)
      .values({
        practiceId: clinicId,
        email,
        passwordHash: await hash(PASSWORD, 4),
        name,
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

  /** A client in their own portal. */
  async function portalCallerAs(client: typeof schema.clients.$inferSelect) {
    const { createTRPCContext } = await import("../trpc");
    const { appRouter } = await import("../routers/_app");
    return appRouter.createCaller({
      ...(await createTRPCContext()),
      portalClient: client,
      portalSessionId: randomUUID(),
    });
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

  describe("when someone leaves", () => {
    const NOTHING = {
      access: { calendarLinkHolders: [], keys: [], webhooks: [] },
      passwordsKnown: [],
    };

    async function addClinic(
      values: Partial<typeof schema.practices.$inferInsert> = {},
    ) {
      const [clinic] = await ownerDb
        .insert(schema.practices)
        .values({
          name: "Synthetic Clinic",
          createdAt: new Date("2026-01-01T09:00:00.000Z"),
          ...values,
        })
        .returning();
      const admin = await callerAs(
        await signIn((await addUser("admin", clinic!.id)).email),
      );
      return { id: clinic!.id, admin };
    }

    /** The activity log is written after the answer. */
    const logged = (clinicId: string, action: string, count = 1) =>
      vi.waitFor(async () => {
        const entries = await ownerDb
          .select({ id: schema.auditLog.id })
          .from(schema.auditLog)
          .where(
            and(
              eq(schema.auditLog.practiceId, clinicId),
              eq(schema.auditLog.action, action),
            ),
          );
        expect(entries).toHaveLength(count);
      });

    async function opensCalendar(url: string) {
      const { GET } = await import("@/app/api/calendar/[token]/route");
      const token = new URL(url).pathname.split("/").at(-1)!;
      const response = await GET(new NextRequest(url), {
        params: Promise.resolve({ token }),
      });
      return response.status;
    }

    async function acceptsKey(key: string) {
      const { authenticateApiKey } = await import("@/lib/api-auth");
      const request = new Request("http://localhost/api/v1/clients", {
        headers: { "x-api-key": key },
      });
      return (await authenticateApiKey(request, "clients:read")).ok;
    }

    async function chooseOwnPassword(user: { id: string; email: string }) {
      const { createAuthToken } = await import("@/lib/auth-tokens");
      const token = await createAuthToken({
        userId: user.id,
        email: user.email,
        type: "password_reset",
      });
      await (await callerAs(null)).auth.resetPassword({
        token,
        password: "a-brand-new-passphrase",
      });
    }

    /** Opens a client's sign-in link, as whoever has it. */
    async function openPortal(accessToken: string) {
      const { POST } = await import("@/app/api/portal/session/route");
      const { portalSessionCookieName, resolvePortalSession } = await import(
        "@/lib/portal/session"
      );
      const { db } = await import("@openpims/db/client");
      const { withSystem } = await import("@/lib/tenant-db");
      const response = await POST(
        new NextRequest("http://localhost/api/portal/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: accessToken }),
        }),
      );
      const session = response.cookies.get(portalSessionCookieName())?.value;
      return {
        status: response.status,
        works: async () =>
          (await withSystem(db, (tx) => resolvePortalSession(tx, session))) !==
          null,
      };
    }

    const newKey = { name: "Sync", scopes: ["clients:read" as const] };

    it("ends the calendar link, keys and webhooks they may have copied", async () => {
      const { id: clinicId, admin } = await addClinic();
      const sam = await addUser("admin", clinicId, "Sam Lee");
      const session = await signIn(sam.email);
      const leaving = await callerAs(session);
      const { url: copied } = await leaving.appointments.enableCalendarFeed();
      const key = await leaving.apiKeys.create(newKey);
      const webhook = await leaving.webhooks.create({
        url: "https://8.8.8.8/a-secret-path",
        events: ["appointment.created"],
      });
      const colleaguesKey = await admin.apiKeys.create(newKey);
      await logged(clinicId, "create", 3);

      const { access, visits } = await admin.settings.staffDeactivationCheck({
        id: sam.id,
      });
      expect(visits).toEqual({ count: 0, next: null });
      expect(access).toEqual({
        calendarLinkHolders: ["Sam Lee"],
        keys: [
          { id: key.id, name: "Sync", lastUsedAt: null, madeBy: "Sam Lee" },
        ],
        webhooks: [{ id: webhook.id, host: "8.8.8.8", madeBy: "Sam Lee" }],
      });
      expect(await opensCalendar(copied)).toBe(200);
      expect(await acceptsKey(key.key)).toBe(true);

      await expect(
        admin.settings.deactivateUser({
          id: sam.id,
          replaceCalendarLink: true,
          keyIds: [key.id],
          webhookIds: [webhook.id],
        }),
      ).resolves.toEqual({ calendarLinkReplaced: true });

      // Asked right away, while the removal itself may not be in the log yet.
      await expect(admin.settings.formerStaffAccess()).resolves.toEqual(
        NOTHING,
      );
      expect(await opensCalendar(copied)).toBe(404);
      const { url: current } = await admin.appointments.calendarFeed();
      expect(await opensCalendar(current!)).toBe(200);
      expect(await acceptsKey(key.key)).toBe(false);
      expect(await acceptsKey(colleaguesKey.key)).toBe(true);
      await expect(admin.webhooks.list()).resolves.toMatchObject([
        { id: webhook.id, active: false },
      ]);
      await expect((await callerAs(session)).auth.me()).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      });
    });

    it("doesn't wait while the assistant answers or messages go out", async () => {
      const { lockPracticeForExternalSideEffects } = await import(
        "@/lib/recovery-hold"
      );
      const { id: clinicId, admin } = await addClinic();
      const sam = await addUser("admin", clinicId, "Sam Lee");
      const session = await signIn(sam.email);
      const leaving = await callerAs(session);
      const { url: copied } = await leaving.appointments.enableCalendarFeed();
      const key = await leaving.apiKeys.create(newKey);
      await logged(clinicId, "create");

      let finish = () => {};
      let busy!: Promise<void>;
      await new Promise<void>((started) => {
        busy = ownerDb.transaction(async (tx) => {
          await lockPracticeForExternalSideEffects(tx as never, clinicId);
          started();
          await new Promise<void>((resolve) => (finish = resolve));
        });
      });
      try {
        const removal = admin.settings.deactivateUser({
          id: sam.id,
          replaceCalendarLink: true,
          keyIds: [key.id],
        });
        await vi.waitFor(async () =>
          expect((await callerAs(session)).auth.me()).rejects.toMatchObject({
            code: "UNAUTHORIZED",
          }),
        );
        expect(await acceptsKey(key.key)).toBe(false);

        // The link is part of the clinic's own row, so it can't change yet.
        await expect(removal).resolves.toEqual({ calendarLinkReplaced: false });
        await expect(
          admin.settings.formerStaffAccess(),
        ).resolves.toMatchObject({
          access: { calendarLinkHolders: ["Sam Lee"], keys: [] },
        });
      } finally {
        finish();
        await busy;
      }
      await expect(
        admin.settings.endFormerStaffAccess({ replaceCalendarLink: true }),
      ).resolves.toEqual({ calendarLinkReplaced: true });
      expect(await opensCalendar(copied)).toBe(404);
    }, 20_000);

    it("doesn't wait until others took a doctor's booked visits", async () => {
      const { id: clinicId, admin } = await addClinic();
      const sam = await addUser("veterinarian", clinicId, "Sam Lee");
      const ana = await addUser("veterinarian", clinicId, "Ana Ruiz");
      const [location] = await ownerDb
        .insert(schema.locations)
        .values({ practiceId: clinicId, name: "Main", isPrimary: true })
        .returning();
      const [client] = await ownerDb
        .insert(schema.clients)
        .values({ practiceId: clinicId, firstName: "Kim", lastName: "Doe" })
        .returning();
      const visit = (daysFromNow: number) => {
        const startTime = new Date(Date.now() + daysFromNow * 86_400_000);
        return {
          practiceId: clinicId,
          locationId: location!.id,
          clientId: client!.id,
          doctorId: sam.id,
          startTime,
          endTime: new Date(startTime.getTime() + 30 * 60_000),
        };
      };
      const [missed, seen, underWay, booked] = await ownerDb
        .insert(schema.appointments)
        .values([
          visit(-2),
          { ...visit(-1), status: "checked_out" as const },
          { ...visit(0), status: "in_exam" as const },
          visit(1),
        ])
        .returning();
      await ownerDb.insert(schema.staffSchedules).values({
        practiceId: clinicId,
        userId: sam.id,
        locationId: location!.id,
        dayOfWeek: 1,
        startTime: "09:00",
        endTime: "17:00",
      });

      const check = await admin.settings.staffDeactivationCheck({ id: sam.id });
      expect(check.visits).toEqual({ count: 1, next: booked!.startTime });
      await admin.settings.deactivateUser({ id: sam.id });

      await expect(
        ownerDb
          .select()
          .from(schema.staffSchedules)
          .where(
            and(
              eq(schema.staffSchedules.userId, sam.id),
              isNull(schema.staffSchedules.deletedAt),
            ),
          ),
      ).resolves.toEqual([]);
      const day = (visitTime: Date) => visitTime.toISOString().slice(0, 10);
      await expect(
        admin.appointments.list({
          startDate: day(visit(-3).startTime),
          endDate: day(visit(2).startTime),
        }),
      ).resolves.toMatchObject([
        { id: missed!.id, doctorName: "Sam Lee", doctorLeft: true },
        { id: seen!.id, doctorName: "Sam Lee", doctorLeft: false },
        { id: underWay!.id, doctorName: "Sam Lee", doctorLeft: false },
        { id: booked!.id, doctorName: "Sam Lee", doctorLeft: true },
      ]);
      await expect(admin.appointments.listFormerDoctors()).resolves.toEqual([
        { id: sam.id, name: "Sam Lee" },
      ]);
      const seenByClient = async () =>
        (await portalCallerAs(client!)).portal.getAppointments({});
      await expect(seenByClient()).resolves.toMatchObject([
        { id: booked!.id, doctorName: null },
        { id: underWay!.id, doctorName: "Sam Lee" },
        { id: seen!.id, doctorName: "Sam Lee" },
        { id: missed!.id, doctorName: "Sam Lee" },
      ]);

      const unchanged = {
        id: booked!.id,
        startTime: booked!.startTime.toISOString(),
        endTime: booked!.endTime.toISOString(),
      };
      await expect(
        admin.appointments.reschedule(unchanged),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "This doctor has left the clinic. Choose another doctor for this visit.",
      });
      // One that was cancelled by mistake can come back first.
      const set = (status: "cancelled" | "scheduled") =>
        admin.appointments.updateStatus({ id: booked!.id, status });
      await set("cancelled");
      await expect(admin.appointments.listFormerDoctors()).resolves.toEqual([]);
      await set("scheduled");
      await admin.appointments.reschedule({ ...unchanged, doctorId: ana.id });
      await expect(admin.appointments.listFormerDoctors()).resolves.toEqual([]);
      expect((await seenByClient())[0]).toMatchObject({
        id: booked!.id,
        doctorName: "Ana Ruiz",
      });
    });

    it("shows admins what people who left before may still have", async () => {
      const { id: clinicId, admin } = await addClinic();
      const leave = (id: string) => admin.settings.deactivateUser({ id });
      const gone = await addUser("technician", clinicId, "Gone Before");
      await leave(gone.id);

      const sam = await addUser("admin", clinicId, "Sam Lee");
      const leaving = await callerAs(await signIn(sam.email));
      const { url: copied } = await leaving.appointments.enableCalendarFeed();
      const key = await leaving.apiKeys.create(newKey);
      const ana = await admin.settings.createUser({
        name: "Ana Ruiz",
        email: `ana-${randomUUID()}@example.invalid`,
        password: PASSWORD,
        role: "front_desk",
      });
      const invite = async () => {
        const email = `invited-${randomUUID()}@example.invalid`;
        await admin.settings.inviteStaff({ email, role: "viewer" });
        return userByEmail(email);
      };
      const neverCame = await invite();
      const cameByReset = await invite();
      await chooseOwnPassword(cameByReset);
      // Made before there was an activity log.
      const webhook = (daysFromNow: number) => ({
        practiceId: clinicId,
        url: "https://old.example.com/hook",
        secret: "synthetic",
        createdAt: new Date(Date.now() + daysFromNow * 86_400_000),
      });
      const [early] = await ownerDb
        .insert(schema.webhooks)
        .values([webhook(-9), webhook(1)])
        .returning();
      await logged(clinicId, "enableCalendarFeed");
      await logged(clinicId, "create");
      await logged(clinicId, "inviteStaff", 2);
      await leave(sam.id);
      await leave(ana.id);
      await leave(neverCame.id);
      await leave(cameByReset.id);

      await expect(admin.settings.formerStaffAccess()).resolves.toEqual({
        access: {
          calendarLinkHolders: [cameByReset.name, "Ana Ruiz", "Sam Lee"],
          keys: [
            { id: key.id, name: "Sync", lastUsedAt: null, madeBy: "Sam Lee" },
          ],
          webhooks: [
            { id: early!.id, host: "old.example.com", madeBy: null },
          ],
        },
        passwordsKnown: [],
      });

      const elsewhere = await addClinic();
      const theirKey = await elsewhere.admin.apiKeys.create(newKey);
      await expect(
        admin.settings.endFormerStaffAccess({
          replaceCalendarLink: true,
          keyIds: [key.id, theirKey.id],
          webhookIds: [early!.id],
        }),
      ).resolves.toEqual({ calendarLinkReplaced: true });
      await expect(admin.settings.formerStaffAccess()).resolves.toEqual(
        NOTHING,
      );
      expect(await opensCalendar(copied)).toBe(404);
      expect(await acceptsKey(key.key)).toBe(false);
      expect(await acceptsKey(theirKey.key)).toBe(true);
    });

    it("names what is left to do: passwords, the clinic's address, hours", async () => {
      const { id: clinicId, admin } = await addClinic();
      const sam = await addUser("admin", clinicId, "Sam Lee");
      const clinicEmail = sam.email.toUpperCase();
      await ownerDb
        .update(schema.practices)
        .set({ email: clinicEmail })
        .where(eq(schema.practices.id, clinicId));
      await ownerDb
        .update(schema.users)
        .set({ isVeterinarian: true })
        .where(eq(schema.users.id, sam.id));
      await ownerDb.insert(schema.staffSchedules).values({
        practiceId: clinicId,
        userId: sam.id,
        dayOfWeek: 1,
        startTime: "09:00",
        endTime: "17:00",
      });
      const leaving = await callerAs(await signIn(sam.email));
      const add = (name: string) =>
        leaving.settings.createUser({
          name,
          email: `${randomUUID()}@example.invalid`,
          password: PASSWORD,
          role: "technician",
        });
      const bea = await add("Bea Lee");
      const cam = await add("Cam Day");
      await logged(clinicId, "createUser", 2);
      await chooseOwnPassword(cam);

      const leftToDo = (id: string) =>
        admin.settings.staffDeactivationCheck({ id });
      await expect(leftToDo(sam.id)).resolves.toMatchObject({
        passwordsKnown: ["Bea Lee"],
        clinicEmail,
        onlyProviderWithHours: true,
      });
      await expect(leftToDo(bea.id)).resolves.toMatchObject({
        passwordsKnown: [],
        clinicEmail: null,
        onlyProviderWithHours: false,
      });

      await admin.settings.deactivateUser({ id: sam.id });
      const known = async () =>
        (await admin.settings.formerStaffAccess()).passwordsKnown;
      expect(await known()).toEqual(["Bea Lee"]);
      await chooseOwnPassword(bea);
      expect(await known()).toEqual([]);
    });

    it("ends client sign-ins opened with a link they made", async () => {
      const { id: clinicId, admin } = await addClinic();
      const sam = await addUser("front_desk", clinicId, "Sam Lee");
      const leaving = await callerAs(await signIn(sam.email));
      const client = (firstName: string) => ({
        practiceId: clinicId,
        firstName,
        lastName: "Doe",
      });
      const [kim, lou, max] = await ownerDb
        .insert(schema.clients)
        .values([client("Kim"), client("Lou"), client("Max")])
        .returning();
      const linkFor = async (by: typeof leaving, id: string) =>
        (await by.clients.rotatePortalAccessToken({ id })).accessToken;
      const opened = await openPortal(await linkFor(leaving, kim!.id));
      const unopened = await linkFor(leaving, lou!.id);
      const colleagues = await openPortal(await linkFor(admin, max!.id));
      await logged(clinicId, "rotatePortalAccessToken", 3);
      expect(await opened.works()).toBe(true);

      await admin.settings.deactivateUser({ id: sam.id });

      expect(await opened.works()).toBe(false);
      expect((await openPortal(unopened)).status).toBe(404);
      expect(await colleagues.works()).toBe(true);
    });

    it("shuts them out of a hosted clinic that has become read-only", async () => {
      const { id: clinicId, admin } = await addClinic({
        subscriptionTier: "cloud",
        billingStatus: "canceled",
      });
      const sam = await addUser("technician", clinicId, "Sam Lee");
      process.env.HOSTED_BILLING_ENABLED = "true";
      try {
        await expect(
          admin.settings.updateUser({ id: sam.id, name: "Renamed" }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        // A clinic without a calendar link doesn't get one.
        await expect(
          admin.settings.deactivateUser({
            id: sam.id,
            replaceCalendarLink: true,
          }),
        ).resolves.toEqual({ calendarLinkReplaced: false });
        await expect(admin.appointments.calendarFeed()).resolves.toEqual({
          url: null,
        });
      } finally {
        delete process.env.HOSTED_BILLING_ENABLED;
      }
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
