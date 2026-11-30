import { parseArgs } from "node:util";
import { z } from "zod";
import { HttpOpenVpmClient } from "./openvpm.js";
import { inspectRecovery, reconcileCall } from "./reconcile.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "call-id": { type: "string" },
      apply: { type: "boolean", default: false },
      outcome: { type: "string" },
      "evidence-reference": { type: "string" },
      help: { type: "boolean" },
    },
    strict: true,
  });
  if (values.help) {
    console.log(
      "Inspect: receptionist reconcile --call-id UUID\nApply: receptionist reconcile --call-id UUID --apply --outcome transferred|terminated --evidence-reference OPAQUE_REFERENCE\nStop the worker first. Verify the provider outcome independently. No telephone API is called. Supply OPENVPM_URL, RECEPTIONIST_INTERNAL_TOKEN and the original RECEPTIONIST_STATE_DIR through the environment.",
    );
    return;
  }
  const callId = z.string().uuid().parse(values["call-id"]);
  const directory = z.string().min(1).parse(process.env.RECEPTIONIST_STATE_DIR);
  const token = z
    .string()
    .min(32)
    .max(512)
    .parse(process.env.RECEPTIONIST_INTERNAL_TOKEN);
  const origin = new URL(process.env.OPENVPM_URL ?? "");
  if (
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    (origin.protocol !== "https:" &&
      !(
        origin.protocol === "http:" &&
        process.env.RECEPTIONIST_ALLOW_HTTP === "true"
      ))
  )
    throw new Error("Invalid service origin");
  const client = new HttpOpenVpmClient(origin.origin, token);
  if (!values.apply) {
    if (values.outcome || values["evidence-reference"])
      throw new Error("Apply flag is required for a decision");
    const { remote, local } = await inspectRecovery(client, directory, callId);
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          callId,
          callStatus: remote.callStatus,
          leaseExpiresAt: remote.leaseExpiresAt,
          localRecordPresent: Boolean(local),
          pendingEvents: local?.pending.length ?? 0,
          transferOutcomeUnconfirmed: local?.transferPending ?? false,
          terminalEvidencePresent: Boolean(local?.terminal),
          guidance:
            "Stop the worker and independently verify the provider outcome before applying a decision. Retain the original volume.",
        },
        null,
        2,
      ),
    );
    return;
  }
  const outcome = z.enum(["transferred", "terminated"]).parse(values.outcome);
  const evidenceReference = z
    .string()
    .trim()
    .min(1)
    .max(200)
    .parse(values["evidence-reference"]);
  const result = await reconcileCall(client, directory, callId, {
    outcome,
    evidenceReference,
  });
  console.log(
    JSON.stringify({
      callId,
      ...result,
      providerActions: "none",
    }),
  );
}

const safeErrors = new Set([
  "Receptionist volume is already in use or cannot be locked",
  "Original worker volume is required",
  "Call is not available to this worker",
  "Local and remote call identity differ",
  "Reconciliation decision differs from its durable proof",
  "Restore the original call outbox before reconciliation",
  "Existing terminal evidence conflicts with the decision",
  "Remote call ended with unresolved local data; manual investigation required",
  "Call has an active lease or recovery ownership changed",
  "Recovery lease is unavailable",
  "Reconciliation audit was not persisted",
  "Reconciliation decision differs from durable call evidence",
  "Apply flag is required for a decision",
  "Invalid service origin",
]);
main().catch((error: unknown) => {
  console.error(
    safeErrors.has((error as Error).message)
      ? (error as Error).message
      : "Reconciliation refused: check arguments, private storage and service connectivity. No reservation is forcibly released. Retry the same decision after resolving the error.",
  );
  process.exitCode = 1;
});
