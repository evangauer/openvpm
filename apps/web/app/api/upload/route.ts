import { TRPCError } from "@trpc/server";
import { allottedPreviewState, PREVIEW_ENDED, PREVIEW_TRIAL_ONLY } from "@/lib/billing/preview-allotments";
import { reservePreview } from "@/lib/billing/preview-reservations";
import {
  labReportIntakeEnabled,
  receiveLabReport,
} from "@/lib/lab-report-intake";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession, type Session } from "next-auth";
import { authOptions } from "@/lib/auth";
import { db } from "@openpims/db/client";
import { patients, practices, users } from "@openpims/db";
import { and, eq, isNull } from "drizzle-orm";
import { withSystem, withTenant } from "@/lib/tenant-db";
import { nextAuthSecretRejected } from "@/lib/auth-secret";
import { sessionVersionIsCurrent } from "@/lib/session-version";
import { billingEnforced, hasHostedFullAccess } from "@/lib/billing/plans";
import {
  ALLOWED_UPLOAD_MIME_TYPES,
  isAllowedUploadMimeType,
  uploadBytesMatchMimeType,
} from "@/lib/upload-security";
import {
  UPLOAD_REQUEST_MAX_BYTES,
  LAB_REPORT_MAX_BYTES,
  UPLOAD_FILE_MAX_BYTES,
  PATIENT_DOCUMENT_MAX_BYTES,
  uploadRequestContentLengthTooLarge,
} from "@/lib/upload-limits";
import { parseFormBody, readRequestBytesWithLimit } from "@/lib/request-body";
import { withStoringSlot, withUploadSlot } from "@/lib/upload-slots";
import { checksumSha256Hex } from "@/lib/file-replication";
import { rateLimit, rateLimitResponseHeaders } from "@/lib/rate-limit";
import {
  finalizeManagedUploadManifest,
  ManagedUploadConflictError,
  markManagedUploadCorrupt,
  putAndVerifyManagedUpload,
  queueManagedUploadReplication,
  reserveManagedUpload,
  type DashboardUploadCategory,
} from "@/lib/managed-file-upload";
import {
  lockPracticeForExternalSideEffects,
  RECOVERY_HOLD_BLOCK_MESSAGE,
} from "@/lib/recovery-hold";

const MAX_FILE_NAME_LENGTH = 255;
const DASHBOARD_UPLOAD_CATEGORIES = [
  "branding",
  "patient-photos",
  "documents",
  "lab-results",
] as const;
const IDEMPOTENCY_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const USER_UPLOAD_LIMIT = 30;
const USER_UPLOAD_WINDOW_MS = 10 * 60 * 1000;
const PRACTICE_UPLOAD_LIMIT = 300;
const PRACTICE_UPLOAD_WINDOW_MS = 60 * 60 * 1000;

function rateLimitedResponse(
  limit: number,
  result: { remaining: number; resetAt: Date },
) {
  return NextResponse.json(
    { error: "Too many uploads. Please wait and try again." },
    { status: 429, headers: rateLimitResponseHeaders(limit, result) },
  );
}

async function enforceUploadRateLimits(userId: string, practiceId: string) {
  try {
    const userLimit = await rateLimit({
      key: `dashboard-upload:user:${userId}`,
      limit: USER_UPLOAD_LIMIT,
      windowMs: USER_UPLOAD_WINDOW_MS,
    });
    if (!userLimit.success) {
      return rateLimitedResponse(USER_UPLOAD_LIMIT, userLimit);
    }
    const practiceLimit = await rateLimit({
      key: `dashboard-upload:practice:${practiceId}`,
      limit: PRACTICE_UPLOAD_LIMIT,
      windowMs: PRACTICE_UPLOAD_WINDOW_MS,
    });
    if (!practiceLimit.success) {
      return rateLimitedResponse(PRACTICE_UPLOAD_LIMIT, practiceLimit);
    }
    return null;
  } catch {
    return rateLimitedResponse(USER_UPLOAD_LIMIT, {
      remaining: 0,
      resetAt: new Date(Date.now() + USER_UPLOAD_WINDOW_MS),
    });
  }
}

function tooLargeResponse() {
  return NextResponse.json(
    { error: "Upload exceeds maximum request size" },
    { status: 413 },
  );
}

