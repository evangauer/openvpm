import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next-auth", async (original) => ({
  ...(await original<typeof import("next-auth")>()),
  getServerSession: async () => null,
}));

const integration =
  process.env.REQUEST_POOL_DB_INTEGRATION === "1" ? describe : describe.skip;

// Every call to the public booking page holds a transaction and counts a rate
// limit in a second one. Bundling as many calls as the pool has connections
// used to leave all of them waiting for each other, and the server with them.
integration("One request cannot use up the database connections", () => {
  let database: typeof import("@openpims/db/client");
  let handle: typeof import("../../app/api/trpc/[trpc]/route");

  beforeAll(async () => {
    const host = new URL(process.env.DATABASE_URL ?? "").hostname;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) {
      throw new Error("This test needs a disposable local PostgreSQL");
    }
    vi.stubEnv("NEXTAUTH_SECRET", "synthetic-secret-for-the-request-pool-test");
    vi.stubEnv("HOSTED_BILLING_ENABLED", "false");
    database = await import("@openpims/db/client");
    handle = await import("../../app/api/trpc/[trpc]/route");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await globalThis.__openpimsDb?.nested?.client.end({ timeout: 5 });
    await globalThis.__openpimsDb?.client.end({ timeout: 5 });
    globalThis.__openpimsDb = undefined;
  });

  it.each([10, 50])("answers %i bundled calls and the next query", async (count) => {
    const calls = Array.from({ length: count }, () => "booking.getPage").join(",");
    const input = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [i, { json: { slug: "no-such-clinic" } }]),
    );
    const answer = await Promise.race([
      handle.GET(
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
});
