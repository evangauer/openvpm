import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InternalRequest, InternalResponse } from "@openpims/receptionist";
import { HttpOpenVpmClient, type OpenVpmClient } from "../src/openvpm.js";
import { DiskOutbox } from "../src/outbox.js";
import type { VoiceProvider } from "../src/provider.js";
import { CallSupervisor } from "../src/supervisor.js";
import type { IncomingCall } from "../src/webhook.js";

const call: IncomingCall = { providerCallId: "synthetic-call", calledNumber: "+12025550123", callerNumber: null, webhookEventId: "synthetic-webhook" };
const callId = "11111111-1111-4111-8111-111111111111";
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const run of cleanup.splice(0).reverse()) await run(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function admission(leaseToken: string): Extract<InternalResponse, { status: "admitted" }> {
  return {
    status: "admitted", callId, leaseToken, startedAt: new Date().toISOString(), leaseExpiresAt: new Date(Date.now() + 90000).toISOString(),
    config: { practiceName: "Synthetic clinic", locationName: "Main", timezone: "UTC", hours: "", greeting: "Hello", instructions: "", transferNumber: null, voice: "Ara", maxCallSeconds: 60 },
  };
}

async function fixture(client: OpenVpmClient) {
  const directory = await mkdtemp(join(tmpdir(), "openvpm-admission-test-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const outbox = new DiskOutbox(directory); await outbox.initialize();
  const provider: VoiceProvider = {
    connect: vi.fn(async () => ({ send: vi.fn(), close: vi.fn() })),
    hangup: vi.fn(async () => true),
    transfer: vi.fn(async () => "failed" as const),
  };
  const supervisor = new CallSupervisor(client, provider, outbox, vi.fn());
  cleanup.push(() => supervisor.shutdown());
  return { outbox, provider, supervisor };
}

describe("admission ownership and shutdown", () => {
  it("reconciles a committed admission with a lost HTTP ACK without opening an unmanaged session", async () => {
    const requests: InternalRequest[] = [];
    let original: Extract<InternalRequest, { action: "admit" }> | undefined;
    let admittedAt: string;
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(init!.body as string) as InternalRequest;
      requests.push(request);
      if (request.action === "admit") {
        if (!original) {
          original = request;
          admittedAt = new Date().toISOString();
          throw new Error("ACK lost after admission committed");
        }
        expect(request).toEqual(original);
        return Response.json({ status: "admission_recovery", callId, leaseToken: request.admissionToken, startedAt: admittedAt, maxCallSeconds: 60 });
      }
      return Response.json({ status: "completed" });
    });
    const f = await fixture(new HttpOpenVpmClient("https://clinic.example", "synthetic-token", fetcher));
    expect(await f.supervisor.receive(call)).toBe("denied");
    expect(requests.filter((request) => request.action === "admit")).toHaveLength(2);
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(f.provider.hangup).toHaveBeenCalledExactlyOnceWith(call.providerCallId);
    expect(f.supervisor.sessions.size).toBe(0);
    expect(requests.find((request) => request.action === "complete")).toMatchObject({
      callId, leaseToken: original!.admissionToken, reason: "recovered", usageVerified: false, providerTerminated: true, durationSeconds: 60,
    });
    expect(await f.outbox.pendingCount()).toBe(0);
  });

  it("does not terminate a duplicate owned by another attempt or worker", async () => {
    const f = await fixture({ request: vi.fn(async () => ({ status: "duplicate" as const })) });
    expect(await f.supervisor.receive(call)).toBe("duplicate");
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(f.provider.hangup).not.toHaveBeenCalled();
    expect(await f.outbox.pendingCount()).toBe(0);
  });

  it("does not hang up an unknown or transferred call when the admission authority is unreachable", async () => {
    const f = await fixture({ request: vi.fn(async () => { throw new Error("Admission unavailable"); }) });
    await expect(f.supervisor.receive(call)).rejects.toThrow("Call unavailable");
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(f.provider.hangup).not.toHaveBeenCalled();
    expect(await f.outbox.pendingCount()).toBe(0);
  });

  it("waits for an in-flight admission and terminates it without connecting after shutdown starts", async () => {
    const reply = deferred<InternalResponse>();
    const requests: InternalRequest[] = [];
    const client: OpenVpmClient = { request: async (request) => {
      requests.push(request);
      return request.action === "admit" ? reply.promise : { status: "completed" };
    } };
    const f = await fixture(client);
    const receiving = f.supervisor.receive(call);
    let stopped = false;
    const stopping = f.supervisor.shutdown().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    const request = requests[0] as Extract<InternalRequest, { action: "admit" }>;
    reply.resolve(admission(request.admissionToken));
    expect(await receiving).toBe("denied");
    await stopping;
    expect(stopped).toBe(true);
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(f.provider.hangup).toHaveBeenCalledExactlyOnceWith(call.providerCallId);
    expect(f.supervisor.sessions.size).toBe(0);
    expect(requests.find((item) => item.action === "complete")).toMatchObject({ callId, providerTerminated: true });
    expect(await f.outbox.pendingCount()).toBe(0);
    await expect(f.supervisor.receive({ ...call, providerCallId: "later-call" })).rejects.toThrow("stopping");
  });

  it("rechecks shutdown after durable outbox creation too", async () => {
    const client: OpenVpmClient = { request: async (request) => request.action === "admit" ? admission(request.admissionToken) : { status: "completed" } };
    const f = await fixture(client);
    const created = deferred<void>();
    const release = deferred<void>();
    const create = f.outbox.create.bind(f.outbox);
    vi.spyOn(f.outbox, "create").mockImplementation(async (...args) => { await create(...args); created.resolve(); await release.promise; });
    const receiving = f.supervisor.receive(call);
    await created.promise;
    const stopping = f.supervisor.shutdown();
    release.resolve();
    expect(await receiving).toBe("denied");
    await stopping;
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(f.provider.hangup).toHaveBeenCalledOnce();
    expect(await f.outbox.pendingCount()).toBe(0);
  });

  it("coalesces concurrent local webhooks and never opens a second active session", async () => {
    const reply = deferred<InternalResponse>();
    const request = vi.fn(async (value: InternalRequest): Promise<InternalResponse> => value.action === "admit" ? reply.promise : { status: "completed" });
    const f = await fixture({ request });
    const first = f.supervisor.receive(call);
    const second = f.supervisor.receive(call);
    expect(request).toHaveBeenCalledOnce();
    const incoming = request.mock.calls[0][0] as Extract<InternalRequest, { action: "admit" }>;
    reply.resolve(admission(incoming.admissionToken));
    expect(await first).toBe("started");
    expect(await second).toBe("duplicate");
    expect(await f.supervisor.receive(call)).toBe("duplicate");
    expect(request).toHaveBeenCalledOnce();
    expect(f.provider.connect).toHaveBeenCalledOnce();
    expect(f.supervisor.sessions.size).toBe(1);
    expect(f.provider.hangup).not.toHaveBeenCalled();
  });
});
