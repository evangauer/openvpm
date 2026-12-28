import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@openpims/db/client";
import { AUTH_EMAIL_MAX_LENGTH } from "@/lib/auth-input-policy";
import { errorReason } from "@/lib/db/error-reason";
import { isDemoDisclosureVersion } from "@/lib/growth/demo-disclosure";
import {
  leadCaptureAuthorized,
  leadCaptureSecret,
  requestUpdates,
  UPDATES_DISCLOSURES,
  upsertGrowthLead,
} from "@/lib/growth/leads";
import { readJsonRequestBody } from "@/lib/request-json";
import { withSystem } from "@/lib/tenant-db";

export const dynamic = "force-dynamic";

const LEAD_CAPTURE_BODY_MAX_BYTES = 2 * 1024;

const person = {
  email: z.string().trim().email().max(AUTH_EMAIL_MAX_LENGTH),
  anonymousId: z.string().guid().optional(),
};

const leadCaptureInput = z.discriminatedUnion("source", [
  z
    .object({
      source: z.literal("demo"),
      ...person,
      disclosureVersion: z.string().refine(isDemoDisclosureVersion),
    })
    .strict(),
  z
    .object({
      source: z.literal("website"),
      ...person,
      disclosureVersion: z.enum(UPDATES_DISCLOSURES),
      /** For someone who asked before the website sent people here. */
      requestedAt: z
        .string()
        .datetime()
        .refine((at) => new Date(at) <= new Date())
        .optional(),
    })
    .strict(),
]);

/**
 * Server-to-server lead capture. The website adds people who asked to hear
 * about new tools, and an older hosted demo, on its own database, added the
 * visitors who left an email. Authenticated with LEAD_CAPTURE_SECRET; disabled
 * when the secret is not configured.
 */
export async function POST(request: Request) {
  if (!leadCaptureSecret()) {
    return NextResponse.json({ ok: false }, { status: 404 });
  }
  if (!leadCaptureAuthorized(request.headers.get("authorization"))) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  const body = await readJsonRequestBody(request, LEAD_CAPTURE_BODY_MAX_BYTES);
  if (!body.ok) {
    return NextResponse.json(
      { ok: false },
      { status: body.reason === "too_large" ? 413 : 400 },
    );
  }
  const parsed = leadCaptureInput.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const input = parsed.data;
  const anonymousId = input.anonymousId ?? null;
  const now = new Date();
  try {
    const lead = await withSystem(db, (tx) =>
      input.source === "website"
        ? requestUpdates(tx, {
            email: input.email,
            anonymousId,
            disclosureVersion: input.disclosureVersion,
            requestedAt: input.requestedAt ? new Date(input.requestedAt) : now,
          })
        : upsertGrowthLead(tx, {
            email: input.email,
            source: input.source,
            anonymousId,
            disclosureVersion: input.disclosureVersion as Parameters<
              typeof upsertGrowthLead
            >[1]["disclosureVersion"],
            now,
          }),
    );
    return NextResponse.json({ ok: true, created: lead?.created ?? false });
  } catch (error) {
    console.error("[growth-leads] capture failed:", errorReason(error));
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}
