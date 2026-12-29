import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withStoringSlot, withUploadSlot } from "../upload-slots";

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** An upload that is on its way until the test finishes it. */
function upload(
  takeTurn: typeof withUploadSlot,
  sender: string,
  started: string[],
) {
  let finish!: (failure?: Error) => void;
  const outcome = new Promise<void>((resolve, reject) => {
    finish = (failure) => (failure ? reject(failure) : resolve());
  });
  const done = takeTurn(sender, () => {
    started.push(sender);
    return outcome;
  });
  return { done, finish };
}

/** How many of one phone's files start, and then how many of everyone's. */
async function startMany(takeTurn: typeof withUploadSlot) {
  const started: string[] = [];
  const phone = Array.from({ length: 12 }, () =>
    upload(takeTurn, "phone", started),
  );
  await settle();
  const perSender = started.length;
  const others = Array.from({ length: 12 }, (_, index) =>
    upload(takeTurn, `sender-${index}`, started),
  );
  await settle();
  const atOnce = started.length;

  for (const { finish } of [...phone, ...others]) finish();
  await Promise.all([...phone, ...others].map(({ done }) => done));
  expect(started).toHaveLength(24);
  return { atOnce, perSender };
}

describe("upload turns", () => {
  beforeEach(() => {
    vi.stubEnv("DATABASE_POOL_MAX", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { connections: "1", atOnce: 1, perSender: 1 },
    { connections: "5", atOnce: 3, perSender: 2 },
    { connections: "", atOnce: 6, perSender: 3 },
    { connections: "100", atOnce: 10, perSender: 5 },
  ])(
    "leave database connections for others, with DATABASE_POOL_MAX=$connections",
    async ({ connections, ...turns }) => {
      vi.stubEnv("DATABASE_POOL_MAX", connections);
      expect(await startMany(withStoringSlot)).toEqual(turns);
      // A file that is still arriving uses no connection.
      expect(await startMany(withUploadSlot)).toEqual({
        atOnce: 10,
        perSender: 4,
      });
    },
  );

  it("let others store while a slow phone is still sending", async () => {
    vi.stubEnv("DATABASE_POOL_MAX", "1");
    const started: string[] = [];
    const phone = Array.from({ length: 8 }, () =>
      upload(withUploadSlot, "phone", started),
    );
    await settle();
    expect(started).toHaveLength(4);

    const stored = await withUploadSlot("desk", () =>
      withStoringSlot("desk", async () => "stored"),
    );
    expect(stored).toBe("stored");

    for (const { finish } of phone) finish();
    await Promise.all(phone.map(({ done }) => done));
  });

  it("let one sender have a few photos on their way, and others pass", async () => {
    const started: string[] = [];
    const phone = Array.from({ length: 6 }, () =>
      upload(withStoringSlot, "phone", started),
    );
    const desk = upload(withStoringSlot, "desk", started);
    await settle();
    expect(started).toEqual(["phone", "phone", "phone", "desk"]);

    phone[0]!.finish();
    await settle();
    expect(started).toHaveLength(5);

    for (const { finish } of [...phone, desk]) finish();
    await Promise.all([...phone, desk].map(({ done }) => done));
    expect(started).toHaveLength(7);
  });

  it("are all given back, also after a failure", async () => {
    const started: string[] = [];
    const uploads = Array.from({ length: 14 }, (_, index) =>
      upload(withStoringSlot, `sender-${index}`, started),
    );
    await settle();
    expect(started).toHaveLength(6);

    uploads[0]!.finish(new Error("connection lost"));
    await expect(uploads[0]!.done).rejects.toThrow("connection lost");
    await settle();
    expect(started.slice(6)).toEqual(["sender-6"]);

    for (const { finish } of uploads.slice(1)) finish();
    await Promise.all(uploads.slice(1).map(({ done }) => done));
    expect(started).toHaveLength(14);

    const later = Array.from({ length: 6 }, (_, index) =>
      upload(withStoringSlot, `later-${index}`, started),
    );
    await settle();
    expect(started).toHaveLength(20);
    for (const { finish } of later) finish();
    await Promise.all(later.map(({ done }) => done));
  });
});
