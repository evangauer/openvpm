import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@openpims/db/client";
import { withSystem } from "@/lib/tenant-db";
import {
  portalSessionTokenFromCookie,
  resolvePortalSession,
} from "@/lib/portal/session";
import { portalRateLimitKey } from "@/lib/portal/tokens";
import { rateLimit } from "@/lib/rate-limit";
import {
  aftercareSnapshotHash,
  loadOwnerShare,
} from "@/lib/owner-documents/service";
import { readSharedFile } from "@/lib/owner-documents/download";
import { aftercarePdfData } from "@/lib/owner-documents/snapshot";
import { contentDispositionForFile } from "@/lib/upload-security";
export const dynamic = "force-dynamic";
const denied = () =>
  NextResponse.json(
    { error: "Document unavailable" },
    { status: 404, headers: { "Cache-Control": "private, no-store" } },
  );
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ shareId: string }> },
) {
  const { shareId } = await params;
  if (!z.string().guid().safeParse(shareId).success) return denied();
  const token = portalSessionTokenFromCookie(req.headers.get("cookie"));
  if (!token) return denied();
  const limit = await rateLimit({
    key: portalRateLimitKey("portal-document", token),
    limit: 60,
    windowMs: 60_000,
  });
  if (!limit.success)
    return NextResponse.json(
      { error: "Too many document requests. Try again shortly." },
      { status: 429, headers: { "Cache-Control": "private, no-store" } },
    );
  return withSystem(db, async (tx) => {
    const session = await resolvePortalSession(tx, token);
    if (!session) return denied();
    let share;
    try {
      share = await loadOwnerShare(tx, session.client, shareId);
    } catch {
      return denied();
    }
    let bytes: Uint8Array | null = null;
    let filename = share.fileName ?? "document";
    let mime = share.mimeType ?? "application/octet-stream";
    if (share.kind === "aftercare") {
      if (
        !share.snapshot ||
        aftercareSnapshotHash(share.snapshot) !== share.contentHash
      )
        return denied();
      const { generateDischargeInstructions } = await import("@/lib/pdf");
      const pdf = generateDischargeInstructions({
        ...aftercarePdfData(share.snapshot),
        publicationLabel: `Shared version ${share.version} · ${share.publishedAt.toISOString().slice(0, 10)}`,
      });
      bytes = new Uint8Array(pdf.output("arraybuffer"));
      filename = `aftercare-version-${share.version}.pdf`;
      mime = "application/pdf";
    } else bytes = await readSharedFile(tx, share);
    if (!bytes)
      return NextResponse.json(
        {
          error:
            "This document is temporarily unavailable. Contact your clinic.",
        },
        { status: 503, headers: { "Cache-Control": "private, no-store" } },
      );
    return new NextResponse(Buffer.from(bytes), {
      headers: {
        "Content-Type": mime,
        "Content-Disposition": contentDispositionForFile({
          filename,
          contentType: mime,
          isPublic: false,
        }),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  });
}
