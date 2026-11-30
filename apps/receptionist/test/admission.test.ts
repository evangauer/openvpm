import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InternalRequest, InternalResponse } from "@openpims/receptionist";
import { HttpOpenVpmClient, type OpenVpmClient } from "../src/openvpm.js";
import { AdmissionJournal } from "../src/admissions.js";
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
  return { directory, outbox, provider, supervisor };
}

describe("admission ownership and shutdown", () => {
  it.each(["redelivery", "restart"] as const)("reuses durable proof after all three acknowledgements are lost and %s reconciles", async (mode) => {
    const requests: InternalRequest[] = [];
    let original: Extract<InternalRequest, { action: "admit" }> | undefined;
    let attempts = 0;
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(init!.body as string) as InternalRequest;
      requests.push(request);
      if (request.action === "admit") {
        original ??= request;
        if (++attempts <= 3) throw new Error("Committed admission acknowledgement lost");
        if (request.admissionToken !== original.admissionToken) return Response.json({ status: "duplicate" });
        return Response.json({ status: "admission_recovery", callId, leaseToken: request.admissionToken, startedAt: new Date().toISOString(), maxCallSeconds: 60 });
      }
      return Response.json(request.action === "recover" ? { status: "recovery", calls: [] } : { status: "completed" });
    });
    const client = new HttpOpenVpmClient("https://clinic.example", "synthetic-token", fetcher);
    const f = await fixture(client);
    await expect(f.supervisor.receive(call)).rejects.toThrow("Call unavailable");
    expect(attempts).toBe(3);
    const journal = new AdmissionJournal(f.directory, f.supervisor.workerId);
    expect(await journal.pending()).toEqual([original]);
    expect(f.provider.hangup).not.toHaveBeenCalled();
    if (mode === "restart") {
      await f.supervisor.shutdown();
      const disk = new DiskOutbox(f.directory); await disk.initialize();
      const restarted = new CallSupervisor(client, f.provider, disk, vi.fn());
      cleanup.push(() => restarted.shutdown());
      await restarted.recover();
    } else {
      expect(await f.supervisor.receive(call)).toBe("denied");
    }
    const incoming = requests.filter((request) => request.action === "admit");
    expect(incoming).toHaveLength(4);
    expect(new Set(incoming.map((request) => request.admissionToken)).size).toBe(1);
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(f.provider.hangup).toHaveBeenCalledExactlyOnceWith(call.providerCallId);
    expect(requests.find((request) => request.action === "complete")).toMatchObject({ callId, reason: "recovered", usageVerified: false, providerTerminated: true });
    expect(await journal.pending()).toEqual([]);
    expect(await f.outbox.pendingCount()).toBe(0);
  });

  it("ends a stale admission that reaches the service for the first time during periodic reconciliation", async () => {
    let offline = true;
    const request = vi.fn(async (value: InternalRequest): Promise<InternalResponse> => {
      if (offline) throw new Error("No connection before admission committed");
      if (value.action === "admit") return admission(value.admissionToken);
      return value.action === "recover" ? { status: "recovery", calls: [] } : { status: "completed" };
    });
    const f = await fixture({ request });
    await expect(f.supervisor.receive(call)).rejects.toThrow();
    offline = false;
    await f.supervisor.recover();
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(f.provider.hangup).toHaveBeenCalledOnce();
    expect(await new AdmissionJournal(f.directory, f.supervisor.workerId).pending()).toEqual([]);
  });

  it("refuses conflicting webhook identity without replacing the unresolved ownership proof", async () => {
    const request = vi.fn(async (): Promise<InternalResponse> => { throw new Error("No response"); });
    const f = await fixture({ request });
    await expect(f.supervisor.receive(call)).rejects.toThrow();
    const journal = new AdmissionJournal(f.directory, f.supervisor.workerId);
    const original = await journal.pending();
    for (const alternate of [
      { ...call, callerNumber: "+12025550188" },
      { ...call, calledNumber: "+12025550199" },
      { ...call, webhookEventId: "different-webhook" },
    ]) await expect(f.supervisor.receive(alternate)).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
    expect(await journal.pending()).toEqual(original);
    await expect(new AdmissionJournal(f.directory, "different-worker").prepare(call)).rejects.toThrow("ownership mismatch");
    expect(f.provider.hangup).not.toHaveBeenCalled();
    expect(f.provider.connect).not.toHaveBeenCalled();
  });

  it("refuses corrupt journal data before dispatch instead of generating replacement authority", async () => {
    const request = vi.fn(async (): Promise<InternalResponse> => { throw new Error("No response"); });
    const f = await fixture({ request });
    await expect(f.supervisor.receive(call)).rejects.toThrow();
    const filename = (await readdir(f.directory)).find((name) => name.endsWith(".admission"))!;
    await writeFile(join(f.directory, filename), "{broken");
    await expect(f.supervisor.receive(call)).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
    expect(await readFile(join(f.directory, filename), "utf8")).toBe("{broken");
    expect(f.provider.hangup).not.toHaveBeenCalled();
  });

  it("does not dispatch when the journal storage path is unavailable", async () => {
    const request = vi.fn(async (): Promise<InternalResponse> => ({ status: "duplicate" }));
    const f = await fixture({ request });
    await rm(f.directory, { recursive: true });
    await writeFile(f.directory, "Unavailable directory");
    await expect(f.supervisor.receive(call)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(f.provider.hangup).not.toHaveBeenCalled();
  });

  it("requires a successful directory sync before reusing a proof left visible by a failed sync", async () => {
    // Inject only the durability barrier failure, leaving the real file write
    // and rename intact. Exercise admission dispatch, not just the helper.
    const prototype = AdmissionJournal.prototype as unknown as { syncDirectory(): Promise<void> };
    const realSync = prototype.syncDirectory;
    let syncAttempts = 0;
    let durable = false;
    const sync = vi.spyOn(prototype, "syncDirectory").mockImplementation(async function (this: typeof prototype) {
      if (++syncAttempts <= 2) throw new Error("Synthetic directory sync failure");
      await realSync.call(this);
      durable = true;
    });
    cleanup.push(async () => { sync.mockRestore(); });
    let syncsAtDispatch = 0;
    const request = vi.fn(async (_request: InternalRequest): Promise<InternalResponse> => {
      expect(durable).toBe(true);
      syncsAtDispatch = syncAttempts;
      return { status: "duplicate" };
    });
    const f = await fixture({ request });
    await expect(f.supervisor.receive(call)).rejects.toThrow("Call unavailable");
    const journal = new AdmissionJournal(f.directory, f.supervisor.workerId);
    const [visibleProof] = await journal.pending();
    expect(visibleProof).toBeDefined();
    await expect(f.supervisor.receive(call)).rejects.toThrow("Call unavailable");
    expect(syncAttempts).toBe(2);
    expect(request).not.toHaveBeenCalled();
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(f.provider.hangup).not.toHaveBeenCalled();
    expect(await f.supervisor.receive(call)).toBe("duplicate");
    expect(syncsAtDispatch).toBe(3);
    expect(request).toHaveBeenCalledExactlyOnceWith(visibleProof);
    expect(await journal.pending()).toEqual([]);
  });

  it("keeps a pending transferred outcome safe when reconciling a retained journal", async () => {
    const client: OpenVpmClient = { request: vi.fn(async (request: InternalRequest): Promise<InternalResponse> => request.action === "admit"
      ? { status: "admission_recovery", callId, leaseToken: request.admissionToken, startedAt: new Date().toISOString(), maxCallSeconds: 60 }
      : request.action === "recover" ? { status: "recovery", calls: [] } : { status: "completed" }) };
    const f = await fixture(client);
    const journal = new AdmissionJournal(f.directory, f.supervisor.workerId);
    const { request } = await journal.prepare(call);
    await f.outbox.create(callId, call.providerCallId, new Date().toISOString());
    await f.outbox.recordTerminal({ callId, workerId: f.supervisor.workerId, leaseToken: request.admissionToken }, { reason: "transferred", durationSeconds: 10, usageVerified: true, providerTerminated: true });
    await f.supervisor.recover();
    expect(f.provider.hangup).not.toHaveBeenCalled();
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(await journal.pending()).toEqual([]);
  });

  it("holds unresolved transfer evidence instead of hanging up through admission reconciliation", async () => {
    const request = vi.fn(async (request: InternalRequest): Promise<InternalResponse> => request.action === "admit"
      ? { status: "admission_recovery", callId, leaseToken: request.admissionToken, startedAt: new Date().toISOString(), maxCallSeconds: 60 }
      : { status: "recovery", calls: [] });
    const f = await fixture({ request });
    const journal = new AdmissionJournal(f.directory, f.supervisor.workerId);
    await journal.prepare(call);
    await f.outbox.create(callId, call.providerCallId, new Date().toISOString());
    await f.outbox.beginTransfer(callId);
    await f.supervisor.recover();
    expect(f.provider.hangup).not.toHaveBeenCalled();
    expect(f.provider.connect).not.toHaveBeenCalled();
    expect(request.mock.calls.some(([item]) => item.action === "complete")).toBe(false);
    expect(await journal.pending()).toHaveLength(1);
    expect(await f.outbox.hasPendingTransfer(callId)).toBe(true);
  });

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
    expect(await new AdmissionJournal(f.directory, f.supervisor.workerId).pending()).toEqual([]);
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
    await vi.waitFor(() => expect(requests).toHaveLength(1));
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
    await expect(f.supervisor.receive({ ...call, calledNumber: "+12025550199" })).rejects.toThrow("identity mismatch");
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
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
    expect(await new AdmissionJournal(f.directory, f.supervisor.workerId).pending()).toEqual([]);
  });
});
