import { TRPCError } from "@trpc/server";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@openpims/db/client";
import { withSystem } from "@/lib/tenant-db";
import { ipPrefixBucket, loginNetworkBucket } from "@/lib/login-throttle";
import { rateLimit } from "@/lib/rate-limit";
import { clientIpFromRequest, resolveClientIp } from "@/lib/request-ip";
import { withStoringSlot } from "@/lib/upload-slots";
import { FormLinkId } from "@/lib/forms";
import { livePublicForm } from "@/lib/forms/live";
import { checkFormUpload, FormUploadRejected, stageFormUpload } from "@/lib/forms/uploads";
import { readFormUploadRequest } from "@/lib/forms/upload-request";

export const dynamic = "force-dynamic";

/*
 * An owner attaches a file to a published form, before sending it. The file
 * waits in private storage, unseen, until a submission claims it. No sign-in:
 * the form's link is the capability, every miss is the same 404, and both the
 * visitor and the link are rate limited.
 */

const IP_LIMIT = { limit: 40, windowMs: 10 * 60 * 1000 };
const LINK_LIMIT = { limit: 400, windowMs: 60 * 60 * 1000 };
/** Files nobody sends are kept two days, so a day of them has to stay small. */
const LINK_DAY_LIMIT = { limit: 1000, windowMs: 24 * 60 * 60 * 1000 };
/** Enough for a waiting room on one connection, too few to use up the form's day. */
const VISITOR_DAY_LIMIT = { limit: 200, windowMs: 24 * 60 * 60 * 1000 };

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store, max-age=0" } });
const notFound = () => json({ error: "This form isn't available." }, 404);
const tooMany = () => json({ error: "Too many uploads. Try again later, or bring the file to your visit." }, 429);

async function limited(key: string, limits: { limit: number; windowMs: number }) {
  try {
    return !(await rateLimit({ key, ...limits })).success;
  } catch {
    return true;
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ link: string }> }) {
  const { link } = await params;
  if (!FormLinkId.safeParse(link).success) return notFound();
  if (
    (await limited(`forms-upload:ip:${ipPrefixBucket(clientIpFromRequest(req))}`, IP_LIMIT)) ||
    (await limited(`forms-upload:link:${link}`, LINK_LIMIT))
  )
    return tooMany();

  const upload = await readFormUploadRequest(req);
  if (!upload.ok) return json({ error: upload.error }, upload.status);
  try {
    checkFormUpload(upload.file);
  } catch (error) {
    if (error instanceof FormUploadRejected) return json({ error: error.message }, 400);
    throw error;
  }

  const store = () => withSystem(db, async (tx) => {
    const live = await livePublicForm(tx, link);
    if (!live || live.row.status !== "published") return notFound();
    if (!live.definition.sections.some((section) => section.fields.some((field) => field.type === "file")))
      return notFound();
    // Only files that will be kept count for the day.
    const visitor = loginNetworkBucket(resolveClientIp(req).ip);
    if (
      (visitor && (await limited(`forms-upload:visitor-day:${link}:${visitor}`, VISITOR_DAY_LIMIT))) ||
      (await limited(`forms-upload:link-day:${link}`, LINK_DAY_LIMIT))
    )
      return tooMany();
    try {
      const staged = await stageFormUpload(tx, {
        practiceId: live.row.practiceId,
        formId: live.row.id,
        source: "owner",
        file: upload.file,
      });
      return json(staged, 201);
    } catch (error) {
      if (error instanceof TRPCError) return json({ error: "Please contact your clinic to attach this file." }, 403);
      if (error instanceof FormUploadRejected) return json({ error: error.message }, 400);
      console.error("[forms] upload failed");
      return json({ error: "We couldn't save that file. Try again in a moment." }, 503);
    }
  });
  return withStoringSlot(`form:${link}`, store);
}
