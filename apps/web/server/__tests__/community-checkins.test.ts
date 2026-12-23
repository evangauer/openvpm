import { describe, expect, it, vi, afterEach } from "vitest";
import { platformActivityRouter } from "../routers/platform-activity";

const load = vi.hoisted(() => vi.fn(async () => []));
vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/community/checkins", () => ({ loadCommunityCheckins: load }));
vi.mock("@/lib/tenant-db", () => ({
  withTenant: vi.fn(
    async (
      database: unknown,
      _practiceId: string,
      fn: (tx: unknown) => Promise<unknown>,
    ) => fn(database),
  ),
}));

function caller(email?: string) {
  return platformActivityRouter.createCaller({
    db: {},
    session: email
      ? { user: { email, role: "admin", id: "u", practiceId: "p" } }
      : null,
  } as never);
}

afterEach(() => vi.unstubAllEnvs());

describe("check-in counts", () => {
  it("allows the platform operator only, including when a clinic admin is signed in", async () => {
    vi.stubEnv("PLATFORM_ADMIN_EMAILS", "ops@example.test");
    await expect(caller().communityCheckins()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(
      caller("clinic@example.test").communityCheckins(),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(load).not.toHaveBeenCalled();
    await expect(
      caller("ops@example.test").communityCheckins(),
    ).resolves.toEqual([]);
    expect(load).toHaveBeenCalledOnce();
  });
});
