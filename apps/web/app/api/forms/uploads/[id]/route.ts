import { NextRequest, NextResponse } from "next/server";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { formUploads } from "@openpims/db";
import { db } from "@openpims/db/client";
import { withTenant } from "@/lib/tenant-db";
import { activeStaff } from "@/lib/forms/staff-session";
import { readFormUpload } from "@/lib/forms/uploads";
import { contentDispositionForFile } from "@/lib/upload-security";

export const dynamic = "force-dynamic";

/** Staff open a file attached to a submission (or a paper scan) before it is filed. */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const notFound = NextResponse.json({ error: "Not found" }, { status: 404 });
  if (!/^[0-9a-f-]{36}$/.test(id)) return notFound;
  const staff = await activeStaff();
  if (!staff) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const [row] = await withTenant(db, staff.practiceId, (tx) =>
    tx
      .select()
      .from(formUploads)
      .where(
        and(
          eq(formUploads.id, id),
          eq(formUploads.practiceId, staff.practiceId),
          isNull(formUploads.deletedAt),
          // Owner uploads no submission claimed are never shown; a paper scan
          // is visible to staff from the moment it is added.
          or(isNotNull(formUploads.submissionId), eq(formUploads.source, "paper")),
        ),
      )
      .limit(1),
  );
  if (!row) return notFound;
  const bytes = await readFormUpload(row.storageKey);
  if (!bytes) return NextResponse.json({ error: "The file isn't available right now." }, { status: 503 });
  return new NextResponse(Buffer.from(bytes), {
    headers: {
      "Content-Type": row.mimeType,
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": contentDispositionForFile({ filename: row.fileName, contentType: row.mimeType, isPublic: false }),
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    },
  });
}
