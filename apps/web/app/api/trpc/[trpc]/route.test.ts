import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchRequestHandler = vi.hoisted(() =>
  vi.fn(async () => new Response("handled")),
);
vi.mock("@trpc/server/adapters/fetch", () => ({ fetchRequestHandler }));
vi.mock("@/server/routers/_app", () => ({ appRouter: {} }));
vi.mock("@/server/trpc", () => ({ createTRPCContext: vi.fn() }));
vi.mock("@/lib/error-tracking", () => ({ captureTrpcError: vi.fn() }));

import { GET } from "./route";

const request = (calls: string) =>
  GET(new Request(`https://clinic.example/api/trpc/${calls}?batch=1&input=%7B%7D`));
const calls = (count: number, separator = ",") =>
  Array.from({ length: count }, () => "booking.getPage").join(separator);

describe("calls bundled into one request", () => {
  beforeEach(() => fetchRequestHandler.mockClear());

  it("answers as many as a busy screen sends", async () => {
    expect((await request(calls(50))).status).toBe(200);
    expect(fetchRequestHandler).toHaveBeenCalledTimes(1);
  });

  it.each([",", "%2C", "%2c"])("refuses more, separated by %s", async (separator) => {
    expect((await request(calls(51, separator))).status).toBe(413);
    expect(fetchRequestHandler).not.toHaveBeenCalled();
  });

  it("refuses an address it cannot read", async () => {
    expect((await request("%E0%A4%A")).status).toBe(400);
    expect(fetchRequestHandler).not.toHaveBeenCalled();
  });
});
