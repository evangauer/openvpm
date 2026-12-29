import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  counts: new Map<string, number>(),
  stageFormUpload: vi.fn(),
  transactions: 0,
}));

vi.mock("@openpims/db/client", () => ({ db: {} }));
vi.mock("@/lib/tenant-db", () => ({
  withSystem: (_db: unknown, run: (tx: unknown) => unknown) => {
    mocks.transactions += 1;
    return run({});
  },
}));
vi.mock("@/lib/rate-limit", async (original) => ({
  ...(await original<typeof import("@/lib/rate-limit")>()),
  rateLimit: async ({ key, limit }: { key: string; limit: number }) => {
    const count = (mocks.counts.get(key) ?? 0) + 1;
    mocks.counts.set(key, count);
    return { success: count <= limit };
  },
}));
vi.mock("@/lib/forms/live", () => ({
  livePublicForm: async () => ({
    row: { id: "form", practiceId: "clinic", status: "published" },
    definition: { sections: [{ fields: [{ type: "file" }] }] },
  }),
}));
vi.mock("@/lib/forms/uploads", async (original) => ({
  ...(await original<typeof import("@/lib/forms/uploads")>()),
  stageFormUpload: mocks.stageFormUpload,
}));

import { withStoringSlot } from "@/lib/upload-slots";
import { POST } from "./route";

const link = "new-client-and-pet-abcdefghij";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function send(ip: string, bytes: Buffer = PNG, type = "image/png") {
  const body = new FormData();
  body.set("file", new File([new Uint8Array(bytes)], "photo.png", { type }));
  return POST(
    new NextRequest(`https://example.test/api/forms/${link}/files`, {
      method: "POST",
      body,
      headers: { "x-vercel-forwarded-for": ip },
    }),
    { params: Promise.resolve({ link }) },
  );
}
/** The limits for ten minutes and one hour start over; the ones for a day go on. */
function laterThatDay() {
  for (const key of mocks.counts.keys())
    if (!key.includes("-day:")) mocks.counts.delete(key);
}

beforeEach(() => {
  mocks.counts.clear();
  mocks.stageFormUpload.mockReset().mockResolvedValue({ id: "file" });
  vi.stubEnv("VERCEL", "1");
});

describe("a form's uploads for the day", () => {
  it("count only files that are kept", async () => {
    expect((await send("203.0.113.1")).status).toBe(201);
    const kept = new Map(mocks.counts);
    expect((await send("203.0.113.1", Buffer.from("not a photo"))).status).toBe(400);
    expect((await send("203.0.113.1", Buffer.alloc(0))).status).toBe(400);
    expect((await send("203.0.113.1", PNG, "text/html")).status).toBe(400);
    for (const [key, count] of kept)
      if (key.includes("-day:")) expect(mocks.counts.get(key)).toBe(count);
    expect(mocks.stageFormUpload).toHaveBeenCalledTimes(1);
  });

  it("can't be used up by one visitor", async () => {
    const answers: number[] = [];
    for (let sent = 0; sent < 1_200; sent += 1) {
      if (sent % 40 === 0) laterThatDay();
      answers.push((await send("203.0.113.1")).status);
    }
    expect(answers.filter((status) => status === 201)).toHaveLength(200);
    laterThatDay();
    expect((await send("203.0.113.2")).status).toBe(201);
  });

  it("are counted by network where one visitor has many addresses", async () => {
    let stored = 0;
    for (let sent = 0; sent < 300; sent += 1) {
      if (sent % 40 === 0) laterThatDay();
      const response = await send(`2001:db8:1:2::${sent.toString(16)}`);
      if (response.status === 201) stored += 1;
    }
    expect(stored).toBe(200);
    laterThatDay();
    expect((await send("2001:db8:1:3::1")).status).toBe(201);
  });

  it("aren't shared by everyone behind a proxy that hides their addresses", async () => {
    let stored = 0;
    for (let sent = 0; sent < 300; sent += 1) {
      if (sent % 40 === 0) laterThatDay();
      if ((await send("172.17.0.1")).status === 201) stored += 1;
    }
    expect(stored).toBe(300);
  });

  it("end at a number that storage can hold", async () => {
    let stored = 0;
    for (let sent = 0; sent < 1_100; sent += 1) {
      if (sent % 40 === 0) laterThatDay();
      const response = await send(`203.0.113.${sent % 200}`);
      if (response.status === 201) stored += 1;
    }
    expect(stored).toBe(1_000);
  });
});

it("a form's fourth file at once waits, without a database connection", async () => {
  let storeOthers!: () => void;
  const others = new Promise<void>((resolve) => {
    storeOthers = resolve;
  });
  for (let file = 1; file <= 3; file += 1)
    void withStoringSlot(`form:${link}`, () => others);

  const before = mocks.transactions;
  const sending = send("203.0.113.1");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(mocks.transactions).toBe(before);

  storeOthers();
  expect((await sending).status).toBe(201);
});
