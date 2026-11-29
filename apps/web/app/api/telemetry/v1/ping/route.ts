import { createHmac, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { db } from "@openpims/db/client";
import { nextAuthSecret } from "@/lib/auth-secret";
import { rateLimit, rateLimitResponseHeaders } from "@/lib/rate-limit";
import { clientIpFromRequest } from "@/lib/request-ip";
import { readJsonRequestBody } from "@/lib/request-json";
import { telemetryIngestEnabled } from "@/lib/telemetry/config";
import { recordTelemetryPing } from "@/lib/telemetry/ingest";
import { telemetryPingSchema } from "@/lib/telemetry/payload";

export const dynamic = "force-dynamic";

const PING_BODY_MAX_BYTES = 8 * 1024;
const SENDER_LIMIT = 30;
const SENDER_WINDOW_MS = 60 * 60 * 1000;
const INSTANCE_LIMIT = 4;
const INSTANCE_WINDOW_MS = 24 * 60 * 60 * 1000;

const processKey = randomBytes(32);

/**
 * Rate-limit buckets live in the database, so the sender's address must not
 * be the key. A keyed hash that changes every day limits abuse without
 * keeping anything that maps back to an address.
 */
function senderBucket(request: Request, now: Date): string {
  const day = now.toISOString().slice(0, 10);
  const key = nextAuthSecret() ?? processKey;
  return createHmac("sha256", key)
    .update(`telemetry-ping:${day}:${clientIpFromRequest(request)}`)
    .digest("hex")
    .slice(0, 32);
}

function json(body: Record<string, unknown>, init?: ResponseInit) {
  return NextResponse.json(body, {
    ...init,
    headers: { "Cache-Control": "no-store", ...init?.headers },
  });
}

/**
 * Anonymous usage pings from self-hosted installations that opted in. See
 * docs/telemetry.md for the exact payload. Only OpenVPM Cloud (or an
 * installation with TELEMETRY_INGEST_ENABLED=true) accepts them.
 */
export async function POST(request: Request) {
  if (!telemetryIngestEnabled()) {
    return json({ ok: false }, { status: 404 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return json({ ok: false }, { status: 415 });
  }

  const now = new Date();
  let senderLimit;
  try {
    senderLimit = await rateLimit({
      key: `telemetry-ping:sender:${senderBucket(request, now)}`,
      limit: SENDER_LIMIT,
      windowMs: SENDER_WINDOW_MS,
      now,
    });
  } catch {
    console.error("[telemetry-ping] rate limit failed");
    return json({ ok: false }, { status: 429 });
  }
  if (!senderLimit.success) {
    return json(
      { ok: false },
      {
        status: 429,
        headers: rateLimitResponseHeaders(SENDER_LIMIT, senderLimit),
      },
    );
  }

  const body = await readJsonRequestBody(request, PING_BODY_MAX_BYTES);
  if (!body.ok) {
    return json(
      { ok: false },
      { status: body.reason === "too_large" ? 413 : 400 },
    );
  }
  const parsed = telemetryPingSchema.safeParse(body.data);
  if (!parsed.success) {
    return json({ ok: false }, { status: 400 });
  }

  try {
    const instanceLimit = await rateLimit({
      key: `telemetry-ping:instance:${parsed.data.instanceId.toLowerCase()}`,
      limit: INSTANCE_LIMIT,
      windowMs: INSTANCE_WINDOW_MS,
      now,
    });
    if (!instanceLimit.success) {
      return json(
        { ok: false },
        {
          status: 429,
          headers: rateLimitResponseHeaders(INSTANCE_LIMIT, instanceLimit),
        },
      );
    }
    await recordTelemetryPing(db, parsed.data);
    return json({ ok: true }, { status: 202 });
  } catch {
    console.error("[telemetry-ping] could not record ping");
    return json({ ok: false }, { status: 500 });
  }
}
