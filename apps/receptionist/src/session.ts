import { createHash } from "node:crypto";
import { receptionistEventSchema, type InternalResponse, type ReceptionistEvent } from "@openpims/receptionist";
import type { OpenVpmClient } from "./openvpm.js";
import { DiskOutbox, type CallOutbox, type Ownership } from "./outbox.js";
import { greetingEvent, sessionConfiguration } from "./prompt.js";
import type { ProviderEvent, VoiceConnection, VoiceProvider } from "./provider.js";

type Admission = Extract<InternalResponse, { status: "admitted" }>;
type Reason = NonNullable<CallOutbox["terminal"]>["reason"];
const durableTypes = new Set([
  "session.updated", "error", "conversation.item.input_audio_transcription.completed",
  "response.output_audio_transcript.done", "response.audio_transcript.done", "conversation.item.truncated",
  "response.function_call_arguments.done", "response.done",
]);
const identity = (value: string) => createHash("sha256").update(value).digest("hex");
const idString = (value: unknown): string | null => typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null;

export class CallSession {
  readonly ownership: Ownership;
  private connection: VoiceConnection | null = null;
  private queue: Promise<void> = Promise.resolve();
  private effects: Promise<void> = Promise.resolve();
  private stopPromise: Promise<void> | null = null;
  private stopping = false;
  private greeted = false;
  private hasToolOutputs = false;
  private queued = 0;
  private readonly toolResults = new Map<string, Record<string, unknown>>();
  private readonly pendingTools = new Set<string>();
  private readonly truncatedItems = new Set<string>();
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private durationTimer?: ReturnType<typeof setTimeout>;
  private setupTimer?: ReturnType<typeof setTimeout>;
  private heartbeatRunning = false;
  private transferPending = false;
  private activeTransfer: Promise<void> | null = null;
  private pendingTransferOutcome: { eventId: string; event: ReceptionistEvent } | null = null;
  private closedDuringTransfer = false;
  private confirmedTransfer = false;
  private transferCompletedAt: number | null = null;
  private uncertainTransfer = false;
  private receivingClosed = false;
  private readonly unpersisted = new Map<string, ReceptionistEvent>();
  private ingestionWrite: Promise<void> = Promise.resolve();

  constructor(
    readonly providerCallId: string,
    private readonly admission: Admission,
    workerId: string,
    private readonly client: OpenVpmClient,
    private readonly provider: VoiceProvider,
    private readonly outbox: DiskOutbox,
    private readonly finished: (session: CallSession) => void,
    private readonly report: (code: string) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.ownership = { callId: admission.callId, leaseToken: admission.leaseToken, workerId };
  }

