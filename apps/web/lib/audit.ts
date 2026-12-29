import type { Database } from "@openpims/db/client";
import { auditLog } from "@openpims/db";
import { clientIpFromRequest } from "@/lib/request-ip";

/**
 * Audit logging for mutations. The pure helpers (path parsing, secret
 * redaction, entity-id extraction) are unit-tested; recordAuditLog performs the
 * best-effort insert and must never throw into the request path.
 */

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_KEY_RE =
  /pass(word)?|secret|token|keyhash|^key$|apikey|tax.?id|\bein\b|ssn/i;
// Bulk import/restore payloads (raw CSV, full backup JSON) can be megabytes of
// medical records + client PII. The audit trail records who ran the import and
// when, not a second copy of the data, so these are replaced with a marker.
const BULK_PAYLOAD_KEY_RE = /(?:csv$|^backup$)/i;

/** "clients.create" -> { entityType: "clients", action: "create" }. */
export function parseAuditPath(path: string): {
  entityType: string;
  action: string;
} {
  const dot = path.indexOf(".");
  const entityType = (dot === -1 ? path : path.slice(0, dot)).slice(0, 64);
  const action = (dot === -1 ? "" : path.slice(dot + 1)).slice(0, 64);
  return { entityType, action };
}

/** PostgreSQL refuses JSON with a NUL or half a surrogate pair in its text. */
function storableText(text: string): string {
  return text.replace(/\0|\p{Surrogate}/gu, "\uFFFD");
}

function redactSecretValue(input: unknown): unknown {
  if (typeof input === "string") return storableText(input);
  if (Array.isArray(input)) {
    return input.map(redactSecretValue);
  }
  if (!input || typeof input !== "object") {
    return input;
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    out[storableText(key)] = SECRET_KEY_RE.test(key)
      ? "[redacted]"
      : BULK_PAYLOAD_KEY_RE.test(key)
        ? "[redacted-bulk-payload]"
        : redactSecretValue(value);
  }
  return out;
}

/** Recursively redact secret-ish fields so they never land in the audit trail. */
export function redactSecrets(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return input == null ? null : { value: "[redacted-nonobject]" };
  }
  return redactSecretValue(input) as Record<string, unknown>;
}

/** Best-effort entity id: prefer the created/updated row's id, else input.id. */
export function extractEntityId(
  rawInput: unknown,
  resultData: unknown,
): string | null {
  const fromResult = (resultData as { id?: unknown } | null)?.id;
  if (typeof fromResult === "string" && UUID_RE.test(fromResult))
    return fromResult;
  const fromInput = (rawInput as { id?: unknown } | null)?.id;
  if (typeof fromInput === "string" && UUID_RE.test(fromInput))
    return fromInput;
  return null;
}

/**
 * What a run of the assistant did: the tools it used and the records they
 * made. The conversation itself holds clients' and medical details in free
 * text, so it stays out of the trail.
 */
export function assistantRunChanges(
  allowWrites: boolean,
  result: unknown,
): Record<string, unknown> {
  const calls = (result as { toolCalls?: unknown } | null)?.toolCalls;
  return {
    allowWrites,
    tools: (Array.isArray(calls) ? calls : []).map(
      (call: { name?: unknown; result?: unknown; error?: unknown }) => ({
        name: String(call.name).slice(0, 64),
        id: extractEntityId(null, call.result),
        ...(call.error ? { failed: true } : {}),
      }),
    ),
  };
}

function auditedChanges(
  path: string,
  rawInput: unknown,
  resultData: unknown,
): Record<string, unknown> | null {
  if (path === "agent.run") {
    return assistantRunChanges(
      (rawInput as { allowWrites?: unknown } | null)?.allowWrites === true,
      resultData,
    );
  }
  return redactSecrets(rawInput);
}

export async function recordAuditLog(
  db: Database,
  opts: {
    practiceId: string;
    userId: string;
    ip?: string | null;
    path: string;
    rawInput: unknown;
    resultData: unknown;
  },
): Promise<void> {
  const { entityType, action } = parseAuditPath(opts.path);
  const entry = {
    practiceId: opts.practiceId,
    userId: opts.userId,
    action,
    entityType,
    entityId: extractEntityId(opts.rawInput, opts.resultData),
    ipAddress: opts.ip ?? null,
  };
  try {
    try {
      // In a savepoint, so the entry can still be written without its details.
      await db.transaction(async (tx) => {
        await tx.insert(auditLog).values({
          ...entry,
          changes: auditedChanges(opts.path, opts.rawInput, opts.resultData),
        });
      });
    } catch (err) {
      console.error("[audit] details could not be recorded:", err);
      await db
        .insert(auditLog)
        .values({ ...entry, changes: { detailsMissing: true } });
    }
  } catch (err) {
    // Auditing must never break the request it's recording.
    console.error("[audit] failed to record:", err);
  }
}

/**
 * A change made with an API key. Written in the change's own transaction, so
 * neither is ever there without the other.
 */
export async function recordApiKeyAudit(
  tx: Database,
  key: { practiceId: string; apiKeyId: string },
  req: Request,
  change: {
    entityType: string;
    action: string;
    entityId: string | null;
    changes: Record<string, unknown>;
  },
): Promise<void> {
  const ip = clientIpFromRequest(req);
  await tx.insert(auditLog).values({
    ...change,
    practiceId: key.practiceId,
    userId: null,
    changes: { ...change.changes, apiKeyId: key.apiKeyId },
    ipAddress: ip === "unknown" ? null : ip,
  });
}
