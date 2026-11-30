import { NextResponse } from "next/server";
import { db } from "@openpims/db/client";
import { internalRequestSchema, RECEPTIONIST_REQUEST_BYTES } from "@openpims/receptionist";
import { readJsonRequestBody } from "@/lib/request-json";
import { withSystem } from "@/lib/tenant-db";
import { assertHostedRlsRoleOnce } from "@/lib/rls-assertion";
import { authenticateInternalRequest } from "@/lib/receptionist/policy";
import { dispatchInternalRequest } from "@/lib/receptionist/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
  if (!authenticateInternalRequest(request.headers.get("authorization"))) return reply({ error: "Unauthorized" }, 401);
  const body = await readJsonRequestBody(request, RECEPTIONIST_REQUEST_BYTES);
  if (!body.ok) return reply({ error: "Invalid request" }, body.reason === "too_large" ? 413 : 400);
  const parsed = internalRequestSchema.safeParse(body.data);
  if (!parsed.success) return reply({ error: "Invalid request" }, 400);
  try {
    await assertHostedRlsRoleOnce();
    return reply(await withSystem(db, (tx) => dispatchInternalRequest(tx, parsed.data)));
  } catch {
    // Provider call data, phone numbers, transcripts and tokens must not enter logs.
    console.error("[receptionist] Internal call operation failed");
    return reply({ error: "Call service unavailable" }, 503);
  }
}
