import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), system: vi.fn(async (_db, fn) => fn({})), assertRls: vi.fn() }));
vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/tenant-db", () => ({ withSystem: mocks.system }));
vi.mock("@/lib/receptionist/service", () => ({ dispatchInternalRequest: mocks.dispatch }));
vi.mock("@/lib/rls-assertion", () => ({ assertHostedRlsRoleOnce: mocks.assertRls }));
const { POST } = await import("@/app/api/internal/receptionist/route");
const token = "x".repeat(40);
function request(body: unknown, auth = `Bearer ${token}`) {
  return new Request("http://localhost/api/internal/receptionist", { method: "POST", headers: { authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}
beforeEach(() => { vi.clearAllMocks(); vi.stubEnv("RECEPTIONIST_INTERNAL_TOKEN", token); mocks.dispatch.mockResolvedValue({ status: "recovery", calls: [] }); });
afterEach(() => vi.unstubAllEnvs());

describe("internal receptionist endpoint", () => {
  it("authenticates before any system database access", async () => {
    const result = await POST(request({ action: "recover", workerId: "worker-1" }, "Bearer wrong"));
    expect(result.status).toBe(401);
    expect(mocks.system).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it("rejects caller-selected tenants and malformed input without database effects", async () => {
    const result = await POST(request({ action: "recover", workerId: "worker-1", practiceId: "arbitrary" }));
    expect(result.status).toBe(400);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it("caps streamed payloads and does not leak validation details", async () => {
    const result = await POST(request({ action: "recover", workerId: "x".repeat(66000) }));
    expect(result.status).toBe(413);
    expect(await result.json()).toEqual({ error: "Invalid request" });
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it("uses system context only after authentication and returns no-store responses", async () => {
    const result = await POST(request({ action: "recover", workerId: "worker-1" }));
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(mocks.assertRls).toHaveBeenCalledOnce();
    expect(mocks.dispatch).toHaveBeenCalledWith({}, { action: "recover", workerId: "worker-1", limit: 10 });
  });
  it("rolls unexpected database failures into a retryable generic response", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.dispatch.mockRejectedValue(new Error("private call payload"));
    const result = await POST(request({ action: "recover", workerId: "worker-1" }));
    expect(result.status).toBe(503);
    expect(JSON.stringify(await result.json())).not.toContain("private");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private call payload");
    log.mockRestore();
  });
});
