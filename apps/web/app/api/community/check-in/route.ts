import { createHmac, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { db } from "@openpims/db/client";
import { nextAuthSecret } from "@/lib/auth-secret";
import {
  communityEnabled,
  checkinRequest,
  saveCheckin,
} from "@/lib/community/checkins";
import { rateLimit, rateLimitResponseHeaders } from "@/lib/rate-limit";
import { clientIpFromRequest } from "@/lib/request-ip";
import { readJsonRequestBody } from "@/lib/request-json";

const fallbackKey = randomBytes(32);
const limit = 12;

function result(status: number, headers?: Record<string, string>) {
  return NextResponse.json(
    { ok: status === 200 },
    {
      status,
      headers: { "Cache-Control": "no-store", ...headers },
    },
  );
}

export async function POST(request: Request) {
  if (!communityEnabled()) return result(404);
  if (request.headers.get("sec-fetch-site") === "cross-site")
    return result(403);
  const type = request.headers.get("content-type")?.split(";")[0]?.trim();
  if (type?.toLowerCase() !== "application/json") return result(415);
  const body = await readJsonRequestBody(request, 1024);
  if (!body.ok) return result(body.reason === "too_large" ? 413 : 400);
  const parsed = checkinRequest.safeParse(body.data);
  if (!parsed.success) return result(400);

  // Keep network addresses out of the limiter table. Reserve a separate
  // budget for withdrawals so a burst of submissions cannot block them.
  const now = new Date();
  const bucket = createHmac("sha256", nextAuthSecret() ?? fallbackKey)
    .update(
      `community:${now.toISOString().slice(0, 10)}:${clientIpFromRequest(request)}`,
    )
    .digest("hex");
  const { action } = parsed.data;
  try {
    const sender = await rateLimit({
      key: `community:${action}:${bucket}`,
      limit,
      windowMs: 60 * 60 * 1000,
      now,
    });
    if (!sender.success)
      return result(429, rateLimitResponseHeaders(limit, sender));
    const saved = await saveCheckin(db, parsed.data);
    if (!saved) return result(action === "withdraw" ? 404 : 409);
    return result(200);
  } catch {
    // Never include a receipt or a database error with bound parameters.
    console.error("[community] check-in unavailable");
    return result(503);
  }
}
