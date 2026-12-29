import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { auditLog, clients, practices, users } from "@openpims/db";

vi.mock("next-auth", async (original) => ({
  ...(await original<typeof import("next-auth")>()),
  getServerSession: async () => null,
}));

const integration =
  process.env.REQUEST_TRANSACTIONS_DB_INTEGRATION === "1"
    ? describe
    : describe.skip;

integration("What one request does to the database", () => {
  let database: typeof import("@openpims/db/client");
  let tenant: typeof import("@/lib/tenant-db");
  let trpc: typeof import("../trpc");
  let route: typeof import("../../app/api/trpc/[trpc]/route");
  const practiceId = randomUUID();
  const userId = randomUUID();

  beforeAll(async () => {
    const host = new URL(process.env.DATABASE_URL ?? "").hostname;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) {
      throw new Error("This test needs a disposable local PostgreSQL");
    }
    vi.stubEnv("NEXTAUTH_SECRET", "synthetic-secret-for-the-request-test");
    vi.stubEnv("HOSTED_BILLING_ENABLED", "false");
    vi.stubEnv("OPS_ALERT_WEBHOOK_URL", "");
    database = await import("@openpims/db/client");
    tenant = await import("@/lib/tenant-db");
    trpc = await import("../trpc");
    route = await import("../../app/api/trpc/[trpc]/route");
    await tenant.withSystem(database.db, async (tx) => {
      await tx.insert(practices).values({ id: practiceId, name: "Synthetic Request Clinic" });
      await tx.insert(users).values({
        id: userId,
        practiceId,
        name: "Sam",
        email: `request-${userId}@example.invalid`,
        passwordHash: "synthetic",
        role: "admin",
      });
    });
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await tenant.withSystem(database.db, async (tx) => {
      await tx.delete(auditLog).where(eq(auditLog.practiceId, practiceId));
      await tx.delete(clients).where(eq(clients.practiceId, practiceId));
      await tx.delete(users).where(eq(users.practiceId, practiceId));
      await tx.delete(practices).where(eq(practices.id, practiceId));
    });
    vi.unstubAllEnvs();
    await globalThis.__openpimsDb?.nested?.client.end({ timeout: 5 });
    await globalThis.__openpimsDb?.client.end({ timeout: 5 });
    globalThis.__openpimsDb = undefined;
  });

  // Every call to the public booking page holds a transaction and counts a
  // rate limit in a second one. Bundling as many calls as the pool has
  // connections used to leave all of them waiting for each other, and the
  // server with them.
  it.each([10, 50])("answers %i bundled calls and the next query", async (count) => {
    const calls = Array.from({ length: count }, () => "booking.getPage").join(",");
    const input = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [i, { json: { slug: "no-such-clinic" } }]),
    );
    const answer = await Promise.race([
      route.GET(
        new Request(
          `http://localhost:3000/api/trpc/${calls}?batch=1&input=${encodeURIComponent(JSON.stringify(input))}`,
        ),
      ),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
    ]);

    expect(answer, "the request never finished").not.toBeNull();
    expect(await answer!.json()).toHaveLength(count);
    await expect(database.db.execute(sql`select 1`)).resolves.toBeDefined();
  }, 15_000);

  // The name can't be stored, so the insert is refused.
  it("answers a refused query without its values", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answer = await route.POST(
      new Request("http://localhost:3000/api/trpc/auth.register?batch=1", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({
          0: {
            json: {
              practiceName: "Synthetic \u0000 Clinic",
              name: "Sam",
              country: "US",
              timezone: "America/New_York",
              email: "refused-query@example.invalid",
              password: "password123",
            },
          },
        }),
      }),
    );
    const [{ error }] = (await answer.json()) as [
      { error: { json: { message: string } } },
    ];

    expect(answer.status).toBe(500);
    expect(error.json.message).toBe("Something went wrong. Please try again.");
    const log = logged.mock.calls.flat().map(String).join("\n");
    expect(log).toContain('Failed query: invalid byte sequence for encoding "…"');
    expect(log).not.toMatch(/insert into|refused-query@example|\$2[aby]\$/);
  });

  it.each([
    ["staff", "protectedProcedure"],
    ["public", "publicProcedure"],
  ] as const)("undoes a failed %s call, unless it says otherwise", async (_name, kind) => {
    const failAfterSaving = (keepWritesOnFailure: boolean) =>
      trpc[kind].meta({ keepWritesOnFailure }).mutation(async ({ ctx }) => {
        await ctx.db.insert(clients).values({
          practiceId,
          firstName: keepWritesOnFailure ? "Kept" : "Undone",
          lastName: kind,
        });
        throw new TRPCError({ code: "BAD_GATEWAY", message: "The provider refused." });
      });
    const caller = trpc
      .createRouter({ undone: failAfterSaving(false), kept: failAfterSaving(true) })
      .createCaller({
        db: database.db,
        session: { user: { id: randomUUID(), practiceId, role: "admin" } },
      } as never);

    await expect(caller.undone()).rejects.toThrow("The provider refused.");
    await expect(caller.kept()).rejects.toThrow("The provider refused.");

    const saved = await tenant.withSystem(database.db, (tx) =>
      tx.select({ name: clients.firstName }).from(clients).where(eq(clients.lastName, kind)),
    );
    expect(saved).toEqual([{ name: "Kept" }]);
  });

  // An unknown field is dropped before the change is made, but the log takes
  // the request as it came. What the log can't store must not cost the entry.
  it.each([
    ["with the text it can't store replaced", "unstorable", { name: "Sam", extra: "\ufffd" }],
    ["without details it can't record at all", "tooDeep", { detailsMissing: true }],
  ] as const)("logs a change %s", async (_name, action, changes) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let deep: unknown = "end";
    for (let level = 0; level < 50_000; level += 1) deep = [deep];
    const extra = action === "tooDeep" ? deep : "\u0000";
    const save = trpc.protectedProcedure
      .input(z.object({ name: z.string() }))
      .mutation(({ input }) => input);
    const caller = trpc.createRouter({ [action]: save }).createCaller({
      db: database.db,
      session: { user: { id: userId, practiceId, role: "admin" } },
    } as never) as unknown as Record<string, (input: unknown) => Promise<unknown>>;

    await expect(caller[action]!({ name: "Sam", extra })).resolves.toEqual({ name: "Sam" });

    await vi.waitFor(async () => {
      const entries = await tenant.withSystem(database.db, (tx) =>
        tx
          .select({ userId: auditLog.userId, changes: auditLog.changes })
          .from(auditLog)
          .where(eq(auditLog.entityType, action)),
      );
      expect(entries).toEqual([{ userId, changes }]);
    });
  });
});
