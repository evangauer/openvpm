import { randomBytes } from "node:crypto";
import type { InternalResponse } from "@openpims/receptionist";
import type { OpenVpmClient } from "./openvpm.js";
import { DiskOutbox } from "./outbox.js";
import type { VoiceProvider } from "./provider.js";
import { CallSession } from "./session.js";
import type { IncomingCall } from "./webhook.js";

export class CallSupervisor {
  readonly workerId: string;
  readonly sessions = new Map<string, CallSession>();
  private recoveryRunning = false;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private readonly admissions = new Map<string, Promise<"started" | "duplicate" | "denied">>();
  constructor(
    private readonly client: OpenVpmClient,
    private readonly provider: VoiceProvider,
    private readonly outbox: DiskOutbox,
    private readonly report: (code: string) => void,
  ) { this.workerId = outbox.workerId; }

  private async rejectCall(providerCallId: string): Promise<boolean> {
    await this.outbox.deferHangup(providerCallId);
    const ended = await this.provider.hangup(providerCallId);
    if (ended) await this.outbox.retryHangups(async (id) => id === providerCallId);
    return ended;
  }

  receive(call: IncomingCall): Promise<"started" | "duplicate" | "denied"> {
    const pending = this.admissions.get(call.providerCallId);
    if (pending) return pending.then((result) => result === "started" ? "duplicate" : result);
    if (this.sessions.has(call.providerCallId)) return Promise.resolve("duplicate");
    // Do not claim or terminate an unknown call during shutdown. A webhook
    // error permits retry by a serving worker, which establishes ownership.
    if (this.shuttingDown) return Promise.reject(new Error("Call service is stopping"));
    const admission = this.receiveOnce(call);
    this.admissions.set(call.providerCallId, admission);
    void admission.finally(() => {
      if (this.admissions.get(call.providerCallId) === admission) this.admissions.delete(call.providerCallId);
    }).catch(() => undefined);
    return admission;
  }

  private async receiveOnce(call: IncomingCall): Promise<"started" | "duplicate" | "denied"> {
    // The database is authoritative, including for events received by another
    // process. The local map is never used to claim a call.
    let admitted = false;
    try {
      // HttpOpenVpmClient preserves this proof across its transport retries.
      const result = await this.client.request({ action: "admit", ...call, workerId: this.workerId, admissionToken: randomBytes(32).toString("hex") });
      if (result.status === "duplicate") return "duplicate";
      if (result.status === "admission_recovery") {
        admitted = true;
        await this.reconcileAdmission(call.providerCallId, result);
        return "denied";
      }
      if (result.status !== "admitted") {
        if (!await this.rejectCall(call.providerCallId)) throw new Error("Rejected call termination unconfirmed");
        return "denied";
      }
      admitted = true;
      await this.outbox.create(result.callId, call.providerCallId, result.startedAt);
      const session = new CallSession(call.providerCallId, result, this.workerId, this.client, this.provider, this.outbox,
        (finished) => { if (this.sessions.get(call.providerCallId) === finished) this.sessions.delete(call.providerCallId); }, this.report);
      // Admission or durable storage may have finished after shutdown began.
      // This owned call still needs termination and settlement, but no socket.
      if (this.shuttingDown) { await session.stop("failed"); return "denied"; }
      this.sessions.set(call.providerCallId, session);
      // The call admission and local outbox are durable before acknowledging
      // the webhook. Failed startup enters the same termination/recovery path.
      void session.start().catch(() => this.report("call_start_failed"));
      return "started";
    } catch {
      // Without an ownership response this may be a replay for another
      // worker, or even an already-transferred call. Do not hang up an unknown
      // participant. Return an error for webhook retry; no voice socket opens.
      if (admitted) await this.rejectCall(call.providerCallId);
      this.report(admitted ? "admitted_call_recovery_pending" : "admission_unavailable");
      throw new Error("Call unavailable");
    }
  }

  private async reconcileAdmission(providerCallId: string, call: Extract<InternalResponse, { status: "admission_recovery" }>): Promise<void> {
    await this.outbox.create(call.callId, providerCallId, call.startedAt);
    if (!await this.rejectCall(providerCallId)) {
      this.report("admission_termination_unconfirmed");
      return;
    }
    // The first ACK was lost, so do not assume free or accurately observed
    // usage. Terminate now instead of leaving it unmanaged until lease expiry.
    try {
      await this.outbox.settle(this.client, { callId: call.callId, leaseToken: call.leaseToken, workerId: this.workerId }, {
        reason: "recovered", usageVerified: false, providerTerminated: true,
        durationSeconds: Math.min(86400, Math.max(call.maxCallSeconds, Math.ceil((Date.now() - Date.parse(call.startedAt)) / 1000))),
      });
    } catch { this.report("admission_settlement_pending"); }
  }

  async recover(): Promise<void> {
    if (this.recoveryRunning || this.shuttingDown) return;
    this.recoveryRunning = true;
    try {
      await this.outbox.retryHangups((id) => this.provider.hangup(id));
      await this.outbox.retrySettlements(this.client);
      const result = await this.client.request({ action: "recover", workerId: this.workerId, limit: 10 });
      if (result.status !== "recovery") throw new Error("Recovery unavailable");
      for (const call of result.calls) {
        try {
          const local = this.sessions.get(call.providerCallId);
          if (local) await local.stop("recovered");
          await this.outbox.create(call.callId, call.providerCallId, call.startedAt);
          const terminal = await this.outbox.terminalFor(call.callId);
          if (!terminal?.providerTerminated && !await this.provider.hangup(call.providerCallId)) {
            this.report("recovery_termination_unconfirmed");
            continue; // Keep admission reservation; lease will permit retry.
          }
          await this.outbox.settle(this.client, { callId: call.callId, leaseToken: call.leaseToken, workerId: this.workerId }, terminal ?? {
            reason: "recovered", usageVerified: false, providerTerminated: true,
            durationSeconds: Math.min(86400, Math.max(call.maxCallSeconds, Math.ceil((Date.now() - Date.parse(call.startedAt)) / 1000))),
          });
        } catch { this.report("recovery_settlement_pending"); }
      }
    } catch { this.report("recovery_unavailable"); }
    finally { this.recoveryRunning = false; }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = Promise.allSettled([
      ...this.admissions.values(),
      ...[...this.sessions.values()].map((session) => session.stop("failed")),
    ]).then(() => undefined);
    return this.shutdownPromise;
  }
}