// 408, not 400: the pages offer to send the same file again.
function cutShortResponse() {
  return NextResponse.json(
    { error: "That upload didn't arrive whole. Try again." },
    { status: 408 },
  );
}

function recoveryHoldResponse() {
  return NextResponse.json(
    { error: RECOVERY_HOLD_BLOCK_MESSAGE },
    { status: 503, headers: { "Retry-After": "5" } },
  );
}

export async function POST(req: NextRequest) {
  // ---------- Auth ----------
  if (nextAuthSecretRejected()) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const session = await getServerSession(authOptions);
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (uploadRequestContentLengthTooLarge(req.headers)) {
    return NextResponse.json(
      { error: "Upload exceeds maximum request size" },
      { status: 413 },
    );
  }

  const [activeAccount] = await withSystem(db, (tx) =>
    tx
      .select({
        userId: users.id,
        role: users.role,
        sessionVersion: users.sessionVersion,
        recoveryHold: practices.recoveryHold,
        previewEndsAt: practices.previewEndsAt,
        stripeSubscriptionId: practices.stripeSubscriptionId,
        tier: practices.subscriptionTier,
        billingStatus: practices.billingStatus,
        trialEndsAt: practices.trialEndsAt,
      })
      .from(users)
      .innerJoin(
        practices,
        and(eq(practices.id, users.practiceId), isNull(practices.deletedAt)),
      )
      .where(
        and(
          eq(users.id, session.user.id),
          eq(users.practiceId, session.user.practiceId),
          isNull(users.deletedAt),
        ),
      )
      .limit(1),
  );
  if (
    !activeAccount ||
    !sessionVersionIsCurrent(
      session.user.sessionVersion,
      activeAccount.sessionVersion,
    )
  ) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (activeAccount.role === "viewer") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const uploadRateLimit = await enforceUploadRateLimits(
    activeAccount.userId,
    session.user.practiceId,
  );
  if (uploadRateLimit) return uploadRateLimit;

  const preview = allottedPreviewState(activeAccount);
  if (billingEnforced() && preview !== "active") {
    if (
      !hasHostedFullAccess(
        activeAccount.tier,
        activeAccount.billingStatus,
        activeAccount.trialEndsAt,
      )
    ) {
      return NextResponse.json(
        {
          error: preview === "ended" ? PREVIEW_ENDED :
            "OpenVPM Cloud is read-only until your trial or subscription is active.",
        },
        { status: 403 },
      );
    }
  }

  if (activeAccount.recoveryHold) return recoveryHoldResponse();

  const sender = `user:${activeAccount.userId}`;
  return withUploadSlot(sender, async () => {
    // With no transaction open: a phone on slow Wi-Fi can take a minute to
    // send a photo, and a few of those would hold every database connection.
    const body = await readRequestBytesWithLimit(req, UPLOAD_REQUEST_MAX_BYTES);
    if (!body.ok) {
      return body.reason === "too_large"
        ? tooLargeResponse()
        : cutShortResponse();
    }
    return withStoringSlot(sender, () =>
      storeUpload(req, body.bytes, session, activeAccount.role, preview),
    );
  });
}

