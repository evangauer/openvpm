import { NextResponse } from "next/server";
import { z } from "zod";
import { billingEnforced } from "@/lib/billing/plans";
import {
  CLINIC_LOOKUP_KEY_ENV,
  CLINIC_LOOKUP_MAX_QUERY,
  CLINIC_LOOKUP_MIN_QUERY,
  clinicLookupNear,
  lookupClinics,
} from "@/lib/build/clinic-lookup";
import { rateLimit } from "@/lib/rate-limit";
import { clientIpFromRequest } from "@/lib/request-ip";

export const dynamic = "force-dynamic";

/** Typing a name sends a handful of lookups; this leaves room for retries. */
const LOOKUP_LIMIT_PER_IP = 90;
const LOOKUP_WINDOW_MS = 10 * 60 * 1000;
/** A ceiling on what the lookup can spend in a day, whoever is asking. */
const LOOKUP_LIMIT_PER_DAY = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

const querySchema = z.object({
  q: z.string().trim().min(CLINIC_LOOKUP_MIN_QUERY).max(CLINIC_LOOKUP_MAX_QUERY),
  session: z.string().guid().optional(),
});

/** Browsers say where a request came from; other pages may not use this. */
function sameSite(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("origin");
  return !origin || origin === new URL(request.url).origin;
}

const empty = (status = 200) =>
  NextResponse.json({ suggestions: [] }, { status });

/**
 * Suggests businesses matching a clinic name as it is typed in "Build your
 * clinic". Hosted only, and only when a Places key is configured.
 */
export async function GET(request: Request) {
  const apiKey = process.env[CLINIC_LOOKUP_KEY_ENV]?.trim();
  if (!billingEnforced() || !apiKey) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (!sameSite(request)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const url = new URL(request.url);
  const parsed = querySchema.safeParse({
    q: url.searchParams.get("q") ?? "",
    session: url.searchParams.get("session") ?? undefined,
  });
  if (!parsed.success) return empty(400);

  try {
    for (const [key, limit, windowMs] of [
      [
        `clinic-lookup:ip:${clientIpFromRequest(request)}`,
        LOOKUP_LIMIT_PER_IP,
        LOOKUP_WINDOW_MS,
      ],
      ["clinic-lookup:all", LOOKUP_LIMIT_PER_DAY, DAY_MS],
    ] as const) {
      const result = await rateLimit({ key, limit, windowMs });
      if (!result.success) return empty(429);
    }
  } catch (error) {
    console.error("[clinic-lookup] rate limit unavailable:", error);
    return empty(503);
  }

  try {
    const suggestions = await lookupClinics({
      query: parsed.data.q,
      apiKey,
      sessionToken: parsed.data.session,
      near: clinicLookupNear(request.headers),
    });
    return NextResponse.json(
      { suggestions },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    // Typing a name by hand always works; a failed lookup just offers nothing.
    console.error(
      "[clinic-lookup] lookup failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    return empty(502);
  }
}
