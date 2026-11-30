import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { internalRequestSchema, receptionistEventSchema, terminalReasonSchema } from "@openpims/receptionist";

const providerId = z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:\-]+$/);
// Validate the durable evidence before projecting only operational metadata.
// Never return pending payloads, ownership proofs or telephone numbers.
const inspectionRecord = z.object({
  callId: z.string().uuid(), providerCallId: providerId, startedAt: z.string().datetime(),
  pending: z.array(z.object({ eventId: z.string().min(1).max(200), event: receptionistEventSchema })).max(1000),
  terminal: z.object({ reason: terminalReasonSchema, durationSeconds: z.number().int().min(0).max(86400), usageVerified: z.boolean(), providerTerminated: z.literal(true) }).optional(),
  terminalOwnership: z.object({ callId: z.string().uuid(), leaseToken: z.string().regex(/^[a-f0-9]{64}$/), workerId: z.string().min(1).max(100) }).optional(),
  readyToSettle: z.boolean().default(false), transferPending: z.boolean().default(false), eventCount: z.number().int().min(0).max(1000).default(0),
});
const fingerprint = (identity: string) => createHash("sha256").update(identity).digest("hex");

export class InspectionError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Read-only: does not initialize storage, create worker identity, or contact any service. */
export async function inspectState(directory: string, options: { callId?: string; includeProviderIds?: boolean } = {}) {
  if (options.callId && !z.string().uuid().safeParse(options.callId).success) throw new InspectionError("invalid_call_id", "Use the exact OpenVPM call UUID.");
  const resolved = resolve(directory);
  let stat;
  try { stat = await lstat(resolved); }
  catch { throw new InspectionError("storage_unavailable", "The state directory is unavailable. Check the mounted persistent volume and read permissions."); }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new InspectionError("unsafe_directory", "The state path must be a directory, not a symbolic link.");

  async function read(name: string, maximumBytes: number): Promise<string | null> {
    let file;
    try {
      file = await open(join(resolved, name), constants.O_RDONLY | constants.O_NOFOLLOW);
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.size > maximumBytes) throw new InspectionError("invalid_record", "A recovery record has an invalid type or size. Preserve the volume for operator review.");
      const content = await file.readFile("utf8");
      if (Buffer.byteLength(content) > maximumBytes) throw new InspectionError("invalid_record", "A recovery record exceeded its size limit. Preserve the volume for operator review.");
      return content;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (error instanceof InspectionError) throw error;
      throw new InspectionError("record_unreadable", "A recovery record could not be read safely. Check permissions; do not delete or rewrite it.");
    } finally { await file?.close(); }
  }
  function parse<T>(content: string, schema: z.ZodType<T>): T {
    try { return schema.parse(JSON.parse(content)); }
    catch { throw new InspectionError("invalid_record", "A recovery record failed validation. Preserve it and investigate the storage or version mismatch."); }
  }
  const rawWorker = await read(".worker-id", 100);
  const worker = z.string().uuid().safeParse(rawWorker);
  if (!worker.success) throw new InspectionError("worker_identity_unavailable", "This directory has no valid worker identity. Inspect the configured persistent volume; do not initialize a replacement.");
  const calls = [];
  const admissions = [];
  const terminationRetries = [];
  let recordsChangedDuringRead = 0;
  const files = await readdir(resolved);
  for (const name of files.sort()) {
    if (/^[a-f0-9]{64}\.json$/.test(name)) {
      const content = await read(name, 20_000_000);
      if (content === null) { recordsChangedDuringRead++; continue; }
      const record = parse(content, inspectionRecord);
      if (`${fingerprint(record.callId)}.json` !== name || (record.terminalOwnership && (record.terminalOwnership.callId !== record.callId || record.terminalOwnership.workerId !== worker.data))) throw new InspectionError("identity_mismatch", "A recovery record does not match this worker or its file identity. Preserve the volume for operator review.");
      if (options.callId && record.callId !== options.callId) continue;
      const pendingTypes = Object.fromEntries([...new Set(record.pending.map((entry) => entry.event.type))].map((type) => [type, record.pending.filter((entry) => entry.event.type === type).length]));
      const state = record.transferPending && !record.terminal ? "transfer_outcome_unconfirmed" : record.pending.length ? "delivery_pending" : record.terminal ? "settlement_pending" : "awaiting_worker_recovery";
      calls.push({ callId: record.callId, ...(options.includeProviderIds ? { providerCallId: record.providerCallId } : {}), startedAt: record.startedAt, state, pendingEvents: record.pending.length, pendingTypes, receivedEvents: record.eventCount, terminalReason: record.terminal?.reason ?? null, readyToSettle: record.readyToSettle });
    } else if (/^[a-f0-9]{64}\.admission$/.test(name)) {
      const content = await read(name, 4096);
      if (content === null) { recordsChangedDuringRead++; continue; }
      const request = parse(content, internalRequestSchema);
      if (request.action !== "admit" || request.workerId !== worker.data || `${fingerprint(request.providerCallId)}.admission` !== name) throw new InspectionError("identity_mismatch", "An admission record does not match this worker or its file identity. Preserve the volume for operator review.");
      admissions.push({ recordId: name.slice(0, 12), ...(options.includeProviderIds ? { providerCallId: request.providerCallId } : {}) });
    } else if (/^[a-f0-9]{64}\.hangup$/.test(name)) {
      const content = await read(name, 1000);
      if (content === null) { recordsChangedDuringRead++; continue; }
      const record = parse(content, z.object({ providerCallId: providerId }).strict());
      if (`${fingerprint(record.providerCallId)}.hangup` !== name) throw new InspectionError("identity_mismatch", "A termination record does not match its file identity. Preserve the volume for operator review.");
      terminationRetries.push({ recordId: name.slice(0, 12), ...(options.includeProviderIds ? { providerCallId: record.providerCallId } : {}) });
    }
  }
  if (options.callId && calls.length === 0) throw new InspectionError("call_not_found", "No local outbox matches that call UUID. Confirm the worker volume and check the practice inbox; do not create a replacement record.");
  return {
    readOnly: true, observedAt: new Date().toISOString(), atomicSnapshot: false,
    recordsChangedDuringRead, calls, unresolvedAdmissions: admissions, terminationRetries,
    incompleteWrites: files.filter((name) => /\.(?:json|admission|hangup)\.[a-f0-9-]+\.tmp$/.test(name)).length,
    guidance: "This local inspection cannot establish provider outcome, remote lease ownership, or completed delivery. Keep the volume intact. An unresolved transfer must not be hung up, settled, or have its reservation released without verified provider outcome and fenced ownership reconciliation.",
  };
}

export function parseInspectArguments(args: string[], env: { RECEPTIONIST_STATE_DIR?: string }) {
  let directory = env.RECEPTIONIST_STATE_DIR;
  let callId: string | undefined;
  let includeProviderIds = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--state-dir" || arg === "--call-id") {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new InspectionError("missing_argument", "Provide a value for --state-dir or --call-id.");
      if (arg === "--state-dir") directory = value; else callId = value;
    } else if (arg === "--include-provider-ids") includeProviderIds = true;
    else throw new InspectionError("unsupported_argument", "Supported options: --state-dir PATH, --call-id UUID, --include-provider-ids. Inspection never applies changes or performs provider actions.");
  }
  if (!directory) throw new InspectionError("state_directory_required", "Set RECEPTIONIST_STATE_DIR or pass --state-dir with the existing persistent worker volume.");
  return { directory, options: { callId, includeProviderIds } };
}
