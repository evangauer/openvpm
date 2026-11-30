import { createHmac } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InternalRequest, InternalResponse, RuntimeConfig } from "@openpims/receptionist";
import { readEnvironment, type RuntimeEnvironment } from "../src/config.js";
import { HttpOpenVpmClient, type OpenVpmClient } from "../src/openvpm.js";
import { DiskOutbox } from "../src/outbox.js";
import { XaiVoiceProvider, type ProviderEvent, type VoiceConnection, type VoiceProvider } from "../src/provider.js";
import { createReceptionistServer } from "../src/server.js";
import { CallSession } from "../src/session.js";
import { CallSupervisor } from "../src/supervisor.js";
import { sipPhoneNumber, verifyIncomingCall, type IncomingCall } from "../src/webhook.js";

const directoryFault = vi.hoisted(() => ({ directory: "", failures: 0, attempts: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, async open(...args: Parameters<typeof actual.open>) {
    const file = await actual.open(...args);
    if (args[1] === "r") {
      const sync = file.sync.bind(file);
      file.sync = async () => {
        if (String(args[0]) === directoryFault.directory) {
          directoryFault.attempts++;
          if (directoryFault.failures-- > 0) throw new Error("Synthetic directory fsync failure");
        }
        await sync();
      };
    }
    return file;
  } };
});

const phone = "+12025550123";
const secret = `whsec_${Buffer.alloc(32, 17).toString("base64")}`;
const call: IncomingCall = { providerCallId: "provider_call_1", calledNumber: phone, callerNumber: "+12025550124", webhookEventId: "webhook_1" };
const callId = "11111111-1111-4111-8111-111111111111";
const leaseToken = "a".repeat(64);
const config: RuntimeConfig = { practiceName: "Example Veterinary Clinic", locationName: "Main clinic", timezone: "America/New_York", hours: "Monday through Friday 9 to 5", greeting: "How can I help?", instructions: "We provide routine veterinary appointments.", transferNumber: "+12025550125", maxCallSeconds: 60, voice: "Eve" };
const admission = () => ({ status: "admitted" as const, callId, leaseToken, leaseExpiresAt: new Date(Date.now() + 90000).toISOString(), startedAt: new Date().toISOString(), config });

class FakeClient implements OpenVpmClient {
  requests: InternalRequest[] = [];
  admitted = false;
  failEvents = false;
  failComplete = false;
  heartbeatStatus: "continue" | "stop" = "continue";
  deny = false;
  recovery: Extract<InternalResponse, { status: "recovery" }>["calls"] = [];
  async request(payload: InternalRequest): Promise<InternalResponse> {
    this.requests.push(payload);
    if (payload.action === "admit") {
      if (this.deny) return { status: "denied", reason: "disabled" };
      if (this.admitted) return { status: "duplicate" };
      this.admitted = true; return admission();
    }
    if (payload.action === "event") {
      if (this.failEvents) throw new Error("temporary outage");
      return { status: "recorded" };
    }
    if (payload.action === "complete") {
      if (this.failComplete) throw new Error("temporary outage");
      return { status: "completed" };
    }
    if (payload.action === "heartbeat") return this.heartbeatStatus === "continue" ? { status: "continue", leaseExpiresAt: new Date(Date.now() + 90000).toISOString() } : { status: "stop", reason: "disabled" };
    return { status: "recovery", calls: this.recovery };
  }
}

class FakeProvider implements VoiceProvider {
  sent: Record<string, unknown>[] = [];
  connections = 0;
  closures = 0;
  hangups: string[] = [];
  transfers: Array<[string, string]> = [];
  transferResult: "connected" | "failed" | "unknown" = "failed";
  terminated = true;
  handlers?: { event: (event: ProviderEvent) => void; closed: () => void; failed: () => void };
  async connect(_id: string, handlers: NonNullable<FakeProvider["handlers"]>): Promise<VoiceConnection> {
    this.connections++; this.handlers = handlers;
    return { send: (event) => this.sent.push(event), close: () => { this.closures++; handlers.closed(); } };
  }
  async hangup(id: string): Promise<boolean> { this.hangups.push(id); return this.terminated; }
  async transfer(id: string, number: string): Promise<"connected" | "failed" | "unknown"> { this.transfers.push([id, number]); return this.transferResult; }
  emit(event: ProviderEvent): void { this.handlers?.event(event); }
}

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const run of cleanup.splice(0).reverse()) await run(); vi.useRealTimers(); });

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "openvpm-receptionist-test-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const outbox = new DiskOutbox(directory); await outbox.initialize();
  const client = new FakeClient(); const provider = new FakeProvider(); const report = vi.fn();
  const supervisor = new CallSupervisor(client, provider, outbox, report);
  cleanup.push(() => supervisor.shutdown());
  return { directory, outbox, client, provider, report, supervisor };
}

