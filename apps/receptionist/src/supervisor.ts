import type { InternalResponse } from "@openpims/receptionist";
import { isDeepStrictEqual } from "node:util";
import { AdmissionJournal } from "./admissions.js";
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
  private readonly admissions = new Map<string, { call: IncomingCall; promise: Promise<"started" | "duplicate" | "denied"> }>();
  private readonly admissionJournal: AdmissionJournal;
  constructor(
    private readonly client: OpenVpmClient,
    private readonly provider: VoiceProvider,
    private readonly outbox: DiskOutbox,
    private readonly report: (code: string) => void,
  ) {
    this.workerId = outbox.workerId;
    this.admissionJournal = new AdmissionJournal(outbox.directory, this.workerId);
  }

  private async rejectCall(providerCallId: string): Promise<boolean> {
    try { await this.outbox.deferHangup(providerCallId); }
    catch { this.report("termination_retry_storage_unavailable"); }
    const ended = await this.provider.hangup(providerCallId);
    if (ended) {
      try { await this.outbox.retryHangups(async (id) => id === providerCallId); }
      catch { this.report("termination_retry_cleanup_pending"); }
    }
    return ended;
  }

  receive(call: IncomingCall): Promise<"started" | "duplicate" | "denied"> {
    const pending = this.admissions.get(call.providerCallId);
    if (pending) {
      if (!isDeepStrictEqual(pending.call, call)) return Promise.reject(new Error("Admission identity mismatch"));
      return pending.promise.then((result) => result === "started" ? "duplicate" : result);
    }
    if (this.sessions.has(call.providerCallId)) return Promise.resolve("duplicate");
    // Do not claim or terminate an unknown call during shutdown. A webhook
    // error permits retry by a serving worker, which establishes ownership.
    if (this.shuttingDown) return Promise.reject(new Error("Call service is stopping"));
    const admission = this.receiveOnce(call);
    this.admissions.set(call.providerCallId, { call: { ...call }, promise: admission });
    void admission.finally(() => {
      if (this.admissions.get(call.providerCallId)?.promise === admission) this.admissions.delete(call.providerCallId);
    }).catch(() => undefined);
    return admission;
  }

  private async receiveOnce(call: IncomingCall): Promise<"started" | "duplicate" | "denied"> {
    // The database is authoritative, including for events received by another
    // process. The local map is never used to claim a call.
    let admitted = false;
    let terminateOnFailure = false;
    try {
      // Persist before dispatch: HTTP retries, webhook redelivery and process
      // restarts must present the same proof until this attempt is resolved.
      const proof = await this.admissionJournal.prepare(call);
      const result = await this.client.request(proof.request);
      if (result.status === "duplicate") {
        await this.admissionJournal.resolve(proof.request);
        return "duplicate";
      }
      if (result.status === "admission_recovery") {
        admitted = true;
        if (await this.reconcileAdmission(call.providerCallId, result)) await this.admissionJournal.resolve(proof.request);
        return "denied";
      }
      if (result.status === "denied") {
        if (!await this.rejectCall(call.providerCallId)) throw new Error("Rejected call termination unconfirmed");
        await this.admissionJournal.resolve(proof.request);
        return "denied";
      }
      if (result.status !== "admitted") throw new Error("Unexpected admission response");
      admitted = true;
      terminateOnFailure = true;
      await this.outbox.create(result.callId, call.providerCallId, result.startedAt);
      // A replay may have reached the service for the first time only now.
      // Never start a fresh voice session from an old unresolved admission.
      if (proof.reused) {
        terminateOnFailure = false;
        if (await this.reconcileAdmission(call.providerCallId, { ...result, status: "admission_recovery", maxCallSeconds: result.config.maxCallSeconds })) await this.admissionJournal.resolve(proof.request);
        return "denied";
      }
      // Remove the unresolved proof durably before starting a session. A
      // later journal replay must never terminate a completed staff handoff.
      await this.admissionJournal.resolve(proof.request);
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
      if (terminateOnFailure) await this.rejectCall(call.providerCallId);
      this.report(admitted ? "admitted_call_recovery_pending" : "admission_unavailable");
      throw new Error("Call unavailable");
    }
  }

  private async reconcileAdmission(providerCallId: string, call: Extract<InternalResponse, { status: "admission_recovery" }>): Promise<boolean> {
    const terminal = await this.outbox.terminalFor(call.callId);
    if (!terminal?.providerTerminated && await this.outbox.hasPendingTransfer(call.callId)) {
      this.report("transfer_outcome_unconfirmed");
      return false;
    }
    let durableCall = true;
    try { await this.outbox.create(call.callId, providerCallId, call.startedAt); }
    catch { durableCall = false; this.report("admission_call_storage_unavailable"); }
    if (!terminal?.providerTerminated && !await this.rejectCall(providerCallId)) {
      this.report("admission_termination_unconfirmed");
      return false;
    }
    if (!durableCall) return false;
    // The first ACK was lost, so do not assume free or accurately observed
    // usage. Terminate now instead of leaving it unmanaged until lease expiry.
    try {
      await this.outbox.settle(this.client, { callId: call.callId, leaseToken: call.leaseToken, workerId: this.workerId }, terminal ?? {
        reason: "recovered", usageVerified: false, providerTerminated: true,
        durationSeconds: Math.min(86400, Math.max(call.maxCallSeconds, Math.ceil((Date.now() - Date.parse(call.startedAt)) / 1000))),
      });
      return true;
    } catch { this.report("admission_settlement_pending"); return false; }
  }

  async recover(): Promise<void> {
    if (this.recoveryRunning || this.shuttingDown) return;
    this.recoveryRunning = true;
    try {
      for (const request of await this.admissionJournal.pending()) {
        if (this.shuttingDown) break;
        if (this.admissions.has(request.providerCallId) || this.sessions.has(request.providerCallId)) continue;
        const { providerCallId, calledNumber, callerNumber, webhookEventId } = request;
        try { await this.receive({ providerCallId, calledNumber, callerNumber, webhookEventId }); }
        catch { this.report("admission_reconciliation_pending"); }
      }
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
          if (!terminal?.providerTerminated && await this.outbox.hasPendingTransfer(call.callId)) {
            this.report("transfer_outcome_unconfirmed");
            continue;
          }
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
      ...[...this.admissions.values()].map((admission) => admission.promise),
      ...[...this.sessions.values()].map((session) => session.stop("failed")),
    ]).then(() => undefined);
    return this.shutdownPromise;
  }
}