  async start(): Promise<void> {
    const deadline = Date.parse(this.admission.startedAt) + this.admission.config.maxCallSeconds * 1000;
    const remaining = deadline - this.now();
    if (!Number.isFinite(remaining) || remaining <= 0) { await this.stop("duration_limit"); return; }
    this.durationTimer = setTimeout(() => void this.stop("duration_limit"), remaining);
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), 20_000);
    this.setupTimer = setTimeout(() => void this.stop("failed"), 15_000);
    try {
      const connection = await this.provider.connect(this.providerCallId, {
        event: (event) => this.enqueue(event),
        closed: () => {
          if (this.transferPending) this.closedDuringTransfer = true;
          else void this.stop("completed");
        },
        failed: () => void this.stop("failed"),
      });
      this.connection = connection;
      if (this.stopping) { connection.close(); return; }
      connection.send(sessionConfiguration(this.admission.config));
    } catch { await this.stop("failed"); }
  }

  private enqueue(event: ProviderEvent): void {
    if (this.receivingClosed || !durableTypes.has(event.type)) return;
    this.queued++;
    if (this.queued > 128) { this.closeConnection(); void this.stop("failed"); }
    this.queue = this.queue.then(async () => {
      try { await this.handle(event); }
      finally { this.queued--; }
    }).catch(() => { this.report("call_event_delivery_failed"); void this.stop("failed"); });
  }

  /** Disk ingestion is independent of provider actions and HTTP delivery. */
  async drainReceived(): Promise<void> { await this.queue; }
  /** Test/drain hook including effects that may enqueue further delivery. */
  async drain(): Promise<void> {
    await this.queue;
    let effects;
    do { effects = this.effects; await effects; } while (effects !== this.effects);
  }

  private effect(action: () => Promise<void> | void): void {
    this.effects = this.effects.then(async () => {
      if (!this.stopping) await action();
    }).catch(() => { this.report("call_event_delivery_failed"); void this.stop("failed"); });
  }

  private async record(eventId: string, event: ReceptionistEvent): Promise<void> {
    const received = receptionistEventSchema.parse(event);
    const existing = this.unpersisted.get(eventId);
    if (existing && JSON.stringify(existing) !== JSON.stringify(received)) throw new Error("Received event identity conflict");
    this.unpersisted.set(eventId, received);
    await this.writeReceived();
    this.effect(() => this.outbox.flush(this.client, this.ownership));
  }
  private writeReceived(): Promise<void> {
    const write = this.ingestionWrite.catch(() => undefined).then(async () => {
      // Every new event queues behind earlier unpersisted evidence. A failed
      // message write must not be overtaken by a later transcript or outcome.
      for (const [eventId, event] of this.unpersisted) {
        await this.outbox.append(this.ownership.callId, eventId, event);
        this.unpersisted.delete(eventId);
      }
    });
    this.ingestionWrite = write;
    return write;
  }
  private send(value: Record<string, unknown>): void {
    if (!this.stopping) {
      if (!this.connection) throw new Error("Call not connected");
      this.connection.send(value);
    }
  }
  private eventIdentity(event: ProviderEvent): string {
    return `provider:${identity(idString(event.event_id) ?? JSON.stringify(event))}`;
  }

  private async handle(event: ProviderEvent): Promise<void> {
    if (event.type === "error") { if (!this.stopping) throw new Error("Provider error"); return; }
    if (event.type === "session.updated") {
      if (!this.greeted) {
        this.greeted = true;
        clearTimeout(this.setupTimer);
        this.send(greetingEvent(this.admission.config));
      }
      return;
    }
    if (event.type === "conversation.item.truncated") {
      const itemId = idString(event.item_id);
      if (!itemId) return;
      this.truncatedItems.add(itemId);
      // The provider supplies an audio boundary, not a reliable text boundary.
      // Never display unheard text by estimating a character offset.
      await this.record(this.eventIdentity(event), { type: "transcript", itemId: identity(itemId), role: "assistant", text: "[Interrupted; unplayed speech omitted.]" });
      return;
    }
    if (event.type === "conversation.item.input_audio_transcription.completed" || event.type === "response.output_audio_transcript.done" || event.type === "response.audio_transcript.done") {
      const itemId = idString(event.item_id);
      if (!itemId || typeof event.transcript !== "string" || this.truncatedItems.has(itemId)) return;
      const text = event.transcript;
      if (text.length > 12000) throw new Error("Transcript size limit exceeded");
      await this.record(this.eventIdentity(event), { type: "transcript", itemId: identity(itemId), role: event.type === "conversation.item.input_audio_transcription.completed" ? "caller" : "assistant", text });
      return;
    }
    if (event.type === "response.function_call_arguments.done") {
      await this.tool(event);
      return;
    }
    if (event.type === "response.done") {
      const response = event.response as { usage?: { input_token_details?: { audio_tokens?: number; text_tokens?: number }; output_token_details?: { audio_tokens?: number; text_tokens?: number } } } | undefined;
      const usage = response?.usage;
      const candidate = receptionistEventSchema.safeParse({
        type: "usage", inputAudioTokens: usage?.input_token_details?.audio_tokens,
        inputTextTokens: usage?.input_token_details?.text_tokens, outputAudioTokens: usage?.output_token_details?.audio_tokens,
        outputTextTokens: usage?.output_token_details?.text_tokens,
      });
      if (candidate.success && Object.values(candidate.data).some((value) => typeof value === "number")) await this.record(this.eventIdentity(event), candidate.data);
      // xAI can emit parallel tools in one response. All outputs precede this
      // response.done boundary; send one continuation after persisting them.
      this.effect(() => {
        if (this.hasToolOutputs) { this.hasToolOutputs = false; this.send({ type: "response.create" }); }
      });
    }
  }

  private async tool(event: ProviderEvent): Promise<void> {
    const toolCallId = idString(event.call_id);
    if (!toolCallId || typeof event.name !== "string" || typeof event.arguments !== "string" || event.arguments.length > 16000) throw new Error("Invalid tool event");
    const cached = this.toolResults.get(toolCallId);
    if (cached) { this.toolOutput(toolCallId, cached); return; }
    if (this.pendingTools.has(toolCallId)) return;
    if (this.toolResults.size >= 100) throw new Error("Tool limit exceeded");
    let args: unknown;
    try { args = JSON.parse(event.arguments); }
    catch { this.toolOutput(toolCallId, { saved: false, error: "Invalid request details. Ask the caller to clarify." }); return; }
    const eventId = `tool:${identity(toolCallId)}`;
    if (event.name === "take_message" || event.name === "request_appointment") {
      const parsed = receptionistEventSchema.safeParse({ ...(args && typeof args === "object" ? args : {}), type: event.name === "take_message" ? "message" : "appointment_request" });
      if (!parsed.success || (parsed.data.type !== "message" && parsed.data.type !== "appointment_request")) {
        this.toolOutput(toolCallId, { saved: false, error: "Check the caller's name, confirmed message, and international callback number (or null)." });
        return;
      }
      await this.record(eventId, parsed.data);
      const result = { saved: true, booked: false, nextStep: "Practice staff will review and follow up. No appointment is confirmed." };
      this.toolResults.set(toolCallId, result); this.toolOutput(toolCallId, result); return;
    }
    if (event.name === "transfer_to_staff") {
      if (this.stopping) return; // Drain received messages, never start a new phone action after shutdown.
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 0 || !this.admission.config.transferNumber) {
        this.toolOutput(toolCallId, { transferred: false, error: "Staff transfer is unavailable. Offer to take a message." }); return;
      }
      await this.record(`${eventId}:requested`, { type: "transfer", state: "requested" });
      this.pendingTools.add(toolCallId);
      this.effect(async () => {
        await this.outbox.beginTransfer(this.ownership.callId);
        if (this.stopping) return;
        this.activeTransfer = this.transfer(toolCallId, eventId);
        try { await this.activeTransfer; }
        finally { this.activeTransfer = null; this.pendingTools.delete(toolCallId); }
      });
      return;
    }
    this.toolOutput(toolCallId, { error: "This action is unavailable. Offer a message or staff transfer." });
  }

  private toolOutput(callId: string, output: Record<string, unknown>): void {
    this.effect(() => this.writeToolOutput(callId, output));
  }

  private writeToolOutput(callId: string, output: Record<string, unknown>): void {
    this.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output: JSON.stringify(output) } });
    this.hasToolOutputs = true;
  }

  private async transfer(toolCallId: string, eventId: string): Promise<void> {
    this.transferPending = true;
    try {
      let result: "connected" | "failed" | "unknown";
      try { result = await this.provider.transfer(this.providerCallId, this.admission.config.transferNumber!); }
      catch { result = "unknown"; }
      this.uncertainTransfer = result === "unknown";
      // A stop request does not erase a REFER outcome. Finalization waits for
      // this bounded operation before deciding whether hangup is appropriate.
      if (result === "connected") {
        this.confirmedTransfer = true;
        this.transferCompletedAt = this.now();
        this.pendingTransferOutcome = { eventId: `${eventId}:connected`, event: { type: "transfer", state: "connected" } };
        await this.persistTransferOutcome();
        this.toolResults.set(toolCallId, { transferred: true });
        void this.stop("transferred", true);
        return;
      }
      this.pendingTransferOutcome = { eventId: `${eventId}:${result}`, event: { type: "transfer", state: result, detail: result === "failed" ? "Staff could not be reached." : "Transfer outcome could not be confirmed." } };
      await this.persistTransferOutcome();
      if (result === "unknown") { void this.stop("failed"); return; }
      const output = { transferred: false, error: "Staff could not be reached. The caller is still with you; offer to save a message." };
      this.toolResults.set(toolCallId, output);
      if (this.closedDuringTransfer) void this.stop("completed");
      else this.writeToolOutput(toolCallId, output);
    } finally { this.transferPending = false; }
  }

  private async persistTransferOutcome(): Promise<void> {
    if (!this.pendingTransferOutcome) return;
    await this.record(this.pendingTransferOutcome.eventId, this.pendingTransferOutcome.event);
    this.pendingTransferOutcome = null;
  }

  async heartbeat(): Promise<void> {
    if (this.stopping || this.heartbeatRunning) return;
    this.heartbeatRunning = true;
    try {
      const result = await this.client.request({ action: "heartbeat", ...this.ownership });
      if (result.status !== "continue") await this.stop("admission_revoked");
    } catch { await this.stop("failed"); }
    finally { this.heartbeatRunning = false; }
  }

  stop(reason: Reason, transferred = false): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    clearInterval(this.heartbeatTimer); clearTimeout(this.durationTimer); clearTimeout(this.setupTimer);
    this.stopPromise = Promise.resolve().then(() => this.finalize(this.confirmedTransfer ? "transferred" : reason, transferred || this.confirmedTransfer));
    return this.stopPromise;
  }

  private terminal(reason: Reason, endedAt = this.now()): NonNullable<CallOutbox["terminal"]> {
    return { reason, durationSeconds: Math.max(0, Math.min(86400, Math.ceil((endedAt - Date.parse(this.admission.startedAt)) / 1000))), usageVerified: reason !== "recovered", providerTerminated: true };
  }

  private async persistReceived(): Promise<void> {
    let reported = false;
    while (true) {
      try {
        await this.writeReceived();
        await this.persistTransferOutcome();
        return;
      } catch {
        if (!reported) { this.report("received_evidence_storage_pending"); reported = true; }
        // Keep this supervised session and its shutdown promise alive while
        // received evidence exists only in memory. Never settle around it.
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  private async finalize(reason: Reason, transferred: boolean): Promise<void> {
    try {
      // Ingestion contains only local writes, so an API outage cannot leave
      // already-received messages behind an HTTP retry or pending REFER.
      await this.queue;
      // The provider outcome is recorded in memory before disk writes begin.
      // A full disk must not skip hangup of a failed transfer, nor cause a
      // confirmed answered staff leg to be hung up. Retry persistence only
      // after deciding call control from the actual provider outcome.
      try { await this.activeTransfer; }
      catch { this.report("transfer_outcome_persistence_pending"); }
      if (this.confirmedTransfer) { reason = "transferred"; transferred = true; }
      let terminated = transferred;
      if (!terminated && !this.uncertainTransfer) {
        try { terminated = await this.provider.hangup(this.providerCallId); }
        catch { this.report("call_termination_unconfirmed"); }
      }
      // Storage retry time is not call duration. Preserve the observed end
      // boundary before waiting for the receipt queue to become durable.
      const terminal = this.terminal(reason, this.transferCompletedAt ?? this.now());
      this.closeConnection();
      // Events received while REFER was pending also belong to this drain.
      await this.queue;
      await this.persistReceived();
      if (this.uncertainTransfer) {
        this.report("transfer_outcome_unconfirmed");
        // Deliver evidence without completing the call or clearing the hold.
        // A timeout may hide an answered staff leg. Recovery must not hang up.
        await this.outbox.flush(this.client, this.ownership);
        return;
      }
      if (!terminated) { this.report("call_termination_unconfirmed"); return; }
      // A transient terminal write must not erase an observed successful
      // transfer. The durable transfer hold remains until this write succeeds.
      let terminalFailureReported = false;
      while (true) {
        try { await this.outbox.recordTerminal(this.ownership, terminal); break; }
        catch {
          if (!terminalFailureReported) { this.report("terminal_evidence_storage_pending"); terminalFailureReported = true; }
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
      await this.outbox.settle(this.client, this.ownership, terminal);
    } catch { this.report("call_settlement_pending"); }
    finally { this.closeConnection(); this.finished(this); }
  }

  private closeConnection(): void {
    this.receivingClosed = true;
    const connection = this.connection;
    this.connection = null;
    connection?.close();
  }
}