function signedPayload(number = phone, key = secret) {
  const body = Buffer.from(JSON.stringify({ type: "realtime.call.incoming", data: { call_id: call.providerCallId, sip_headers: [{ name: "To", value: number }, { name: "From", value: call.callerNumber }] } }));
  const id = "webhook_1"; const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.from(key.slice(6), "base64")).update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`), body])).digest("base64");
  return { body, headers: { id, timestamp, signature: `v1,${signature}` } };
}

describe("webhook trust boundary", () => {
  it("verifies raw bytes, timestamp, and the exact destination's signing secret", () => {
    const { body, headers } = signedPayload();
    expect(verifyIncomingCall(body, headers, { [phone]: [secret] })).toEqual(call);
    expect(() => verifyIncomingCall(Buffer.concat([body, Buffer.from(" ")]), headers, { [phone]: [secret] })).toThrow();
    expect(() => verifyIncomingCall(body, headers, { [phone]: [secret] }, Date.now() + 301000)).toThrow();
    expect(() => verifyIncomingCall(body, headers, { [phone]: [secret] }, Date.now() - 301000)).toThrow();
    const different = signedPayload("+12025550199");
    expect(() => verifyIncomingCall(different.body, different.headers, { [phone]: [secret] })).toThrow();
    const otherSecret = `whsec_${Buffer.alloc(32, 25).toString("base64")}`;
    expect(() => verifyIncomingCall(body, headers, { [phone]: [otherSecret], "+12025550199": [secret] })).toThrow();
    expect(verifyIncomingCall(body, { ...headers, signature: `v1,invalid ${headers.signature}` }, { [phone]: [otherSecret, secret] })).toEqual(call);
  });
  it("parses E.164 and SIP headers, but not arbitrary local numbers", () => {
    expect(sipPhoneNumber('"Caller" <sip:+12025550123@carrier.example;user=phone>;tag=a')).toBe(phone);
    expect(sipPhoneNumber("tel:+12025550123;user=phone")).toBe(phone);
    expect(sipPhoneNumber("202-555-0123")).toBeNull();
  });
  it("rejects ambiguous To headers even with a valid signature", () => {
    const input = signedPayload();
    const parsed = JSON.parse(input.body.toString()); parsed.data.sip_headers.push({ name: "to", value: phone });
    const raw = Buffer.from(JSON.stringify(parsed));
    const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(Buffer.concat([Buffer.from(`${input.headers.id}.${input.headers.timestamp}.`), raw])).digest("base64");
    expect(() => verifyIncomingCall(raw, { ...input.headers, signature: `v1,${signature}` }, { [phone]: [secret] })).toThrow("Ambiguous");
  });
});

describe("environment", () => {
  const env = { OPENVPM_URL: "https://clinic.example", RECEPTIONIST_INTERNAL_TOKEN: "s".repeat(32), RECEPTIONIST_XAI_API_KEY: "x".repeat(32), RECEPTIONIST_XAI_WEBHOOK_SECRET: secret, RECEPTIONIST_XAI_PHONE_NUMBER: phone, RECEPTIONIST_STATE_DIR: "/tmp/private-state" };
  it("binds every key to a number and requires explicit insecure transport opt-in", () => {
    expect(readEnvironment(env).webhookSecrets).toEqual({ [phone]: [secret] });
    expect(() => readEnvironment({ ...env, RECEPTIONIST_XAI_PHONE_NUMBER: undefined })).toThrow();
    expect(() => readEnvironment({ ...env, OPENVPM_URL: "http://web:3000" })).toThrow();
    expect(readEnvironment({ ...env, OPENVPM_URL: "http://web:3000", RECEPTIONIST_ALLOW_HTTP: "true" }).openVpmUrl).toBe("http://web:3000");
    expect(() => readEnvironment({ ...env, OPENVPM_URL: "https://user:password@clinic.example" })).toThrow();
    expect(() => readEnvironment({ ...env, OPENVPM_URL: "https://clinic.example/other" })).toThrow();
  });
});

describe("synthetic telephone flow", () => {
  it("verifies HTTP ingress, admits once, persists a message before confirming it, and handles a failed staff handoff", async () => {
    const f = await fixture();
    const env: RuntimeEnvironment = { port: 3011, openVpmUrl: "https://example.invalid", internalToken: "s".repeat(32), apiKey: "x".repeat(32), stateDir: f.directory, webhookSecrets: { [phone]: [secret] } };
    const server = createReceptionistServer(env, f.supervisor);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing test address");
    const url = `http://127.0.0.1:${address.port}/webhooks/xai`;
    const { body, headers } = signedPayload();
    const request = () => fetch(url, { method: "POST", headers: { "content-type": "application/json", "webhook-id": headers.id, "webhook-timestamp": headers.timestamp, "webhook-signature": headers.signature }, body: body.toString() });
    expect((await request()).status).toBe(200);
    expect((await request()).status).toBe(200);
    expect(f.provider.connections).toBe(1);
    f.provider.emit({ type: "session.updated" });
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    await session.drain();
    expect(JSON.stringify(f.provider.sent)).toContain("AI receptionist");
    const message = { type: "response.function_call_arguments.done", call_id: "tool_1", name: "take_message", arguments: JSON.stringify({ callerName: "Alex", callbackNumber: "+12025550124", petName: "Milo", body: "Please call back about an appointment." }) };
    f.provider.emit(message); await session.drain();
    const recorded = f.client.requests.filter((r) => r.action === "event");
    expect(recorded.some((r) => r.action === "event" && r.event.type === "message")).toBe(true);
    expect(JSON.stringify(f.provider.sent)).toContain('\\"saved\\":true');
    f.provider.emit(message); await session.drain();
    expect(f.client.requests.filter((r) => r.action === "event" && r.event.type === "message")).toHaveLength(1);
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "tool_2", name: "transfer_to_staff", arguments: "{}" });
    f.provider.emit({ type: "response.done", response: {} }); await session.drain();
    expect(f.provider.transfers).toEqual([[call.providerCallId, config.transferNumber]]);
    expect(f.client.requests.some((r) => r.action === "event" && r.event.type === "transfer" && r.event.state === "failed")).toBe(true);
    expect(f.provider.sent.filter((item) => item.type === "response.create")).toHaveLength(1);
    await session.stop("completed");
    expect(f.client.requests.some((r) => r.action === "complete" && r.providerTerminated)).toBe(true);
    expect(await f.outbox.pendingCount()).toBe(0);
  });

  it("hangs up disabled calls without opening a paid websocket", async () => {
    const f = await fixture(); f.client.deny = true;
    expect(await f.supervisor.receive(call)).toBe("denied");
    expect(f.provider.connections).toBe(0); expect(f.provider.hangups).toEqual([call.providerCallId]);
  });

  it("never acknowledges an unpersisted message and retains a recoverable outbox on delivery failure", async () => {
    const f = await fixture(); await f.supervisor.receive(call);
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    f.client.failEvents = true;
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "message_1", name: "take_message", arguments: JSON.stringify({ callerName: "Alex", callbackNumber: null, petName: null, body: "Please call me back." }) });
    await session.drain(); await session.stop("failed");
    expect(f.provider.sent.filter((item) => item.type === "conversation.item.create")).toHaveLength(0);
    expect(f.provider.hangups).toContain(call.providerCallId);
    expect(await f.outbox.pendingCount()).toBe(1);
    const files = await readdir(f.directory); const state = await readFile(join(f.directory, files.find((name) => name.endsWith(".json"))!), "utf8");
    expect(state).toContain("Please call me back.");
    f.client.failEvents = false;
    f.client.recovery = [{ callId, leaseToken: "b".repeat(64), providerCallId: call.providerCallId, startedAt: admission().startedAt, maxCallSeconds: 60 }];
    await f.supervisor.recover();
    expect(f.client.requests.some((r) => r.action === "event" && r.leaseToken === "b".repeat(64))).toBe(true);
    expect(f.client.requests.some((r) => r.action === "complete" && r.reason === "failed" && r.providerTerminated)).toBe(true);
    expect(await f.outbox.pendingCount()).toBe(0);
  });

  it("does not claim a transfer completed without provider confirmation or accept a model-selected destination", async () => {
    const f = await fixture(); await f.supervisor.receive(call);
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "unsafe_1", name: "transfer_to_staff", arguments: '{"number":"+19005550123"}' });
    await session.drain(); expect(f.provider.transfers).toHaveLength(0);
    f.provider.transferResult = "unknown";
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "uncertain_1", name: "transfer_to_staff", arguments: "{}" });
    await session.drain(); await session.stop("failed");
    expect(f.client.requests.some((r) => r.action === "event" && r.event.type === "transfer" && r.event.state === "unknown")).toBe(true);
    expect(f.client.requests.some((r) => r.action === "event" && r.event.type === "transfer" && r.event.state === "connected")).toBe(false);
  });

  it("records a confirmed transfer without hanging up the new human leg", async () => {
    const f = await fixture(); f.provider.transferResult = "connected";
    await f.supervisor.receive(call); const session = f.supervisor.sessions.get(call.providerCallId)!;
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "transfer_1", name: "transfer_to_staff", arguments: "{}" });
    await session.drain(); await session.stop("completed");
    expect(f.provider.hangups).toHaveLength(0);
    expect(f.client.requests.some((r) => r.action === "complete" && r.reason === "transferred")).toBe(true);
  });

  it("omits unheard assistant text after interruption, including a late transcript event", async () => {
    const f = await fixture(); await f.supervisor.receive(call); const session = f.supervisor.sessions.get(call.providerCallId)!;
    f.provider.emit({ type: "response.output_audio_transcript.done", event_id: "transcript_1", item_id: "item_1", transcript: "A sentence the caller may not hear." });
    f.provider.emit({ type: "conversation.item.truncated", event_id: "truncate_1", item_id: "item_1", audio_end_ms: 500 });
    f.provider.emit({ type: "response.output_audio_transcript.done", event_id: "late_1", item_id: "item_1", transcript: "An unheard final sentence." });
    await session.drain();
    const events = f.client.requests.filter((r) => r.action === "event" && r.event.type === "transcript");
    expect(events).toHaveLength(2);
    const last = events[1]; expect(last.action === "event" && last.event.type === "transcript" && last.event.text).toContain("Interrupted");
  });

  it("stops on entitlement revocation, and never releases the reservation when hangup is unconfirmed", async () => {
    const f = await fixture(); await f.supervisor.receive(call); const session = f.supervisor.sessions.get(call.providerCallId)!;
    f.client.heartbeatStatus = "stop"; f.provider.terminated = false;
    await session.heartbeat();
    expect(f.provider.hangups).toContain(call.providerCallId);
    expect(f.client.requests.filter((r) => r.action === "complete")).toHaveLength(0);
    expect(await f.outbox.pendingCount()).toBe(1);
  });

  it("uses the original admission deadline rather than granting a new duration on reconnect", async () => {
    const f = await fixture();
    const admit = { ...admission(), startedAt: new Date(Date.now() - 61000).toISOString() };
    await f.outbox.create(callId, call.providerCallId, admit.startedAt);
    const session = new CallSession(call.providerCallId, admit, "worker", f.client, f.provider, f.outbox, () => undefined, f.report);
    await session.start();
    expect(f.provider.connections).toBe(0);
    expect(f.client.requests.some((r) => r.action === "complete" && r.reason === "duration_limit")).toBe(true);
  });

  it("drains already received transcripts and message tools when the caller disconnects", async () => {
    const f = await fixture(); await f.supervisor.receive(call); const session = f.supervisor.sessions.get(call.providerCallId)!;
    f.provider.emit({ type: "conversation.item.input_audio_transcription.completed", event_id: "final_text", item_id: "final_item", transcript: "Please ask the team to call me." });
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "final_message", name: "take_message", arguments: JSON.stringify({ callerName: "Alex", callbackNumber: null, petName: null, body: "Please call back." }) });
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "too_late_transfer", name: "transfer_to_staff", arguments: "{}" });
    await session.stop("completed");
    expect(f.client.requests.some((r) => r.action === "event" && r.event.type === "transcript")).toBe(true);
    expect(f.client.requests.some((r) => r.action === "event" && r.event.type === "message")).toBe(true);
    expect(f.provider.transfers).toHaveLength(0);
    const completionIndex = f.client.requests.findIndex((r) => r.action === "complete");
    expect(f.client.requests.slice(completionIndex).every((r) => r.action !== "event")).toBe(true);
  });

  it("persists all received messages while earlier HTTP delivery is blocked during shutdown", async () => {
    const f = await fixture(); await f.supervisor.receive(call);
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    let releaseDelivery!: () => void;
    let deliveryStarted!: () => void;
    const blocked = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    const started = new Promise<void>((resolve) => { deliveryStarted = resolve; });
    const request = f.client.request.bind(f.client);
    vi.spyOn(f.client, "request").mockImplementation(async (payload) => {
      if (payload.action === "event") { deliveryStarted(); await blocked; }
      return request(payload);
    });
    f.client.failEvents = true;
    f.provider.emit({ type: "conversation.item.input_audio_transcription.completed", event_id: "blocked_text", item_id: "first_item", transcript: "First transcript" });
    await started;
    f.provider.emit({ type: "conversation.item.input_audio_transcription.completed", event_id: "later_text", item_id: "second_item", transcript: "Second transcript" });
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "received_message", name: "take_message", arguments: JSON.stringify({ callerName: "Alex", callbackNumber: null, petName: null, body: "Do not lose this callback request." }) });
    const stopping = session.stop("failed");
    try {
      // This must complete without resolving the HTTP request, even with a
      // queue of earlier events. A restarted process can read all three.
      await session.drainReceived();
      const name = (await readdir(f.directory)).find((file) => file.endsWith(".json"))!;
      const state = JSON.parse(await readFile(join(f.directory, name), "utf8"));
      expect(state.pending.map((item: { event: { type: string } }) => item.event.type)).toEqual(["transcript", "transcript", "message"]);
      expect(JSON.stringify(state)).toContain("Do not lose this callback request.");
      expect(f.client.requests.some((item) => item.action === "complete")).toBe(false);
    } finally { releaseDelivery(); }
    await stopping;
    f.client.failEvents = false;
    const disk = new DiskOutbox(f.directory); await disk.initialize();
    const restarted = new CallSupervisor(f.client, f.provider, disk, f.report);
    f.client.recovery = [{ callId, providerCallId: call.providerCallId, leaseToken: "b".repeat(64), startedAt: admission().startedAt, maxCallSeconds: 60 }];
    await restarted.recover();
    expect(f.client.requests.filter((item) => item.action === "event" && item.leaseToken === "b".repeat(64) && item.event.type === "message")).toHaveLength(1);
    expect(await disk.pendingCount()).toBe(0);
  });

  it("retries the first received message append after an I/O failure before completing the call", async () => {
    const f = await fixture(); await f.supervisor.receive(call);
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    const append = f.outbox.append.bind(f.outbox);
    let failed = false;
    const write = vi.spyOn(f.outbox, "append").mockImplementation((id, eventId, event) => {
      if (!failed && event.type === "message") { failed = true; throw new Error("Synthetic first message append failure"); }
      return append(id, eventId, event);
    });
    try {
      f.provider.emit({ type: "response.function_call_arguments.done", call_id: "first_write_failure", name: "take_message", arguments: JSON.stringify({ callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "Keep the message whose first disk write failed." }) });
      await session.drainReceived();
      await session.stop("failed");
      expect(failed).toBe(true);
      const messages = f.client.requests.filter((item) => item.action === "event" && item.event.type === "message");
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ event: { body: "Keep the message whose first disk write failed." } });
      const complete = f.client.requests.findIndex((item) => item.action === "complete");
      expect(complete).toBeGreaterThan(f.client.requests.indexOf(messages[0]!));
      expect(f.provider.hangups).toHaveLength(1);
      expect(f.provider.closures).toBe(1);
      expect(f.supervisor.sessions.size).toBe(0);
      expect(await f.outbox.pendingCount()).toBe(0);
    } finally { write.mockRestore(); await session.stop("failed"); }
  });

  it("holds shutdown and preserves receipt order while the oldest message cannot reach disk", async () => {
    const f = await fixture(); await f.supervisor.receive(call);
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    const append = f.outbox.append.bind(f.outbox);
    const write = vi.spyOn(f.outbox, "append").mockImplementation((id, eventId, event) => {
      if (event.type === "message" && event.body === "First received message") throw new Error("Synthetic persistent first-message storage failure");
      return append(id, eventId, event);
    });
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "oldest_failed_message", name: "take_message", arguments: JSON.stringify({ callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "First received message" }) });
    f.provider.emit({ type: "conversation.item.input_audio_transcription.completed", event_id: "after_failed_message", item_id: "later_item", transcript: "Second received transcript" });
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "later_received_message", name: "take_message", arguments: JSON.stringify({ callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "Third received message" }) });
    let stopped = false;
    const shutdown = f.supervisor.shutdown().then(() => { stopped = true; });
    try {
      await session.drainReceived();
      await expect.poll(() => f.report.mock.calls.some(([code]) => code === "received_evidence_storage_pending")).toBe(true);
      expect(f.provider.hangups).toHaveLength(1);
      expect(f.provider.closures).toBe(1);
      expect(stopped).toBe(false);
      expect(f.supervisor.sessions.get(call.providerCallId)).toBe(session);
      expect(f.client.requests.filter((item) => item.action === "event" || item.action === "complete")).toEqual([]);
      expect(await f.outbox.terminalFor(callId)).toBeUndefined();
      // Later appends would otherwise succeed, but must not overtake the
      // failed oldest message in the persisted transcript/event sequence.
      expect((await f.outbox.recoveryRecord(callId))?.pending).toEqual([]);
    } finally { write.mockRestore(); await shutdown; }
    const delivered = f.client.requests.filter((item) => item.action === "event");
    expect(delivered.map((item) => item.event.type)).toEqual(["message", "transcript", "message"]);
    expect(delivered.map((item) => item.event.type === "transcript" ? item.event.text : item.event.type === "message" ? item.event.body : null)).toEqual(["First received message", "Second received transcript", "Third received message"]);
    expect(new Set(delivered.map((item) => item.eventId)).size).toBe(3);
    expect(f.client.requests.at(-1)?.action).toBe("complete");
    expect(f.supervisor.sessions.size).toBe(0);
    expect(await f.outbox.pendingCount()).toBe(0);
  });

  it("requires the directory durability barrier again before acknowledging a duplicate visible append", async () => {
    const f = await fixture(); await f.supervisor.receive(call);
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    const event = { type: "message" as const, callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "Visible rename is not a durability acknowledgement." };
    directoryFault.directory = f.directory; directoryFault.failures = 2; directoryFault.attempts = 0;
    const deliver = async () => { await f.outbox.append(callId, "fsync-retry-message", event); await f.outbox.flush(f.client, session.ownership); };
    try {
      await expect(deliver()).rejects.toThrow("directory fsync failure");
      expect((await f.outbox.recoveryRecord(callId))?.pending).toEqual([{ eventId: "fsync-retry-message", event }]);
      await expect(deliver()).rejects.toThrow("directory fsync failure");
      expect(directoryFault.attempts).toBe(2);
      expect(f.client.requests.some((item) => item.action === "event")).toBe(false);
      await deliver();
      expect(directoryFault.attempts).toBeGreaterThanOrEqual(3);
      expect((await f.outbox.recoveryRecord(callId))?.eventCount).toBe(1);
      expect(f.client.requests.filter((item) => item.action === "event")).toMatchObject([{ eventId: "fsync-retry-message", event }]);
    } finally { directoryFault.directory = ""; directoryFault.failures = 0; directoryFault.attempts = 0; await f.supervisor.shutdown(); }
  });

  it.each(["failed", "duration_limit", "admission_revoked"] as const)("preserves an answered transfer when stopping for %s during REFER", async (reason) => {
    const f = await fixture(); await f.supervisor.receive(call);
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    let resolveTransfer!: (value: "connected") => void;
    let transferStarted!: () => void;
    const started = new Promise<void>((resolve) => { transferStarted = resolve; });
    vi.spyOn(f.provider, "transfer").mockImplementation(() => {
      transferStarted();
      return new Promise((resolve) => { resolveTransfer = resolve; });
    });
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "inflight_transfer", name: "transfer_to_staff", arguments: "{}" });
    await started;
    const stopping = session.stop(reason);
    // Let finalization drain its first queue snapshot and wait for REFER.
    await Promise.resolve(); await Promise.resolve();
    // A stop request does not close receipt while REFER is still outstanding.
    f.provider.emit({ type: "conversation.item.input_audio_transcription.completed", event_id: "late_refer_transcript", item_id: "late_refer_item", transcript: "A final detail received after stopping began." });
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "message_during_transfer", name: "take_message", arguments: JSON.stringify({ callerName: "Alex", callbackNumber: null, petName: null, body: "Please tell the team." }) });
    await session.drainReceived();
    expect(f.provider.hangups).toHaveLength(0);
    resolveTransfer("connected");
    await stopping;
    expect(f.provider.hangups).toHaveLength(0);
    expect(f.client.requests.some((item) => item.action === "event" && item.event.type === "transfer" && item.event.state === "connected")).toBe(true);
    expect(f.client.requests.some((item) => item.action === "event" && item.event.type === "message")).toBe(true);
    expect(f.client.requests.some((item) => item.action === "event" && item.event.type === "transcript" && item.event.text === "A final detail received after stopping began.")).toBe(true);
    expect(f.client.requests.some((item) => item.action === "complete" && item.reason === "transferred")).toBe(true);
  });

  it.each(["failed", "unknown"] as const)("uses confirmed call control and preserves the hold after REFER returns %s", async (outcome) => {
    const f = await fixture(); await f.supervisor.receive(call);
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    let resolveTransfer!: (value: "failed" | "unknown") => void;
    let transferStarted!: () => void;
    const started = new Promise<void>((resolve) => { transferStarted = resolve; });
    vi.spyOn(f.provider, "transfer").mockImplementation(() => {
      transferStarted();
      return new Promise((resolve) => { resolveTransfer = resolve; });
    });
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "inflight_failure", name: "transfer_to_staff", arguments: "{}" });
    await started;
    const stopping = session.stop("failed");
    expect(f.provider.hangups).toHaveLength(0);
    resolveTransfer(outcome); await stopping;
    expect(f.provider.hangups).toHaveLength(outcome === "failed" ? 1 : 0);
    expect(f.provider.closures).toBe(1);
    expect(f.client.requests.some((item) => item.action === "event" && item.event.type === "transfer" && item.event.state === outcome)).toBe(true);
    expect(f.client.requests.some((item) => item.action === "complete")).toBe(outcome === "failed");
    if (outcome === "unknown") {
      expect(await f.outbox.hasPendingTransfer(callId)).toBe(true);
      expect(await f.outbox.terminalFor(callId)).toBeUndefined();
      const disk = new DiskOutbox(f.directory); await disk.initialize();
      const restarted = new CallSupervisor(f.client, f.provider, disk, f.report);
      f.client.recovery = [{ callId, providerCallId: call.providerCallId, leaseToken: "b".repeat(64), startedAt: admission().startedAt, maxCallSeconds: 60 }];
      try {
        await restarted.recover();
        expect(f.provider.hangups).toHaveLength(0);
        expect(f.client.requests.some((item) => item.action === "complete")).toBe(false);
        expect(await disk.hasPendingTransfer(callId)).toBe(true);
        expect(await disk.terminalFor(callId)).toBeUndefined();
        expect(f.report).toHaveBeenCalledWith("transfer_outcome_unconfirmed");
      } finally { await restarted.shutdown(); }
    }
  });

  it.each(["failed", "unknown", "connected"] as const)("keeps call control safe when a %s transfer outcome cannot be written", async (outcome) => {
    const f = await fixture(); await f.supervisor.receive(call);
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    let resolveTransfer!: (value: typeof outcome) => void;
    let transferStarted!: () => void;
    const started = new Promise<void>((resolve) => { transferStarted = resolve; });
    vi.spyOn(f.provider, "transfer").mockImplementation(() => {
      transferStarted();
      return new Promise((resolve) => { resolveTransfer = resolve; });
    });
    const append = f.outbox.append.bind(f.outbox);
    const write = vi.spyOn(f.outbox, "append").mockImplementation((id, eventId, event) => {
      if (event.type === "transfer" && event.state === outcome) throw new Error("Synthetic disk full");
      return append(id, eventId, event);
    });
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "disk_failure_transfer", name: "transfer_to_staff", arguments: "{}" });
    await started;
    let stopped = false;
    const stopping = session.stop("duration_limit").then(() => { stopped = true; });
    resolveTransfer(outcome);
    try {
      await expect.poll(() => f.provider.closures).toBe(1);
      await expect.poll(() => f.report.mock.calls.some(([code]) => code === "received_evidence_storage_pending")).toBe(true);
      expect(f.provider.hangups).toHaveLength(outcome === "failed" ? 1 : 0);
      expect(stopped).toBe(false);
      expect(f.supervisor.sessions.get(call.providerCallId)).toBe(session);
      expect(f.client.requests.some((item) => item.action === "complete")).toBe(false);
      expect(await f.outbox.pendingCount()).toBe(1);
      expect(await f.outbox.terminalFor(callId)).toBeUndefined();
    } finally { write.mockRestore(); resolveTransfer(outcome); await stopping; }
    expect(f.supervisor.sessions.size).toBe(0);
    expect(f.client.requests.some((item) => item.action === "event" && item.event.type === "transfer" && item.event.state === outcome)).toBe(true);
    expect(f.client.requests.some((item) => item.action === "complete")).toBe(outcome !== "unknown");
    if (outcome === "unknown") {
      expect(await f.outbox.hasPendingTransfer(callId)).toBe(true);
      expect(await f.outbox.terminalFor(callId)).toBeUndefined();
    } else {
      expect(f.client.requests.find((item) => item.action === "complete")).toMatchObject({ reason: outcome === "connected" ? "transferred" : "duration_limit" });
      expect(await f.outbox.pendingCount()).toBe(0);
    }
  });

  it("retries a transfer outcome write after termination before settling", async () => {
    const f = await fixture(); await f.supervisor.receive(call);
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    let resolveTransfer!: (value: "failed") => void;
    let transferStarted!: () => void;
    const started = new Promise<void>((resolve) => { transferStarted = resolve; });
    vi.spyOn(f.provider, "transfer").mockImplementation(() => {
      transferStarted();
      return new Promise((resolve) => { resolveTransfer = resolve; });
    });
    const append = f.outbox.append.bind(f.outbox);
    let failed = false;
    vi.spyOn(f.outbox, "append").mockImplementation((id, eventId, event) => {
      if (!failed && event.type === "transfer" && event.state === "failed") { failed = true; throw new Error("Synthetic write failure"); }
      return append(id, eventId, event);
    });
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "retry_outcome_write", name: "transfer_to_staff", arguments: "{}" });
    await started;
    const stopping = session.stop("duration_limit");
    resolveTransfer("failed"); await stopping;
    expect(f.provider.hangups).toHaveLength(1);
    expect(f.provider.closures).toBe(1);
    expect(f.client.requests.some((item) => item.action === "event" && item.event.type === "transfer" && item.event.state === "failed")).toBe(true);
    expect(f.client.requests.some((item) => item.action === "complete" && item.reason === "duration_limit")).toBe(true);
    expect(await f.outbox.pendingCount()).toBe(0);
  });

  it("preserves an answered handoff despite a transient terminal write failure", async () => {
    const f = await fixture(); f.provider.transferResult = "connected";
    await f.supervisor.receive(call); const session = f.supervisor.sessions.get(call.providerCallId)!;
    vi.spyOn(f.outbox, "recordTerminal").mockRejectedValueOnce(new Error("Synthetic terminal write failure"));
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "terminal_write_failure", name: "transfer_to_staff", arguments: "{}" });
    await session.drain(); await session.stop("failed");
    expect(f.provider.hangups).toHaveLength(0);
    expect(f.provider.closures).toBe(1);
    expect(f.client.requests.some((item) => item.action === "complete" && item.reason === "transferred")).toBe(true);
  });

  it("keeps an answered transfer supervised until terminal evidence reaches disk", async () => {
    const f = await fixture(); f.provider.transferResult = "connected";
    await f.supervisor.receive(call); const session = f.supervisor.sessions.get(call.providerCallId)!;
    const terminalWrite = vi.spyOn(f.outbox, "recordTerminal").mockRejectedValue(new Error("Synthetic persistent disk failure"));
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "uncertain_disk_transfer", name: "transfer_to_staff", arguments: "{}" });
    await session.drain();
    let stopped = false;
    const stopping = f.supervisor.shutdown().then(() => { stopped = true; });
    try {
      await expect.poll(() => f.report.mock.calls.some(([code]) => code === "terminal_evidence_storage_pending")).toBe(true);
      expect(await f.outbox.hasPendingTransfer(callId)).toBe(true);
      expect(await f.outbox.terminalFor(callId)).toBeUndefined();
      expect(f.provider.hangups).toHaveLength(0);
      expect(f.provider.closures).toBe(1);
      expect(stopped).toBe(false);
      expect(f.supervisor.sessions.get(call.providerCallId)).toBe(session);
      expect(f.client.requests.some((item) => item.action === "complete")).toBe(false);
    } finally { terminalWrite.mockRestore(); await stopping; }
    expect(f.client.requests.find((item) => item.action === "complete")).toMatchObject({ reason: "transferred" });
    expect(await f.outbox.pendingCount()).toBe(0);
    expect(f.supervisor.sessions.size).toBe(0);
  });

  it.each(["hangup", "connected transfer"] as const)("excludes ten minutes of storage retries from the observed duration after %s", async (ending) => {
    const f = await fixture();
    let clock = Date.now();
    const admitted = { ...admission(), startedAt: new Date(clock).toISOString() };
    await f.outbox.create(callId, call.providerCallId, admitted.startedAt);
    const finished = vi.fn();
    const session = new CallSession(call.providerCallId, admitted, f.outbox.workerId, f.client, f.provider, f.outbox, finished, f.report, () => clock);
    const append = f.outbox.append.bind(f.outbox);
    let releaseTransferWrite!: () => void;
    const transferWrite = new Promise<void>((resolve) => { releaseTransferWrite = resolve; });
    let transferWriteStarted = false;
    const write = vi.spyOn(f.outbox, "append").mockImplementation((id, eventId, event) => {
      if (ending === "hangup" && event.type === "message") throw new Error("Synthetic storage outage after observed call end");
      if (ending === "connected transfer" && event.type === "transfer" && event.state === "connected") {
        transferWriteStarted = true;
        // Hold the first write itself, so finalization cannot capture the
        // transfer time later after a slow disk operation has returned.
        return transferWrite.then(() => append(id, eventId, event));
      }
      return append(id, eventId, event);
    });
    let stopping: Promise<void> | undefined;
    let stopped = false;
    try {
      await session.start();
      clock += 5000;
      if (ending === "hangup") {
        f.provider.emit({ type: "response.function_call_arguments.done", call_id: "clock_message_failure", name: "take_message", arguments: JSON.stringify({ callerName: "Synthetic Caller", callbackNumber: null, petName: null, body: "Preserve this message without counting retry time as call time." }) });
      } else {
        f.provider.transferResult = "connected";
        f.provider.emit({ type: "response.function_call_arguments.done", call_id: "clock_transfer_failure", name: "transfer_to_staff", arguments: "{}" });
      }
      if (ending === "hangup") await expect.poll(() => f.report.mock.calls.some(([code]) => code === "received_evidence_storage_pending")).toBe(true);
      else await expect.poll(() => transferWriteStarted).toBe(true);
      stopping = session.stop("failed").then(() => { stopped = true; });
      expect(f.provider.closures).toBe(ending === "hangup" ? 1 : 0);
      expect(f.provider.hangups).toHaveLength(ending === "hangup" ? 1 : 0);
      expect(finished).not.toHaveBeenCalled();
      expect(stopped).toBe(false);
      expect(f.client.requests.some((item) => item.action === "complete")).toBe(false);
      clock += 600_000;
    } finally { write.mockRestore(); releaseTransferWrite(); await (stopping ?? session.stop("failed")); }
    expect(f.client.requests.filter((item) => item.action === "complete")).toMatchObject([{
      durationSeconds: 5, usageVerified: true, providerTerminated: true,
      reason: ending === "connected transfer" ? "transferred" : "failed",
    }]);
    expect(f.provider.hangups).toHaveLength(ending === "hangup" ? 1 : 0);
    expect(finished).toHaveBeenCalledOnce();
    expect(await f.outbox.pendingCount()).toBe(0);
  });

  it("closes the control socket even if hangup throws, without claiming settlement", async () => {
    const f = await fixture(); await f.supervisor.receive(call);
    const session = f.supervisor.sessions.get(call.providerCallId)!;
    vi.spyOn(f.provider, "hangup").mockRejectedValue(new Error("Synthetic provider failure"));
    await session.stop("duration_limit");
    expect(f.provider.closures).toBe(1);
    expect(f.client.requests.some((item) => item.action === "complete")).toBe(false);
    expect(await f.outbox.pendingCount()).toBe(1);
  });

  it("recovers transferred-call delivery without hanging up the staff leg, with a stable worker identity", async () => {
    const f = await fixture(); await f.supervisor.receive(call); const session = f.supervisor.sessions.get(call.providerCallId)!;
    vi.spyOn(f.provider, "transfer").mockImplementation(async () => { f.client.failEvents = true; return "connected"; });
    f.provider.emit({ type: "response.function_call_arguments.done", call_id: "connected_then_outage", name: "transfer_to_staff", arguments: "{}" });
    await session.drain(); await session.stop("failed");
    expect(f.provider.hangups).toHaveLength(0);
    expect((await f.outbox.terminalFor(callId))?.reason).toBe("transferred");
    const restartedOutbox = new DiskOutbox(f.directory); await restartedOutbox.initialize();
    const restarted = new CallSupervisor(f.client, f.provider, restartedOutbox, f.report);
    expect(restarted.workerId).toBe(f.supervisor.workerId);
    f.client.failEvents = false;
    f.client.recovery = [{ callId, providerCallId: call.providerCallId, leaseToken: "b".repeat(64), startedAt: admission().startedAt, maxCallSeconds: 60 }];
    await restarted.recover();
    expect(f.provider.hangups).toHaveLength(0);
    expect(await f.outbox.pendingCount()).toBe(0);
  });

  it("retries a lost completion acknowledgement from disk even if the server no longer lists the call for recovery", async () => {
    const f = await fixture(); await f.supervisor.receive(call); const session = f.supervisor.sessions.get(call.providerCallId)!;
    f.client.failComplete = true;
    await session.stop("completed");
    expect(await f.outbox.pendingCount()).toBe(1);
    f.client.failComplete = false;
    const restartedOutbox = new DiskOutbox(f.directory); await restartedOutbox.initialize();
    const restarted = new CallSupervisor(f.client, f.provider, restartedOutbox, f.report);
    await restarted.recover();
    expect(await f.outbox.pendingCount()).toBe(0);
    expect(f.client.requests.filter((r) => r.action === "complete")).toHaveLength(2);
    expect(f.provider.hangups).toHaveLength(1);
  });
});

