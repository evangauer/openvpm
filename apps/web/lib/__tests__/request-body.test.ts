import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseFormBody,
  readRequestBytesWithLimit,
  readRequestTextWithLimit,
  REQUEST_BODY_SILENCE_MS,
} from "../request-body";

function postRequest(body?: BodyInit) {
  return new Request("https://openvpm.test/api/example", {
    method: "POST",
    body,
  });
}

/** Sends one byte after each of the waits, then nothing more. */
function slowRequest(waits: number[], ends: boolean, cancel = vi.fn()) {
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const wait = waits.shift();
      if (wait !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, wait));
        controller.enqueue(new Uint8Array([97]));
      } else if (ends) {
        controller.close();
      } else {
        await new Promise(() => undefined);
      }
    },
    cancel,
  });
  return new Request("https://openvpm.test/api/example", {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
}

describe("capped request body reader", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for a slow sender, however long it takes in all", async () => {
    vi.useFakeTimers();
    const wait = REQUEST_BODY_SILENCE_MS - 1_000;
    const reading = readRequestTextWithLimit(
      slowRequest([wait, wait, wait], true),
      10,
    );
    await vi.advanceTimersByTimeAsync(3 * wait);
    await expect(reading).resolves.toEqual({ ok: true, text: "aaa" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up on a sender that has gone quiet", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const reading = readRequestBytesWithLimit(slowRequest([1], false, cancel), 10);
    await vi.advanceTimersByTimeAsync(REQUEST_BODY_SILENCE_MS);
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(reading).resolves.toEqual({ ok: false, reason: "incomplete" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers a sender that hangs up instead of failing", async () => {
    let pieces = 0;
    const request = new Request("https://openvpm.test/api/example", {
      method: "POST",
      body: new ReadableStream({
        pull(controller) {
          pieces += 1;
          if (pieces === 1) controller.enqueue(new Uint8Array([97]));
          else controller.error(new Error("aborted"));
        },
      }),
      duplex: "half",
    } as RequestInit);

    await expect(readRequestTextWithLimit(request, 10)).resolves.toEqual({
      ok: false,
      reason: "incomplete",
    });
  });

  it("returns exact bytes up to the byte cap", async () => {
    const result = await readRequestBytesWithLimit(postRequest("abc"), 3);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Array.from(result.bytes)).toEqual([97, 98, 99]);
    }
  });

  it("returns an empty byte array when there is no request body", async () => {
    const result = await readRequestBytesWithLimit(postRequest(), 3);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bytes.byteLength).toBe(0);
    }
  });

  it("rejects byte streams that exceed the cap", async () => {
    await expect(readRequestBytesWithLimit(postRequest("abcd"), 3)).resolves.toEqual({
      ok: false,
      reason: "too_large",
    });
  });

  it("decodes capped text from the shared byte reader", async () => {
    await expect(readRequestTextWithLimit(postRequest("plain text"), 10)).resolves.toEqual({
      ok: true,
      text: "plain text",
    });
  });
});

describe("a form that has arrived", () => {
  async function sentForm() {
    const form = new FormData();
    form.set("category", "documents");
    form.set("file", new File(["scan"], "scan.pdf", { type: "application/pdf" }));
    const request = postRequest(form);
    return { request, bytes: new Uint8Array(await request.arrayBuffer()) };
  }

  it("gives its fields and its file", async () => {
    const { request, bytes } = await sentForm();
    const form = await parseFormBody(request, bytes);
    expect(form?.get("category")).toBe("documents");
    const file = form?.get("file") as File;
    expect(file).toMatchObject({ name: "scan.pdf", type: "application/pdf" });
    expect(await file.text()).toBe("scan");
  });

  it("gives nothing when it is damaged or not a form", async () => {
    const { request, bytes } = await sentForm();
    expect(await parseFormBody(request, bytes.slice(0, -20))).toBeNull();
    expect(await parseFormBody(postRequest("text"), bytes)).toBeNull();
  });
});
