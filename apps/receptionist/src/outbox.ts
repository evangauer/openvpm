import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { receptionistEventSchema, terminalReasonSchema, type ReceptionistEvent } from "@openpims/receptionist";
import type { OpenVpmClient } from "./openvpm.js";

export type Ownership = { callId: string; leaseToken: string; workerId: string };
const recordSchema = z.object({
  callId: z.string().uuid(), providerCallId: z.string().min(1).max(200), startedAt: z.string().datetime(),
  pending: z.array(z.object({ eventId: z.string().min(1).max(200), event: receptionistEventSchema })).max(1000),
  terminal: z.object({ reason: terminalReasonSchema, durationSeconds: z.number().int().min(0).max(86400), usageVerified: z.boolean(), providerTerminated: z.literal(true) }).optional(),
  terminalOwnership: z.object({ callId: z.string().uuid(), leaseToken: z.string().regex(/^[a-f0-9]{64}$/), workerId: z.string().min(1).max(100) }).optional(),
  readyToSettle: z.boolean().default(false),
  transferPending: z.boolean().default(false),
  reconciliation: z.object({ eventId: z.string().min(1).max(200), event: receptionistEventSchema.refine((event) => event.type === "reconciliation").transform((event) => event as Extract<ReceptionistEvent, { type: "reconciliation" }>) }).optional(),
  eventCount: z.number().int().min(0).max(1000).default(0),
});
export type CallOutbox = z.infer<typeof recordSchema>;

/** Sensitive local write-ahead outbox. Mount a persistent, single-worker volume. */
export class DiskOutbox {
  readonly directory: string;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly deliveries = new Map<string, Promise<unknown>>();
  private stableWorkerId: string | null = null;
  constructor(directory: string) { this.directory = resolve(directory); }
  get workerId(): string {
    if (!this.stableWorkerId) throw new Error("Outbox has not been initialized");
    return this.stableWorkerId;
  }