describe("xAI call control", () => {
  it("uses only allowlisted telephone destinations, and never retries an uncertain REFER", async () => {
    const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response("{}", { status: 200 }));
    const provider = new XaiVoiceProvider("synthetic-key", fetcher as typeof fetch);
    expect(await provider.transfer("call_1", phone)).toBe("connected");
    expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toEqual({ target_uri: `tel:${phone}` });
    await expect(provider.transfer("call_1", "sip:attacker.example")).rejects.toThrow();
    fetcher.mockImplementation(async () => new Response("", { status: 504 }));
    expect(await provider.transfer("call_1", phone)).toBe("unknown");
    expect(fetcher).toHaveBeenCalledTimes(2);
    fetcher.mockImplementation(async () => new Response("", { status: 502 }));
    expect(await provider.transfer("call_1", phone)).toBe("failed");
  });
});

describe("OpenVPM delivery transport", () => {
  it("retries identical identities, forbids credential-bearing redirects, and validates response contracts", async () => {
    const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response('{"status":"recorded"}', { status: 200 }));
    fetcher.mockResolvedValueOnce(new Response("temporarily unavailable", { status: 503 }));
    const client = new HttpOpenVpmClient("https://clinic.example", "synthetic-internal-token", fetcher as typeof fetch);
    const request: InternalRequest = { action: "event", callId, leaseToken, workerId: "worker", eventId: "transcript_1", event: { type: "transcript", role: "caller", text: "Hello", itemId: "item_1" } };
    expect(await client.request(request)).toEqual({ status: "recorded" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const first = fetcher.mock.calls[0][1]!; const second = fetcher.mock.calls[1][1]!;
    expect(first.body).toBe(second.body);
    expect(first.redirect).toBe("error");
    expect(first.signal).toBeInstanceOf(AbortSignal);
    fetcher.mockResolvedValue(new Response('{"status":"admitted","callId":"not-valid"}', { status: 200 }));
    await expect(client.request(request)).rejects.toThrow("OpenVPM delivery failed");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
