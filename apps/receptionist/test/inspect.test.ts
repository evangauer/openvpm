import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdmissionJournal } from "../src/admissions.js";
import { DiskOutbox } from "../src/outbox.js";
import { inspectState, parseInspectArguments } from "../src/inspect.js";

const callId = "11111111-1111-4111-8111-111111111111";
const fileName = `${createHash("sha256").update(callId).digest("hex")}.json`;
const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "receptionist-inspection-test-")); directories.push(directory);
  const outbox = new DiskOutbox(directory); await outbox.initialize();
  await outbox.create(callId, "private-provider-call", new Date().toISOString());
  return { directory, outbox };
}
async function contents(directory: string) {
  return Promise.all((await readdir(directory)).sort().map(async (file) => [file, await readFile(join(directory, file), "utf8")]));
}

describe("read-only private recovery inspection", () => {
  it("projects transfer holds and pending types without numbers, content, provider identities or ownership tokens", async () => {
    const { directory, outbox } = await fixture();
    await outbox.append(callId, "private-event", { type: "message", callerName: "Private Caller", callbackNumber: "+12025550123", petName: "Private Pet", body: "Private message body" });
    await outbox.beginTransfer(callId);
    const journal = new AdmissionJournal(directory, outbox.workerId);
    await journal.prepare({ providerCallId: "another-private-provider", webhookEventId: "private-webhook", callerNumber: "+12025550123", calledNumber: "+12025550124" });
    await outbox.deferHangup("private-termination-id");
    const before = await contents(directory);
    const fetch = vi.spyOn(globalThis, "fetch");
    const result = await inspectState(directory);
    expect(result.calls).toMatchObject([{ callId, state: "transfer_outcome_unconfirmed", pendingEvents: 1, pendingTypes: { message: 1 } }]);
    expect(result.unresolvedAdmissions).toHaveLength(1);
    expect(result.terminationRetries).toHaveLength(1);
    const output = JSON.stringify(result);
    for (const sensitive of ["Private Caller", "Private Pet", "Private message body", "+12025550123", "+12025550124", "private-provider-call", "another-private-provider", "private-termination-id", "private-event", "private-webhook", outbox.workerId, "admissionToken", "leaseToken"]) expect(output).not.toContain(sensitive);
    expect(await contents(directory)).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
    expect((await inspectState(directory, { callId, includeProviderIds: true })).calls[0]?.providerCallId).toBe("private-provider-call");
  });
  it("does not initialize missing storage and refuses mutation flags", async () => {
    const { directory } = await fixture();
    await expect(inspectState(join(directory, "missing"))).rejects.toMatchObject({ code: "storage_unavailable" });
    expect(await readdir(directory)).not.toContain("missing");
    expect(() => parseInspectArguments(["--apply"], { RECEPTIONIST_STATE_DIR: directory })).toThrow("Inspection never applies changes");
    expect(() => parseInspectArguments([], {})).toThrow("existing persistent worker volume");
    expect(parseInspectArguments(["--call-id", callId], { RECEPTIONIST_STATE_DIR: directory })).toEqual({ directory, options: { callId, includeProviderIds: false } });
  });
  it("fails closed on symlinks and corrupt evidence with static errors", async () => {
    const { directory } = await fixture();
    const original = join(directory, fileName);
    await writeFile(original, "private-corrupt-caller-content");
    await expect(inspectState(directory)).rejects.toMatchObject({ code: "invalid_record", message: "A recovery record failed validation. Preserve it and investigate the storage or version mismatch." });
    await rm(original);
    await symlink(join(directory, ".worker-id"), original);
    await expect(inspectState(directory)).rejects.toMatchObject({ code: "record_unreadable" });
    const alias = join(directory, "alias"); await symlink(directory, alias);
    await expect(inspectState(alias)).rejects.toMatchObject({ code: "unsafe_directory" });
  });
  it("distinguishes terminal settlement from unresolved transfer and validates exact call lookup", async () => {
    const { directory, outbox } = await fixture();
    await outbox.recordTerminal({ callId, workerId: outbox.workerId, leaseToken: "a".repeat(64) }, { reason: "transferred", durationSeconds: 45, usageVerified: false, providerTerminated: true });
    const result = await inspectState(directory, { callId });
    expect(result.calls[0]).toMatchObject({ state: "settlement_pending", terminalReason: "transferred" });
    expect(JSON.stringify(result)).not.toContain("a".repeat(64));
    await expect(inspectState(directory, { callId: "22222222-2222-4222-8222-222222222222" })).rejects.toMatchObject({ code: "call_not_found" });
    await expect(inspectState(directory, { callId: "../outside" })).rejects.toMatchObject({ code: "invalid_call_id" });
  });
});