  async checkStorage(): Promise<void> {
    const stat = await lstat(this.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Outbox storage unavailable");
    const probe = join(this.directory, `.probe-${randomUUID()}`);
    const file = await open(probe, "wx", 0o600);
    try { await file.writeFile("storage-check", "utf8"); await file.sync(); } finally { await file.close(); }
    await unlink(probe);
    const directory = await open(this.directory, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.directory)).isDirectory() || (await lstat(this.directory)).isSymbolicLink()) throw new Error("Outbox must be a private directory");
    await chmod(this.directory, 0o700);
    // Verify durable storage before admitting a call.
    await this.checkStorage();
    const workerPath = join(this.directory, ".worker-id");
    try {
      const workerFile = await open(workerPath, "wx", 0o600);
      try { await workerFile.writeFile(randomUUID(), "utf8"); await workerFile.sync(); } finally { await workerFile.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const workerStat = await lstat(workerPath);
    if (!workerStat.isFile() || workerStat.isSymbolicLink() || workerStat.size > 100) throw new Error("Invalid worker identity file");
    this.stableWorkerId = z.string().uuid().parse(await readFile(workerPath, "utf8"));
    const directory = await open(this.directory, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }

  private path(callId: string): string { return join(this.directory, `${createHash("sha256").update(callId).digest("hex")}.json`); }
  private async save(record: CallOutbox): Promise<void> {
    recordSchema.parse(record);
    const path = this.path(record.callId);
    const temp = `${path}.${randomUUID()}.tmp`;
    const file = await open(temp, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(record), "utf8"); await file.sync(); } finally { await file.close(); }
    await rename(temp, path);
    const directory = await open(this.directory, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
  private async load(callId: string): Promise<CallOutbox | null> {
    try {
      const path = this.path(callId);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 20_000_000) throw new Error("Invalid outbox record");
      const result = recordSchema.parse(JSON.parse(await readFile(path, "utf8")));
      if (result.callId !== callId) throw new Error("Outbox identity mismatch");
      return result;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  private async locked<T>(callId: string, action: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(callId) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(action);
    this.locks.set(callId, next);
    try { return await next; } finally { if (this.locks.get(callId) === next) this.locks.delete(callId); }
  }
  async create(callId: string, providerCallId: string, startedAt: string): Promise<void> {
    await this.locked(callId, async () => {
      const existing = await this.load(callId);
      if (existing) {
        if (existing.providerCallId !== providerCallId) throw new Error("Outbox identity mismatch");
        return;
      }
      await this.save({ callId, providerCallId, startedAt, pending: [], readyToSettle: false, transferPending: false, eventCount: 0 });
    });
  }
  async append(callId: string, eventId: string, event: ReceptionistEvent): Promise<void> {
    await this.locked(callId, async () => {
      const state = await this.load(callId);
      if (!state || state.readyToSettle) throw new Error("Call outbox unavailable");
      const duplicate = state.pending.find((item) => item.eventId === eventId);
      if (duplicate) {
        if (JSON.stringify(duplicate.event) !== JSON.stringify(event)) throw new Error("Event identity reused");
        // A prior rename can be visible even when directory fsync failed.
        // Reusing it must re-establish the same durability barrier.
        const directory = await open(this.directory, "r");
        try { await directory.sync(); } finally { await directory.close(); }
        return;
      }
      if (state.eventCount >= 1000) throw new Error("Call event limit reached");
      state.pending.push({ eventId, event: receptionistEventSchema.parse(event) });
      if (event.type === "transfer" && event.state === "failed") state.transferPending = false;
      state.eventCount++;
      await this.save(state);
    });
  }
  async ensureReconciliation(callId: string, eventId: string, event: Extract<ReceptionistEvent, { type: "reconciliation" }>): Promise<void> {
    await this.locked(callId, async () => {
      const state = await this.load(callId);
      if (!state) throw new Error("Missing call outbox");
      const evidence = { eventId, event };
      if (state.reconciliation) {
        if (JSON.stringify(state.reconciliation) !== JSON.stringify(evidence)) throw new Error("Reconciliation evidence conflicts");
      } else {
        if (state.eventCount >= 1000) throw new Error("Call event limit reached");
        state.reconciliation = evidence;
        state.pending.push(evidence);
        state.eventCount++;
      }
      state.readyToSettle = false;
      await this.save(state);
    });
  }
  async flush(client: OpenVpmClient, ownership: Ownership): Promise<void> {
    await this.delivering(ownership.callId, () => this.flushPending(client, ownership));
  }
  private async delivering<T>(callId: string, action: () => Promise<T>): Promise<T> {
    const prior = this.deliveries.get(callId) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(action);
    this.deliveries.set(callId, next);
    try { return await next; } finally { if (this.deliveries.get(callId) === next) this.deliveries.delete(callId); }
  }
  private async flushPending(client: OpenVpmClient, ownership: Ownership): Promise<void> {
    while (true) {
      const item = await this.locked(ownership.callId, async () => (await this.load(ownership.callId))?.pending[0]);
      if (!item) return;
      // Network delivery must never hold the disk mutation lock. Received
      // messages can reach durable storage while this request times out.
      const result = await client.request({ action: "event", ...ownership, ...item });
      if (result.status !== "recorded" && result.status !== "duplicate") throw new Error("Event was not persisted");
      await this.locked(ownership.callId, async () => {
        const state = await this.load(ownership.callId);
        if (!state || state.pending[0]?.eventId !== item.eventId) throw new Error("Outbox delivery order changed");
        state.pending.shift();
        await this.save(state);
      });
    }
  }
  async settle(client: OpenVpmClient, ownership: Ownership, terminal: NonNullable<CallOutbox["terminal"]>): Promise<void> {
    await this.recordTerminal(ownership, terminal);
    await this.delivering(ownership.callId, async () => {
      await this.flushPending(client, ownership);
      const terminalEvidence = await this.locked(ownership.callId, async () => {
        const state = await this.load(ownership.callId);
        if (!state || state.pending.length) throw new Error("Call is not ready to settle");
        state.terminal = state.terminal ?? terminal;
        state.terminalOwnership = ownership;
        state.readyToSettle = true;
        await this.save(state);
        return state.terminal;
      });
      const result = await client.request({ action: "complete", ...ownership, ...terminalEvidence });
      if (result.status !== "completed" && result.status !== "duplicate") throw new Error("Call settlement was not persisted");
      await this.locked(ownership.callId, () => unlink(this.path(ownership.callId)));
    });
  }
  async recordTerminal(ownership: Ownership, terminal: NonNullable<CallOutbox["terminal"]>): Promise<void> {
    await this.locked(ownership.callId, async () => {
      const state = await this.load(ownership.callId);
      if (!state) throw new Error("Missing call outbox");
      state.terminal = state.terminal ?? terminal;
      state.terminalOwnership = ownership;
      state.transferPending = false;
      await this.save(state);
    });
  }
  async beginTransfer(callId: string): Promise<void> {
    await this.locked(callId, async () => {
      const state = await this.load(callId);
      if (!state || state.readyToSettle || state.terminal) throw new Error("Call cannot transfer");
      // Persist before REFER. A crash or full disk after the provider answers
      // must not turn absent terminal evidence into permission to hang up staff.
      state.transferPending = true;
      await this.save(state);
    });
  }
  async hasPendingTransfer(callId: string): Promise<boolean> { return (await this.load(callId))?.transferPending ?? false; }
  async terminalFor(callId: string): Promise<CallOutbox["terminal"]> { return (await this.load(callId))?.terminal; }
  /** Sensitive state for the locked maintenance command; never print it. */
  async recoveryRecord(callId: string): Promise<CallOutbox | null> { return this.load(callId); }
  async pendingCount(): Promise<number> { return (await readdir(this.directory)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).length; }

  /** Handles a lost completion acknowledgement, even after process restart. */
  async retrySettlements(client: OpenVpmClient): Promise<void> {
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const path = join(this.directory, name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 20_000_000) throw new Error("Invalid outbox record");
      const record = recordSchema.parse(JSON.parse(await readFile(path, "utf8")));
      if (path !== this.path(record.callId)) throw new Error("Outbox identity mismatch");
      if (record.terminal && record.terminalOwnership && record.readyToSettle && !record.pending.length) {
        try { await this.settle(client, record.terminalOwnership, record.terminal); }
        catch { /* A taken-over lease is settled through the recovery path. */ }
      }
    }
  }

  async deferHangup(providerCallId: string): Promise<void> {
    const path = join(this.directory, `${createHash("sha256").update(providerCallId).digest("hex")}.hangup`);
    const temp = `${path}.${randomUUID()}.tmp`;
    const file = await open(temp, "wx", 0o600);
    try { await file.writeFile(JSON.stringify({ providerCallId }), "utf8"); await file.sync(); } finally { await file.close(); }
    await rename(temp, path);
    const directory = await open(this.directory, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
  async retryHangups(hangup: (providerCallId: string) => Promise<boolean>): Promise<void> {
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f0-9]{64}\.hangup$/.test(name)) continue;
      const path = join(this.directory, name); const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1000) throw new Error("Invalid termination record");
      const record = z.object({ providerCallId: z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:\-]+$/) }).strict().parse(JSON.parse(await readFile(path, "utf8")));
      if (await hangup(record.providerCallId)) await unlink(path);
    }
  }
}
