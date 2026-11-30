import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InternalRequest, InternalResponse, ReceptionistEvent } from "@openpims/receptionist";
import type { OpenVpmClient } from "../src/openvpm.js";
import { DiskOutbox } from "../src/outbox.js";
import { inspectRecovery, reconcileCall } from "../src/reconcile.js";
import { acquireVolumeLock } from "../src/volume-lock.js";

// Fail the directory durability barrier while retaining the real file write
// and rename. A visible proof alone must never authorize a remote claim.
const storageFault = vi.hoisted(() => ({ directory: "", failures: 0, attempts: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      const file = await actual.open(...args);
      if (args[1] === "r") {
        const sync = file.sync.bind(file);
        file.sync = async () => {
          if (String(args[0]) === storageFault.directory) {
            storageFault.attempts++;
            if (storageFault.failures-- > 0) throw new Error("Synthetic directory sync failure");
          }
          await sync();
        };
      }
      return file;
    },
  };
});

const callId = "11111111-1111-4111-8111-111111111111";
const providerCallId = "synthetic-provider-call";
const startedAt = "2026-01-01T00:00:00.000Z";
const recordName = `${createHash("sha256").update(callId).digest("hex")}.json`;
const decision = { outcome: "terminated" as const, evidenceReference: "synthetic-provider-check-17" };
const message: ReceptionistEvent = { type: "message", callerName: "Synthetic Caller", callbackNumber: "+12025550123", petName: "Synthetic Pet", body: "Synthetic message received before the interruption." };
const directories: string[] = [];
afterEach(async () => {
  storageFault.directory = ""; storageFault.failures = 0; storageFault.attempts = 0;
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

class FakeOpenVpmClient implements OpenVpmClient {
  readonly requests: InternalRequest[] = [];
  readonly events = new Map<string, ReceptionistEvent>();
  readonly completions: Array<Extract<InternalRequest, { action: "complete" }>> = [];
  callStatus: "recovering" | "ended" = "recovering";
  remoteProviderId = providerCallId;
  leaseToken: string | null = null;
  liveLease = false;
  loseClaimAck = false;
  failEvent = false;
  loseEventAck: ReceptionistEvent["type"] | null = null;
  loseCompleteAck = false;
  failComplete = false;
  constructor(readonly workerId: string) {}
  request = vi.fn(async (request: InternalRequest): Promise<InternalResponse> => {
    this.requests.push(structuredClone(request));
    if (!("workerId" in request) || request.workerId !== this.workerId) return { status: "rejected", reason: "wrong_worker" };
    if (request.action === "inspect_recovery") return {
      status: "recovery_inspection", callId, providerCallId: this.remoteProviderId, startedAt,
      maxCallSeconds: 60, callStatus: this.callStatus,
      leaseExpiresAt: new Date(Date.now() + (this.liveLease ? 90_000 : -90_000)).toISOString(),
    };
    if (request.action === "claim_recovery") {
      if (this.callStatus === "ended") return { status: "completed" };
      if (this.liveLease || this.leaseToken && this.leaseToken !== request.leaseToken) return { status: "rejected", reason: "lease_active" };
      this.leaseToken = request.leaseToken;
      if (this.loseClaimAck) { this.loseClaimAck = false; throw new Error("Synthetic committed claim acknowledgement lost"); }
      return { status: "recovery_claimed", callId, providerCallId: this.remoteProviderId, startedAt, maxCallSeconds: 60, leaseToken: this.leaseToken, leaseExpiresAt: new Date(Date.now() + 90_000).toISOString() };
    }
    if (!("leaseToken" in request) || request.leaseToken !== this.leaseToken) return { status: "rejected", reason: "wrong_lease" };
    if (request.action === "event") {
      if (this.failEvent) { this.failEvent = false; throw new Error("Synthetic app outage before event commit"); }
      const previous = this.events.get(request.eventId);
      if (previous) {
        expect(request.event).toEqual(previous);
        return { status: "duplicate" };
      }
      if (this.callStatus === "ended") return { status: "rejected", reason: "call_not_active" };
      this.events.set(request.eventId, request.event);
      if (this.loseEventAck === request.event.type) { this.loseEventAck = null; throw new Error("Synthetic committed event acknowledgement lost"); }
      return { status: "recorded" };
    }
    if (request.action === "complete") {
      if (this.failComplete) { this.failComplete = false; throw new Error("Synthetic app outage before completion"); }
      this.completions.push(request);
      this.callStatus = "ended";
      if (this.loseCompleteAck) { this.loseCompleteAck = false; throw new Error("Synthetic committed completion acknowledgement lost"); }
      return { status: "completed" };
    }
    throw new Error(`Unexpected reconciliation request: ${request.action}`);
  });
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "receptionist-reconcile-test-"));
  directories.push(directory);
  const outbox = new DiskOutbox(directory);
  await outbox.initialize();
  await outbox.create(callId, providerCallId, startedAt);
  await outbox.append(callId, "synthetic-message", message);
  await outbox.append(callId, "synthetic-transcript", { type: "transcript", role: "caller", text: "Synthetic caller transcript preserved in the original outbox.", itemId: "synthetic-item" });
  return { directory, outbox, client: new FakeOpenVpmClient(outbox.workerId) };
}

