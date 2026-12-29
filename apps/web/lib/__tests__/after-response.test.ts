import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ after: vi.fn() }));
vi.mock("next/server", () => ({ after: mocks.after }));

import { runAfterResponse, runWithoutWaiting } from "@/lib/after-response";

const outsideRequest = () => {
  throw new Error("`after` was called outside a request scope.");
};

beforeEach(() => {
  mocks.after.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("runAfterResponse", () => {
  it("leaves the task for when the response has gone out", async () => {
    const task = vi.fn(async () => undefined);
    runAfterResponse("synthetic", task);
    expect(task).not.toHaveBeenCalled();
    await mocks.after.mock.calls[0]![0]();
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("runs the task outside a request too", () => {
    mocks.after.mockImplementation(outsideRequest);
    const task = vi.fn(async () => undefined);
    runAfterResponse("synthetic", task);
    expect(task).toHaveBeenCalledTimes(1);
  });
});

describe("runWithoutWaiting", () => {
  // Next.js never calls back when the browser has closed the connection first.
  it("does not depend on the response being delivered", async () => {
    let finished = false;
    runWithoutWaiting("synthetic", async () => {
      await Promise.resolve();
      finished = true;
    });
    const [kept] = mocks.after.mock.calls[0]!;
    expect(kept).toBeInstanceOf(Promise);
    await kept;
    expect(finished).toBe(true);
  });

  it("runs the task once outside a request", async () => {
    mocks.after.mockImplementation(outsideRequest);
    const task = vi.fn(async () => undefined);
    runWithoutWaiting("synthetic", task);
    await vi.waitFor(() => expect(task).toHaveBeenCalledTimes(1));
  });

  it("logs a failure without the reason, which can hold clinic data", async () => {
    runWithoutWaiting("synthetic", async () => {
      throw new Error("Synthetic owner's phone number");
    });
    await expect(mocks.after.mock.calls[0]![0]).resolves.toBeUndefined();
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ["[synthetic] background task failed"],
    ]);
  });
});
