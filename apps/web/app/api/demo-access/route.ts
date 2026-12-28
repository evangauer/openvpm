import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  createDemoAccessToken,
  DEMO_ACCESS_COOKIE_NAME,
  DEMO_ACCESS_TTL_SECONDS,
  demoModeEnabled,
} from "@/lib/demo-access";
import {
  rateLimit,
  rateLimitResponseHeaders,
  type RateLimitResult,
} from "@/lib/rate-limit";
import { clientIpFromRequest } from "@/lib/request-ip";
import { readJsonRequestBody } from "@/lib/request-json";

const DEMO_ACCESS_BODY_MAX_BYTES = 2 * 1024;
const DEMO_ACCESS_WINDOW_MS = 60 * 60 * 1000;
const DEMO_ACCESS_IP_LIMIT = 12;

const demoAccessInput = z
  .object({
    // Optional by design: telemetry must never block immediate demo access.
    // The demo UI always supplies this first-party anonymous journey UUID.
    anonymousId: z.string().guid().optional(),
  })
  .strict();

function funnelEventEndpoint(request: Request): URL {
  const configured = process.env.NEXT_PUBLIC_FUNNEL_ENDPOINT?.trim();
  if (configured) {
    try {
      return new URL("/api/funnel-event", configured);
    } catch {
      // Fall through to the hosted/local default.
    }
  }

  const requestUrl = new URL(request.url);
  const origin =
    requestUrl.hostname === "demo.openvpm.com"
      ? "https://app.openvpm.com"
      : requestUrl.origin;
  return new URL("/api/funnel-event", origin);
}

async function recordAcceptedDemoGate(
  request: Request,
  anonymousId: string,
): Promise<void> {
  const origin = new URL(request.url).origin;
  const userAgent = request.headers.get("user-agent");
  const response = await fetch(funnelEventEndpoint(request), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      // Report the visitor's browser, not this server, so bots can be told apart.
      ...(userAgent ? { "User-Agent": userAgent } : {}),
    },
    body: JSON.stringify({
      eventId: randomUUID(),
      anonymousId,
      name: "demo_gate_submitted",
      source: "demo",
      path: "/login",
    }),
    signal: AbortSignal.timeout(750),
  });
  if (!response.ok) {
    throw new Error(`funnel endpoint returned ${response.status}`);
  }
}

function tooManyRequests(result: RateLimitResult, limit: number) {
  return NextResponse.json(
    { ok: false, error: "Please wait a little before trying again." },
    {
      status: 429,
      headers: rateLimitResponseHeaders(limit, result),
    },
  );
}

export async function POST(request: Request) {
  if (!demoModeEnabled()) {
    return NextResponse.json({ ok: false }, { status: 404 });
  }

  const body = await readJsonRequestBody(request, DEMO_ACCESS_BODY_MAX_BYTES);
  if (!body.ok) {
    return NextResponse.json(
      { ok: false, error: "Invalid demo request." },
      { status: body.reason === "too_large" ? 413 : 400 },
    );
  }

  const parsed = demoAccessInput.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: "Invalid demo request." },
      { status: 400 },
    );
  }

  let ipLimit: RateLimitResult;
  try {
    ipLimit = await rateLimit({
      key: `demo-access:ip:${clientIpFromRequest(request)}`,
      limit: DEMO_ACCESS_IP_LIMIT,
      windowMs: DEMO_ACCESS_WINDOW_MS,
    });
  } catch (error) {
    console.error("[demo-access] rate limit failed:", error);
    return NextResponse.json(
      { ok: false, error: "The demo is temporarily unavailable." },
      { status: 503 },
    );
  }

  if (!ipLimit.success) return tooManyRequests(ipLimit, DEMO_ACCESS_IP_LIMIT);

  // A random nonce retains the signed cookie format without collecting identity.
  const token = createDemoAccessToken(randomUUID());
  if (!token) {
    return NextResponse.json(
      { ok: false, error: "The demo is temporarily unavailable." },
      { status: 503 },
    );
  }

  // Preserve the historical funnel event for successful demo access.
  if (parsed.data.anonymousId) {
    try {
      await recordAcceptedDemoGate(request, parsed.data.anonymousId);
    } catch (error) {
      console.error("[demo-access] funnel capture failed:", error);
    }
  }

  const response = NextResponse.json(
    { ok: true },
    { headers: { "Cache-Control": "no-store" } },
  );
  response.cookies.set(DEMO_ACCESS_COOKIE_NAME, token, {
    httpOnly: true,
    secure: new URL(request.url).protocol === "https:",
    sameSite: "lax",
    path: "/",
    maxAge: DEMO_ACCESS_TTL_SECONDS,
  });
  return response;
}