async function proof(directory: string) {
  const paths = (await readdir(directory)).filter((name) => /^\.reconcile-[a-f0-9]{64}\.json$/.test(name));
  expect(paths).toHaveLength(1);
  return JSON.parse(await readFile(join(directory, paths[0]!), "utf8")) as { callId: string; workerId: string; providerCallId: string; leaseToken: string; eventId: string; outcome: string; evidenceReference: string };
}
function claims(client: FakeOpenVpmClient) { return client.requests.filter((request) => request.action === "claim_recovery"); }
function writes(client: FakeOpenVpmClient) { return client.requests.filter((request) => request.action !== "inspect_recovery"); }
async function expectDrained(f: Awaited<ReturnType<typeof fixture>>) {
  expect(await f.outbox.recoveryRecord(callId)).toBeNull();
  expect((await readdir(f.directory)).filter((name) => name.startsWith(".reconcile-"))).toEqual([]);
  expect(f.client.events.get("synthetic-message")).toEqual(message);
  expect([...f.client.events.values()].filter((event) => event.type === "reconciliation")).toHaveLength(1);
}

describe("audited reconciliation on the original worker volume", () => {
  it("refuses another worker without claiming or changing the original messages", async () => {
    const f = await fixture();
    const before = await f.outbox.recoveryRecord(callId);
    const otherWorker = new FakeOpenVpmClient("22222222-2222-4222-8222-222222222222");
    await expect(reconcileCall(otherWorker, f.directory, callId, decision)).rejects.toThrow("Call is not available to this worker");
    expect(writes(otherWorker)).toEqual([]);
    expect(await f.outbox.recoveryRecord(callId)).toEqual(before);
  });

  it("refuses a live lease and retains the exact decision for a later attempt", async () => {
    const f = await fixture(); f.client.liveLease = true;
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("active lease");
    const saved = await proof(f.directory);
    expect(f.client.events.size).toBe(0);
    expect(f.client.completions).toEqual([]);
    expect((await f.outbox.recoveryRecord(callId))?.pending).toHaveLength(2);
    f.client.liveLease = false;
    await expect(reconcileCall(f.client, f.directory, callId, decision)).resolves.toEqual({ status: "reconciled", manualDecisionRecorded: true, usage: "conservative_unverified" });
    expect(new Set(claims(f.client).map((request) => request.leaseToken))).toEqual(new Set([saved.leaseToken]));
    await expectDrained(f);
  });

  it("requires the original call outbox and matching provider identity", async () => {
    const f = await fixture();
    f.client.remoteProviderId = "different-synthetic-provider";
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("Local and remote call identity differ");
    expect(writes(f.client)).toEqual([]);
    f.client.remoteProviderId = providerCallId;
    await rm(join(f.directory, recordName));
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("Restore the original call outbox");
    expect(writes(f.client)).toEqual([]);
  });

  it("refuses maintenance while the runtime owns the volume, before any app request", async () => {
    const f = await fixture();
    const volume = await acquireVolumeLock(f.directory);
    try {
      await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("already in use");
      expect(f.client.requests).toEqual([]);
    } finally { volume.release(); }
    await expect(reconcileCall(f.client, f.directory, callId, decision)).resolves.toEqual({ status: "reconciled", manualDecisionRecorded: true, usage: "conservative_unverified" });
  });

  it.each(["claim", "event"] as const)("survives app transport exhaustion after %s and reuses the original durable proof", async (stage) => {
    const f = await fixture();
    if (stage === "claim") f.client.loseClaimAck = true;
    else f.client.failEvent = true;
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("Synthetic");
    const saved = await proof(f.directory);
    expect((await new DiskOutbox(f.directory).recoveryRecord(callId))?.pending.find((item) => item.eventId === "synthetic-message")?.event).toEqual(message);
    expect(f.client.completions).toEqual([]);
    await expect(reconcileCall(f.client, f.directory, callId, decision)).resolves.toEqual({ status: "reconciled", manualDecisionRecorded: true, usage: "conservative_unverified" });
    expect(new Set(claims(f.client).map((request) => request.leaseToken))).toEqual(new Set([saved.leaseToken]));
    expect(f.client.events.get(saved.eventId)).toEqual({ type: "reconciliation", ...decision });
    await expectDrained(f);
  });

  it.each(["message", "reconciliation"] as const)("replays a committed %s with a lost acknowledgement without dropping messages or duplicating audit evidence", async (type) => {
    const f = await fixture(); f.client.loseEventAck = type;
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("event acknowledgement lost");
    const saved = await proof(f.directory);
    const record = await new DiskOutbox(f.directory).recoveryRecord(callId);
    expect(record?.pending.some((item) => item.event.type === type)).toBe(true);
    expect(f.client.completions).toEqual([]);
    await reconcileCall(f.client, f.directory, callId, decision);
    expect(f.client.events.size).toBe(3);
    expect(f.client.events.get(saved.eventId)).toEqual({ type: "reconciliation", ...decision });
    await expectDrained(f);
  });

  it.each(["before_commit", "lost_acknowledgement"] as const)("retries completion %s with the original proof and fully delivered evidence", async (stage) => {
    const f = await fixture();
    if (stage === "before_commit") f.client.failComplete = true;
    else f.client.loseCompleteAck = true;
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("completion");
    const saved = await proof(f.directory);
    const record = await new DiskOutbox(f.directory).recoveryRecord(callId);
    expect(record).toMatchObject({ readyToSettle: true, pending: [], terminalOwnership: { leaseToken: saved.leaseToken }, terminal: { reason: "recovered", usageVerified: false } });
    expect(f.client.events.size).toBe(3);
    await reconcileCall(f.client, f.directory, callId, decision);
    expect(f.client.completions).toHaveLength(stage === "before_commit" ? 1 : 2);
    if (stage === "lost_acknowledgement") expect(f.client.completions[1]).toEqual(f.client.completions[0]);
    expect(new Set(claims(f.client).map((request) => request.leaseToken))).toEqual(new Set([saved.leaseToken]));
    await expectDrained(f);
  });


  it.each(["success", "audit_outage", "audit_lost_ack", "completion_lost_ack"] as const)("audits an ordinary ready runtime completion before manual settlement (%s)", async (stage) => {
    const f = await fixture();
    const runtimeOwner = { callId, workerId: f.outbox.workerId, leaseToken: "a".repeat(64) };
    const terminal = { reason: "transferred" as const, durationSeconds: 40, usageVerified: true, providerTerminated: true as const };
    f.client.leaseToken = runtimeOwner.leaseToken; f.client.failComplete = true;
    await expect(f.outbox.settle(f.client, runtimeOwner, terminal)).rejects.toThrow("before completion");
    expect(await f.outbox.recoveryRecord(callId)).toMatchObject({ readyToSettle: true, pending: [], terminal });
    expect([...f.client.events.values()].filter((event) => event.type === "reconciliation")).toHaveLength(0);
    // The runtime has stopped and its previous lease has expired.
    f.client.leaseToken = null;
    const confirmation = { outcome: "transferred" as const, evidenceReference: "synthetic-verified-runtime-outcome" };
    if (stage === "audit_outage") f.client.failEvent = true;
    if (stage === "audit_lost_ack") f.client.loseEventAck = "reconciliation";
    if (stage === "completion_lost_ack") f.client.loseCompleteAck = true;
    let originalProof: Awaited<ReturnType<typeof proof>> | null = null;
    if (stage !== "success") {
      await expect(reconcileCall(f.client, f.directory, callId, confirmation)).rejects.toThrow("Synthetic");
      originalProof = await proof(f.directory);
      const retained = await f.outbox.recoveryRecord(callId);
      expect(retained?.terminal).toEqual(terminal);
      if (stage !== "completion_lost_ack") {
        expect(retained).toMatchObject({ readyToSettle: false });
        expect(retained?.pending).toMatchObject([{ event: { type: "reconciliation", ...confirmation } }]);
        await f.outbox.retrySettlements(f.client);
        expect(f.client.completions).toHaveLength(0);
      }
    }
    const result = await reconcileCall(f.client, f.directory, callId, confirmation);
    expect(result).toEqual({ status: "reconciled", manualDecisionRecorded: true, usage: "verified_evidence_preserved" });
    expect([...f.client.events.values()].filter((event) => event.type === "reconciliation")).toEqual([{ type: "reconciliation", ...confirmation }]);
    expect(f.client.completions).toHaveLength(stage === "completion_lost_ack" ? 2 : 1);
    expect(f.client.completions[0]).toMatchObject(terminal);
    expect(f.client.completions.every((entry) => entry.usageVerified && entry.durationSeconds === 40)).toBe(true);
    if (originalProof) expect(new Set(claims(f.client).map((request) => request.leaseToken))).toEqual(new Set([originalProof.leaseToken]));
    const firstAudit = f.client.requests.findIndex((request) => request.action === "event" && request.event.type === "reconciliation");
    const manualCompletion = f.client.requests.findIndex((request) => request.action === "complete" && request.leaseToken !== runtimeOwner.leaseToken);
    expect(firstAudit).toBeGreaterThanOrEqual(0);
    expect(manualCompletion).toBeGreaterThan(firstAudit);
    await expectDrained(f);
  });

  it("reports an ordinary committed completion retry without claiming a manual decision was recorded", async () => {
    const f = await fixture();
    const runtimeOwner = { callId, workerId: f.outbox.workerId, leaseToken: "a".repeat(64) };
    const terminal = { reason: "completed" as const, durationSeconds: 40, usageVerified: true, providerTerminated: true as const };
    f.client.leaseToken = runtimeOwner.leaseToken; f.client.loseCompleteAck = true;
    await expect(f.outbox.settle(f.client, runtimeOwner, terminal)).rejects.toThrow("completion acknowledgement lost");
    const result = await reconcileCall(f.client, f.directory, callId, decision);
    expect(result).toEqual({ status: "completion_retried", manualDecisionRecorded: false, usage: "verified_evidence_preserved" });
    expect([...f.client.events.values()].some((event) => event.type === "reconciliation")).toBe(false);
    expect(f.client.completions).toHaveLength(2);
    expect(f.client.completions[1]).toEqual(f.client.completions[0]);
    expect(await f.outbox.recoveryRecord(callId)).toBeNull();
    expect((await readdir(f.directory)).filter((name) => name.startsWith(".reconcile-"))).toEqual([]);
  });

  it("does not infer an acknowledged manual audit solely from a local marker after remote completion", async () => {
    const f = await fixture(); f.client.failComplete = true;
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("before completion");
    const saved = await proof(f.directory);
    f.client.events.delete(saved.eventId);
    f.client.callStatus = "ended";
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("Reconciliation audit was not persisted");
    expect(f.client.completions).toHaveLength(0);
    expect(await f.outbox.recoveryRecord(callId)).toMatchObject({ readyToSettle: true, terminal: { usageVerified: false } });
    expect(await proof(f.directory)).toEqual(saved);
  });

  it("records an independently confirmed successful transfer without any telephone request", async () => {
    const f = await fixture();
    await f.outbox.beginTransfer(callId);
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No external network is allowed in this test"));
    await reconcileCall(f.client, f.directory, callId, { outcome: "transferred", evidenceReference: "synthetic-provider-transfer-confirmed" });
    expect(network).not.toHaveBeenCalled();
    expect(new Set(f.client.requests.map((request) => request.action))).toEqual(new Set(["inspect_recovery", "claim_recovery", "event", "complete"]));
    expect(f.client.completions).toMatchObject([{ reason: "transferred", usageVerified: false, providerTerminated: true }]);
    expect(f.client.completions[0]!.durationSeconds).toBeGreaterThanOrEqual(60);
    await expectDrained(f);
  });

  it.each([
    { outcome: "transferred" as const, evidenceReference: decision.evidenceReference },
    { outcome: "terminated" as const, evidenceReference: "different-synthetic-reference" },
  ])("refuses a changed pending decision $outcome / $evidenceReference", async (alternative) => {
    const f = await fixture(); f.client.loseClaimAck = true;
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow();
    const saved = await proof(f.directory);
    const count = claims(f.client).length;
    await expect(reconcileCall(f.client, f.directory, callId, alternative)).rejects.toThrow("decision differs");
    expect(claims(f.client)).toHaveLength(count);
    expect(await proof(f.directory)).toEqual(saved);
    expect(f.client.events.size).toBe(0);
  });

  it("refuses a decision conflicting with durable terminal evidence", async () => {
    const f = await fixture();
    await f.outbox.recordTerminal({ callId, workerId: f.outbox.workerId, leaseToken: "a".repeat(64) }, { reason: "transferred", durationSeconds: 45, usageVerified: true, providerTerminated: true });
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("terminal evidence conflicts");
    expect(writes(f.client)).toEqual([]);
    expect((await f.outbox.recoveryRecord(callId))?.terminal).toMatchObject({ reason: "transferred", durationSeconds: 45, usageVerified: true });
  });

  it("does not settle an ended remote call that still has undelivered local messages", async () => {
    const f = await fixture(); f.client.callStatus = "ended";
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("unresolved local data");
    expect(f.client.events.size).toBe(0);
    expect(f.client.completions).toEqual([]);
    expect((await f.outbox.recoveryRecord(callId))?.pending).toHaveLength(2);
  });

  it("fails closed when the audit event cannot fit, retaining queued caller evidence and reservation", async () => {
    const f = await fixture();
    const path = join(f.directory, recordName);
    const record = JSON.parse(await readFile(path, "utf8"));
    // Represents 998 already-delivered events plus two durable pending ones.
    await writeFile(path, JSON.stringify({ ...record, eventCount: 1000 }));
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("Call event limit reached");
    expect(f.client.events.size).toBe(0);
    expect(f.client.completions).toEqual([]);
    expect(await f.outbox.recoveryRecord(callId)).toMatchObject({ pending: record.pending, eventCount: 1000, readyToSettle: false });
    expect(await proof(f.directory)).toMatchObject(decision);
  });

  it("retries the directory sync before claiming from a visible but not yet durable proof", async () => {
    const f = await fixture();
    storageFault.directory = f.directory; storageFault.failures = 2;
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("directory sync failure");
    const saved = await proof(f.directory);
    expect(storageFault.attempts).toBe(1);
    expect(claims(f.client)).toEqual([]);
    await expect(reconcileCall(f.client, f.directory, callId, decision)).rejects.toThrow("directory sync failure");
    expect(storageFault.attempts).toBe(2);
    expect(claims(f.client)).toEqual([]);
    expect(await proof(f.directory)).toEqual(saved);
    await reconcileCall(f.client, f.directory, callId, decision);
    expect(claims(f.client)[0]?.leaseToken).toBe(saved.leaseToken);
    expect(storageFault.attempts).toBeGreaterThanOrEqual(3);
    await expectDrained(f);
  });

  it("inspects without claiming or changing the call outbox", async () => {
    const f = await fixture();
    await f.outbox.beginTransfer(callId);
    const before = await readFile(join(f.directory, recordName), "utf8");
    const result = await inspectRecovery(f.client, f.directory, callId);
    expect(result.local).toMatchObject({ transferPending: true, pending: [expect.objectContaining({ event: message }), expect.anything()] });
    expect(f.client.requests.map((request) => request.action)).toEqual(["inspect_recovery"]);
    expect(await readFile(join(f.directory, recordName), "utf8")).toBe(before);
  });

  it.each([false, true])("CLI keeps evidence private and reports the actual accounting mode (verified=%s)", async (verified) => {
    const f = await fixture();
    if (verified) {
      f.client.leaseToken = "a".repeat(64); f.client.failComplete = true;
      await expect(f.outbox.settle(f.client, { callId, workerId: f.outbox.workerId, leaseToken: f.client.leaseToken }, { reason: "transferred", durationSeconds: 40, usageVerified: true, providerTerminated: true })).rejects.toThrow("before completion");
      f.client.leaseToken = null;
    } else await f.outbox.beginTransfer(callId);
    const requests: InternalRequest[] = [];
    const server = createServer(async (incoming, outgoing) => {
      const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const request = JSON.parse(Buffer.concat(chunks).toString("utf8")) as InternalRequest;
      requests.push(request);
      outgoing.setHeader("content-type", "application/json");
      outgoing.end(JSON.stringify(await f.client.request(request)));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Synthetic app address missing");
    try {
      const env = { PATH: process.env.PATH, OPENVPM_URL: `http://127.0.0.1:${address.port}`, RECEPTIONIST_ALLOW_HTTP: "true", RECEPTIONIST_INTERNAL_TOKEN: "synthetic-cli-token-".repeat(3), RECEPTIONIST_STATE_DIR: f.directory };
      const command = ["--import", "tsx", "src/reconcile-cli.ts", "--call-id", callId];
      const { stdout } = await promisify(execFile)(process.execPath, command, { cwd: process.cwd(), env });
      expect(JSON.parse(stdout)).toMatchObject({ dryRun: true, callId, pendingEvents: verified ? 0 : 2, transferOutcomeUnconfirmed: !verified, terminalEvidencePresent: verified });
      for (const sensitive of [providerCallId, f.outbox.workerId, message.body, message.callerName, message.callbackNumber!, env.RECEPTIONIST_INTERNAL_TOKEN]) expect(stdout).not.toContain(sensitive);
      expect(requests.map((request) => request.action)).toEqual(["inspect_recovery"]);
      await expect(promisify(execFile)(process.execPath, [...command, "--outcome", "terminated", "--evidence-reference", "synthetic-ref"], { cwd: process.cwd(), env })).rejects.toMatchObject({ stderr: expect.stringContaining("Apply flag is required for a decision") });
      expect(requests).toHaveLength(1);
      const applied = await promisify(execFile)(process.execPath, [...command, "--apply", "--outcome", "transferred", "--evidence-reference", "synthetic-cli-confirmed-transfer"], { cwd: process.cwd(), env });
      expect(JSON.parse(applied.stdout)).toEqual({ callId, status: "reconciled", manualDecisionRecorded: true, usage: verified ? "verified_evidence_preserved" : "conservative_unverified", providerActions: "none" });
      for (const sensitive of [providerCallId, f.outbox.workerId, message.body, message.callerName, message.callbackNumber!, env.RECEPTIONIST_INTERNAL_TOKEN]) expect(applied.stdout).not.toContain(sensitive);
      expect(f.client.completions).toMatchObject([{ reason: "transferred", usageVerified: verified }]);
      if (verified) expect(f.client.completions[0]?.durationSeconds).toBe(40);
      await expectDrained(f);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });
});
