import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ReceptionistEvent } from "@openpims/receptionist";
import type { OpenVpmClient } from "./openvpm.js";
import { DiskOutbox } from "./outbox.js";
import { acquireVolumeLock } from "./volume-lock.js";

const decisionSchema = z
  .object({
    outcome: z.enum(["transferred", "terminated"]),
    evidenceReference: z.string().trim().min(1).max(200),
  })
  .strict();
const proofSchema = decisionSchema
  .extend({
    callId: z.string().uuid(),
    workerId: z.string().uuid(),
    providerCallId: z.string().min(1).max(200),
    leaseToken: z.string().regex(/^[a-f0-9]{64}$/),
    eventId: z.string().uuid(),
  })
  .strict();
type Proof = z.infer<typeof proofSchema>;
type UsageDisposition = "verified_evidence_preserved" | "conservative_unverified";
export type ReconciliationResult =
  | { status: "reconciled"; manualDecisionRecorded: true; usage: UsageDisposition }
  | { status: "completion_retried"; manualDecisionRecorded: false; usage: UsageDisposition }
  | { status: "already_completed"; manualDecisionRecorded: false; usage: "unchanged" };


async function syncDirectory(directory: string): Promise<void> {
  const file = await open(directory, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}
async function workerIdentity(directory: string): Promise<string> {
  const path = join(directory, ".worker-id");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 100)
    throw new Error("Original worker volume is required");
  return z
    .string()
    .uuid()
    .parse(await readFile(path, "utf8"));
}
async function prepareProof(
  directory: string,
  input: Omit<Proof, "leaseToken" | "eventId">,
): Promise<{ path: string; proof: Proof }> {
  const path = join(
    directory,
    `.reconcile-${createHash("sha256").update(input.callId).digest("hex")}.json`,
  );
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 5000)
      throw new Error("Invalid reconciliation proof");
    const proof = proofSchema.parse(JSON.parse(await readFile(path, "utf8")));
    if (
      Object.entries(input).some(
        ([key, value]) => proof[key as keyof Proof] !== value,
      )
    )
      throw new Error("Reconciliation decision differs from its durable proof");
    await syncDirectory(directory);
    return { path, proof };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const proof = proofSchema.parse({
    ...input,
    leaseToken: randomBytes(32).toString("hex"),
    eventId: randomUUID(),
  });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(proof), "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
  await syncDirectory(directory);
  return { path, proof };
}

export async function inspectRecovery(
  client: OpenVpmClient,
  directory: string,
  callId: string,
) {
  z.string().uuid().parse(callId);
  const workerId = await workerIdentity(directory);
  const [remote, local] = await Promise.all([
    client.request({ action: "inspect_recovery", workerId, callId }),
    new DiskOutbox(directory).recoveryRecord(callId),
  ]);
  if (remote.status !== "recovery_inspection")
    throw new Error("Call is not available to this worker");
  if (local && local.providerCallId !== remote.providerCallId)
    throw new Error("Local and remote call identity differ");
  return { workerId, remote, local };
}

