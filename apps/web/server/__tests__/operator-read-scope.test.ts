import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  withTenant: vi.fn(
    async (
      database: unknown,
      _practiceId: string,
      fn: (tx: unknown) => Promise<unknown>,
    ) => fn({ scoped: true, root: database, execute: async () => [] }),
  ),
  withSystem: vi.fn(
    async (database: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn(database),
  ),
  recordAuditLog: vi.fn(async () => undefined),
}));

vi.mock("@/lib/tenant-db", () => ({
  withTenant: mocks.withTenant,
  withSystem: mocks.withSystem,
}));
vi.mock("@openpims/db/client", () => ({ db: { root: true } }));
vi.mock("@/lib/audit", () => ({ recordAuditLog: mocks.recordAuditLog }));

const { createRouter, protectedProcedure } = await import("../trpc");

const PRACTICE_ID = "00000000-0000-4000-8000-0000000000aa";
const rootDb = { root: true };

const router = createRouter({
  operatorRead: protectedProcedure
    .meta({ platformAdminRead: true })
    .query(({ ctx }) => ctx.db),
  operatorWrite: protectedProcedure
    .meta({ platformAdminRead: true })
    .mutation(({ ctx }) => ctx.db),
  tenantRead: protectedProcedure.query(({ ctx }) => ctx.db),
});

function caller(email: string) {
  return router.createCaller({
    db: rootDb,
    session: {
      user: {
        id: "00000000-0000-4000-8000-000000000001",
        email,
        name: "Someone",
        role: "admin",
        practiceId: PRACTICE_ID,
      },
      expires: "2099-01-01T00:00:00Z",
    },
  } as never);
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("operator reads and the tenant transaction", () => {
  it("lets an allowlisted operator's marked query skip the unused tenant transaction", async () => {
    vi.stubEnv("PLATFORM_ADMIN_EMAILS", "operator@example.test");
    await expect(caller("operator@example.test").operatorRead()).resolves.toBe(
      rootDb,
    );
    expect(mocks.withTenant).not.toHaveBeenCalled();
  });

  it("keeps tenant scope for an operator's ordinary queries and all mutations", async () => {
    vi.stubEnv("PLATFORM_ADMIN_EMAILS", "operator@example.test");
    const operator = caller("operator@example.test");
    await expect(operator.tenantRead()).resolves.toMatchObject({ scoped: true });
    await expect(operator.operatorWrite()).resolves.toMatchObject({
      scoped: true,
    });
    expect(mocks.withTenant).toHaveBeenCalledTimes(2);
  });

  it("keeps tenant scope when a non-operator calls a marked query", async () => {
    vi.stubEnv("PLATFORM_ADMIN_EMAILS", "operator@example.test");
    await expect(caller("clinic@example.test").operatorRead()).resolves.toMatchObject(
      { scoped: true },
    );
    expect(mocks.withTenant).toHaveBeenCalledWith(
      rootDb,
      PRACTICE_ID,
      expect.any(Function),
      undefined,
    );
  });

  it("still rejects anonymous callers", async () => {
    const anonymous = router.createCaller({ db: rootDb, session: null } as never);
    await expect(anonymous.operatorRead()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});
