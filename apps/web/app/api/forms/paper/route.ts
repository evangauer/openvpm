import { TRPCError } from "@trpc/server";
import { NextRequest, NextResponse } from "next/server";
import { and, eq, isNull } from "drizzle-orm";
import { forms } from "@openpims/db";
import { db } from "@openpims/db/client";
import { withTenant } from "@/lib/tenant-db";
import { rateLimit } from "@/lib/rate-limit";
import { activeStaff } from "@/lib/forms/staff-session";
import { FormUploadRejected, stageFormUpload } from "@/lib/forms/uploads";
import { readFormUploadRequest } from "@/lib/forms/upload-request";
import { withStoringSlot } from "@/lib/upload-slots";

export const dynamic = "force-dynamic";

/**
 * Staff add a photo or scan of a filled-in paper form. It is kept privately
 * with the form, then read into that form's questions for staff to check.
 */
const STAFF_ROLES = ["admin", "veterinarian", "technician", "front_desk"];

export async function POST(req: NextRequest) {
  const staff = await activeStaff();
  if (!staff || !STAFF_ROLES.includes(staff.role)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    if (!(await rateLimit({ key: `forms-paper:user:${staff.userId}`, limit: 60, windowMs: 60 * 60 * 1000 })).success)
      return NextResponse.json({ error: "Too many scans at once. Try again shortly." }, { status: 429 });
  } catch {
    return NextResponse.json({ error: "Try again shortly." }, { status: 429 });
  }
  const upload = await readFormUploadRequest(req);
  if (!upload.ok) return NextResponse.json({ error: upload.error }, { status: upload.status });
  const formId = upload.fields.get("formId");
  if (typeof formId !== "string" || !/^[0-9a-f-]{36}$/.test(formId))
    return NextResponse.json({ error: "Choose the form this paper copy is." }, { status: 400 });

  const store = () => withTenant(db, staff.practiceId, async (tx) => {
    const [form] = await tx
      .select({ id: forms.id })
      .from(forms)
      .where(
        and(
          eq(forms.id, formId),
          eq(forms.practiceId, staff.practiceId),
          eq(forms.use, "link"),
          isNull(forms.deletedAt),
        ),
      )
      .limit(1);
    if (!form) return NextResponse.json({ error: "Form not found." }, { status: 404 });
    try {
      const staged = await stageFormUpload(tx, {
        practiceId: staff.practiceId,
        formId: form.id,
        source: "paper",
        createdBy: staff.userId,
        file: upload.file,
      });
      return NextResponse.json(staged, { status: 201 });
    } catch (error) {
      if (error instanceof TRPCError) return NextResponse.json({ error: error.message }, { status: 403 });
      if (error instanceof FormUploadRejected) return NextResponse.json({ error: error.message }, { status: 400 });
      console.error("[forms] paper upload failed");
      return NextResponse.json({ error: "We couldn't save that scan. Try again in a moment." }, { status: 503 });
    }
  });
  return withStoringSlot(`user:${staff.userId}`, store);
}