/** Manual provider evidence only. This module has no telephone provider client. */
export async function reconcileCall(
  client: OpenVpmClient,
  directory: string,
  callId: string,
  decision: z.infer<typeof decisionSchema>,
): Promise<ReconciliationResult> {
  const confirmed = decisionSchema.parse(decision);
  // The worker must be stopped. A second process cannot alter this volume
  // during inspection, proof persistence, event delivery or settlement.
  const volume = await acquireVolumeLock(directory);
  try {
    const { workerId, remote, local } = await inspectRecovery(
      client,
      directory,
      callId,
    );
    if (remote.callStatus === "ended" && !local)
      return { status: "already_completed", manualDecisionRecorded: false, usage: "unchanged" };
    if (!local)
      throw new Error("Restore the original call outbox before reconciliation");
    if (
      local.terminal &&
      (local.terminal.reason === "transferred" ? "transferred" : "terminated") !== confirmed.outcome
    )
      throw new Error("Existing terminal evidence conflicts with the decision");
    const saved = await prepareProof(directory, {
      ...confirmed,
      workerId,
      callId,
      providerCallId: remote.providerCallId,
    });
    const claim = {
      action: "claim_recovery" as const,
      workerId,
      callId,
      leaseToken: saved.proof.leaseToken,
    };
    const acquired = await client.request(claim);
    const outbox = new DiskOutbox(directory);
    await outbox.initialize();
    const audit: Extract<ReceptionistEvent, { type: "reconciliation" }> = { type: "reconciliation", ...confirmed };
    let manualDecisionRecorded = false;
    let usage: UsageDisposition = local.terminal?.usageVerified && local.terminal.reason !== "recovered" ? "verified_evidence_preserved" : "conservative_unverified";
    async function verifyAudit(ownership: { callId: string; workerId: string; leaseToken: string }): Promise<void> {
      const result = await client.request({ action: "event", ...ownership, eventId: saved.proof.eventId, event: audit });
      if (result.status !== "recorded" && result.status !== "duplicate") throw new Error("Reconciliation audit was not persisted");
    }
    if (acquired.status === "completed") {
      if (
        !local.terminal ||
        !local.terminalOwnership ||
        !local.readyToSettle ||
        local.pending.length
      )
        throw new Error(
          "Remote call ended with unresolved local data; manual investigation required",
        );
      if (local.reconciliation) {
        if (local.reconciliation.eventId !== saved.proof.eventId || !isDeepStrictEqual(local.reconciliation.event, audit)) throw new Error("Reconciliation decision differs from durable call evidence");
        // Completion may have committed while its acknowledgement was lost.
        // Only an acknowledged exact audit retry establishes reconciliation;
        // readyToSettle alone is also used by ordinary runtime completions.
        await verifyAudit(local.terminalOwnership);
        manualDecisionRecorded = true;
      }
      await outbox.settle(client, local.terminalOwnership, local.terminal);
    } else {
      if (
        acquired.status !== "recovery_claimed" ||
        acquired.leaseToken !== saved.proof.leaseToken ||
        acquired.providerCallId !== local.providerCallId
      )
        throw new Error(
          "Call has an active lease or recovery ownership changed",
        );
      const ownership = { callId, workerId, leaseToken: acquired.leaseToken };
      // Each delivery renews the exact claim. Long queues cannot silently
      // outlive the lease, and a changed fence is never overwritten.
      const leased: OpenVpmClient = {
        async request(payload) {
          const renewal = await client.request(claim);
          if (
            renewal.status !== "recovery_claimed" &&
            renewal.status !== "completed"
          )
            throw new Error("Recovery lease is unavailable");
          if (payload.action === "complete") await verifyAudit(ownership);
          return client.request(payload);
        },
      };
      // This durable operation reopens an ordinary ready-to-settle record for
      // audit delivery without changing its provider or usage evidence. The
      // stable marker prevents another append after an acknowledged flush.
      await outbox.ensureReconciliation(callId, saved.proof.eventId, audit);
      const terminal = local.terminal ?? {
        reason:
          confirmed.outcome === "transferred"
            ? ("transferred" as const)
            : ("recovered" as const),
        durationSeconds: Math.min(
          86400,
          Math.max(
            acquired.maxCallSeconds,
            Math.ceil((Date.now() - Date.parse(acquired.startedAt)) / 1000),
          ),
        ),
        usageVerified: false,
        providerTerminated: true as const,
      };
      await outbox.settle(leased, ownership, terminal);
      manualDecisionRecorded = true;
      usage = terminal.usageVerified && terminal.reason !== "recovered" ? "verified_evidence_preserved" : "conservative_unverified";
    }
    await unlink(saved.path);
    await syncDirectory(directory);
    return manualDecisionRecorded
      ? { status: "reconciled", manualDecisionRecorded: true, usage }
      : { status: "completion_retried", manualDecisionRecorded: false, usage };
  } finally {
    volume.release();
  }
}