async function storeUpload(
  req: NextRequest,
  bytes: Uint8Array<ArrayBuffer>,
  session: Session,
  role: string,
  preview: ReturnType<typeof allottedPreviewState>,
): Promise<NextResponse> {
  const formData = await parseFormBody(req, bytes);
  if (!formData) return cutShortResponse();

  const practiceId = session.user.practiceId;
  const postCommit = {
    replicationToQueue: null as null | (() => Promise<boolean>),
  };
  try {
    const response = await withTenant(db, practiceId, async (leaseTx) => {
      // Acquire the recovery lease and keep the transaction open through
      // primary storage PUT and manifest/link finalization. The short
      // reservation transaction commits independently before PUT; finalization
      // and entity linking use this lease-owning transaction. The shared lock
      // drains in-flight work before restore.
      if (!(await lockPracticeForExternalSideEffects(leaseTx, practiceId))) {
        return recoveryHoldResponse();
      }

      const file = formData.get("file");
      const category = formData.get("category");
      const patientIdValue = formData.get("patientId");
      // A logo for one visit form, not the clinic logo: stored the same way,
      // but it doesn't replace the practice logo.
      const isFormLogo = formData.get("purpose") === "form-logo";
      const supersedesValue = formData.get("supersedesId");
      const supersedesId =
        typeof supersedesValue === "string" && supersedesValue
          ? supersedesValue
          : null;
      if (supersedesId && !IDEMPOTENCY_KEY_PATTERN.test(supersedesId))
        return NextResponse.json(
          { error: "Invalid previous report" },
          { status: 400 },
        );
      const idempotencyKey = req.headers.get("idempotency-key")?.trim() ?? "";

      if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
        return NextResponse.json(
          { error: "A canonical UUID Idempotency-Key header is required" },
          { status: 400 },
        );
      }

      if (!file || !(file instanceof File)) {
        return NextResponse.json(
          { error: "Missing file field" },
          { status: 400 },
        );
      }
      if (!file.name || file.name.length > MAX_FILE_NAME_LENGTH) {
        return NextResponse.json(
          { error: "File name must be between 1 and 255 characters" },
          { status: 400 },
        );
      }

      // ---------- Validate category ----------
      if (
        typeof category !== "string" ||
        !DASHBOARD_UPLOAD_CATEGORIES.includes(
          category as (typeof DASHBOARD_UPLOAD_CATEGORIES)[number],
        )
      ) {
        return NextResponse.json(
          {
            error: `Invalid category. Allowed: ${DASHBOARD_UPLOAD_CATEGORIES.join(", ")}`,
          },
          { status: 400 },
        );
      }
      const dashboardCategory = category as DashboardUploadCategory;
      // A patient-bound attachment keeps the existing document workflow.
      // Unassigned PDFs enter the inbox and require explicit matching/review.
      const isLabIntake = dashboardCategory === "lab-results" && patientIdValue == null;
      if (preview && isLabIntake) return NextResponse.json({ error: PREVIEW_TRIAL_ONLY }, { status: 403 });
      if (
        isLabIntake &&
        (!labReportIntakeEnabled() ||
          !["admin", "veterinarian", "technician"].includes(role))
      ) {
        return NextResponse.json(
          { error: "Lab report import is unavailable for this account" },
          { status: 403 },
        );
      }
      if (dashboardCategory === "branding" && role !== "admin") {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      const patientId =
        dashboardCategory !== "branding" &&
        typeof patientIdValue === "string" &&
        IDEMPOTENCY_KEY_PATTERN.test(patientIdValue)
          ? patientIdValue
          : null;
      if (dashboardCategory !== "branding" && !isLabIntake && !patientId) {
        return NextResponse.json(
          { error: "A canonical patientId is required for patient uploads" },
          { status: 400 },
        );
      }

      // ---------- Validate MIME type ----------
      const mimeType = file.type;
      if (!isAllowedUploadMimeType(mimeType)) {
        return NextResponse.json(
          {
            error: `File type not allowed. Accepted: ${Object.keys(ALLOWED_UPLOAD_MIME_TYPES).join(", ")}`,
          },
          { status: 400 },
        );
      }
      if (
        (isLabIntake && mimeType !== "application/pdf") ||
        ((dashboardCategory === "branding" || dashboardCategory === "patient-photos") &&
        !mimeType.startsWith("image/"))
      ) {
        return NextResponse.json(
          {
            error:
              dashboardCategory === "lab-results"
                ? "Lab reports must be PDF files"
                : "Dashboard uploads must be image files",
          },
          { status: 400 },
        );
      }

      // ---------- Validate size ----------
      if (isLabIntake && file.size > LAB_REPORT_MAX_BYTES) {
        return NextResponse.json({ error: "Lab reports must be 4 MB or smaller" }, { status: 413 });
      }
      const isPatientDocument = dashboardCategory === "documents" || dashboardCategory === "lab-results";
      const maxFileBytes = isPatientDocument ? PATIENT_DOCUMENT_MAX_BYTES : UPLOAD_FILE_MAX_BYTES;
      if (file.size > maxFileBytes) {
        return NextResponse.json(
          { error: isPatientDocument
              ? "Document exceeds 4 MB. Compress the file or split large records into smaller PDFs."
              : "File exceeds maximum size of 10 MB" },
          { status: 400 },
        );
      }

      const buffer = Buffer.from(await file.arrayBuffer());
      if (!uploadBytesMatchMimeType(mimeType, buffer)) {
        return NextResponse.json(
          { error: "File contents do not match the declared file type" },
          { status: 400 },
        );
      }

      const checksumSha256 = checksumSha256Hex(buffer);
      const reservation = await withTenant(db, practiceId, async (tx) => {
        if (dashboardCategory !== "branding" && !isLabIntake) {
          const [activePatient] = await tx
            .select({ id: patients.id })
            .from(patients)
            .where(
              and(
                eq(patients.id, patientId!),
                eq(patients.practiceId, practiceId),
                isNull(patients.deletedAt),
              ),
            )
            .limit(1);
          if (!activePatient) return null;
        }

        if (preview) await reservePreview(tx, practiceId, "uploadBytes", buffer.length, idempotencyKey);
        return reserveManagedUpload(tx, {
          practiceId,
          uploadedBy: session.user.id,
          idempotencyKey,
          fileName: file.name,
          mimeType,
          fileSizeBytes: buffer.length,
          checksumSha256,
          category: dashboardCategory,
          source:
            dashboardCategory === "branding"
              ? isFormLogo ? "form_logo" : "practice_logo"
              : dashboardCategory === "patient-photos"
                ? "profile_photo"
                : dashboardCategory === "lab-results"
                  ? isLabIntake ? "lab_report_upload" : "lab_report"
                  : "external_record",
          entityType: dashboardCategory === "branding" || isLabIntake ? "practice" : "patient",
          entityId: dashboardCategory === "branding" || isLabIntake ? practiceId : patientId!,
          patientId: dashboardCategory !== "branding" ? patientId : null,
        });
      });
      if (!reservation) {
        return NextResponse.json(
          { error: "Patient not found" },
          { status: 404 },
        );
      }

      if (reservation.storageStatus === "available") {
        return NextResponse.json(
          {
            url: reservation.fileUrl,
            key: reservation.fileKey,
            ...(isLabIntake
              ? await receiveLabReport(leaseTx, reservation, supersedesId)
              : {}),
          },
          { status: 200 },
        );
      }

      const writeResult = await putAndVerifyManagedUpload({
        reservation,
        body: buffer,
      });
      if (writeResult.status === "unavailable") {
        return NextResponse.json(
          { error: "Upload outcome is still being verified. Please retry." },
          { status: 503, headers: { "Retry-After": "5" } },
        );
      }
      if (writeResult.status === "corrupt") {
        const marked = await withTenant(db, practiceId, (tx) =>
          markManagedUploadCorrupt(tx, reservation),
        );
        if (!marked) {
          throw new Error("Upload reservation changed before quarantine");
        }
        return NextResponse.json(
          { error: "Uploaded object failed integrity verification" },
          { status: 503, headers: { "Retry-After": "5" } },
        );
      }

      if (
        !(await finalizeManagedUploadManifest(
          leaseTx,
          reservation,
          writeResult.evidence,
        ))
      ) {
        throw new Error("Upload reservation disappeared before finalization");
      }

      if (dashboardCategory === "branding" && isFormLogo) {
        // Linked from the form's definition when the form is saved.
      } else if (dashboardCategory === "branding") {
        const [linked] = await leaseTx
          .update(practices)
          .set({ logoUrl: reservation.fileUrl, updatedAt: new Date() })
          .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)))
          .returning({ id: practices.id });
        if (!linked) throw new Error("Practice disappeared during upload");
      } else if (!isLabIntake) {
        const [linked] = await leaseTx
          .update(patients)
          .set({
            ...(dashboardCategory === "patient-photos"
              ? { photoUrl: reservation.fileUrl }
              : {}),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(patients.id, patientId!),
              eq(patients.practiceId, practiceId),
              isNull(patients.deletedAt),
            ),
          )
          .returning({ id: patients.id });
        if (!linked) throw new Error("Patient disappeared during upload");
      }

      postCommit.replicationToQueue = () =>
        queueManagedUploadReplication(reservation, writeResult.evidence);

      return NextResponse.json(
        {
          url: reservation.fileUrl,
          key: reservation.fileKey,
          ...(isLabIntake
            ? await receiveLabReport(leaseTx, reservation, supersedesId)
            : {}),
        },
        { status: reservation.created ? 201 : 200 },
      );
    });
    await postCommit.replicationToQueue?.();
    return response;
  } catch (error) {
    if (error instanceof TRPCError) return NextResponse.json({ error: error.message }, { status: 403 });
    if (error instanceof ManagedUploadConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    console.error("[upload] managed upload failed");
    return NextResponse.json({ error: "Upload failed" }, { status: 500 });
  }
}
