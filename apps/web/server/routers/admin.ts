import { z } from "zod";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { unstable_noStore as noStore } from "next/cache";
import { TRPCError } from "@trpc/server";
import { createRouter, protectedProcedure } from "../trpc";
import { db } from "@openpims/db/client";
import type { Database } from "@openpims/db/client";
import {
  practices,
  users,
  clients,
  patients,
  locations,
  messagingRegistrations,
  type MessagingProgramKind,
  messagingRegistrationEvents,
  locationMessaging,
  smsDeliveryEventHistory,
  smsDeliveryEvents,
  smsSendAttemptEvents,
  smsSendAttempts,
  smsProviderEventConflicts,
  smsProviderEventResolutions,
  smsProviderEvents,
} from "@openpims/db";
import { isPlatformAdmin } from "@/lib/platform-admin";
import { computeActivationFunnel } from "@/lib/admin/activation-funnel";
import { computeJourneyFunnel } from "@/lib/admin/journey-funnel";
import { computeActivationRecovery } from "@/lib/admin/activation-recovery";
import { listDemoLeads, setDemoLeadPaused } from "@/lib/admin/demo-leads";
import { previewExperimentSummary } from "@/lib/admin/preview-experiment";
import { npsSummary } from "@/lib/admin/nps";
import { buildFunnelSummary } from "@/lib/admin/build-funnel";
import {
  CLINIC_PILOT_BLOCKERS,
  CLINIC_PILOT_COMMUNICATION_MODES,
  CLINIC_PILOT_CONTACT_OUTCOMES,
  CLINIC_PILOT_DECISIONS,
  CLINIC_PILOT_NEXT_ACTIONS,
  CLINIC_PILOT_REASONS,
  CLINIC_PILOT_STAGES,
  CLINIC_PILOT_SUPPORT_CADENCES,
  CLINIC_PILOT_WORKFLOWS,
  ClinicPilotConflictError,
  ClinicPilotEligibilityError,
  ClinicPilotNotFoundError,
  loadClinicPilotQueue,
  saveClinicPilot,
} from "@/lib/admin/clinic-pilots";
import {
  CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD,
  CLOUD_SEAT_UNIT_PRICE_MONTHLY_USD,
  getPlan,
  type PlanTier,
} from "@/lib/billing/plans";
import { withSystem } from "@/lib/tenant-db";
import {
  onboardingIntentLabel,
  type OnboardingIntent,
} from "@/lib/onboarding/intent";
import { publicTelnyxWebhookUrl } from "@/lib/messaging/public-webhook";
import {
  createA2pBrand,
  findOwnedPhoneNumbers,
  qualifyStaffPilotCampaign,
  createA2pCampaign,
  ensureA2pNumberAssignment,
  findA2pCampaignByReference,
  getA2pBrand,
  getA2pCampaign,
  getA2pNumberAssignment,
  getMessagingProfile,
  getMessagingProfileAutoresponses,
  messagingProfileAutoresponseSafetyIssues,
  messagingProfileAutoresponsesForProgram,
  ensureMessagingProfileAutoresponses,
  messagingProfileSafetyIssues,
  openVpmMessagingProfileName,
  TelnyxError,
  type TelnyxNumberAssignment,
  updateMessagingProfileEnabled,
} from "@/lib/messaging/telnyx-provisioning";
import { inspectTelnyxProviderReadiness } from "@/lib/messaging/provider-readiness";
import { getSmsOperationsHealth } from "@/lib/messaging/sms-operations-health";
import {
  loadSmsDeliveryEventQueue,
  loadSmsSendAttemptQueue,
} from "@/lib/messaging/sms-operations-queues";
import {
  loadSmsProviderEventGateSummaryInTransaction,
  loadSmsProviderEventQueue,
} from "@/lib/messaging/sms-provider-event-operations";
import {
  loadSmsProviderEventResolutionHistory,
  resolveSmsProviderEvent,
  resolveSmsProviderEventInTransaction,
} from "@/lib/messaging/sms-provider-event-remediation";
import {
  decryptRegistrationTaxId,
  MessagingRegistrationEncryptionError,
} from "@/lib/messaging/registration-crypto";
import {
  mergeRegistrationStatus,
  observedRegistrationStatus,
  telnyxCampaignIsActive,
} from "@/lib/messaging/a2p-lifecycle";
import {
  isDesignatedStaffPilot,
  isStaffPilotRecipient,
} from "@/lib/messaging/staff-pilot";
import { isOwnedUsLocalNumber } from "@/lib/messaging/us-local-number";
import { getStaffPilotSubmissionCandidateInTransaction } from "@/lib/messaging/staff-pilot-sender";
import { STAFF_PILOT_MESSAGES } from "@/lib/messaging/staff-pilot-disclosure";
import {
  campaignReferenceId,
  staffPilotKeywordMessages,
} from "@/lib/messaging/registration-program";
import { messagingProgramUrls } from "@/lib/messaging/public-program";
import {
  SMS_COMPLIANCE_FOOTER,
  reconcileSmsSendAttempt,
  resendSmsAttempt,
} from "@/lib/sms-dispatch";
import { reconcileSmsDeliveryEvent } from "@/lib/messaging/sms-delivery-ledger";
import { rowsFromExecute } from "@/lib/db/execute-rows";
import {
  platformMessagingRegistrationActor,
  recordMessagingRegistrationEvent,
  type MessagingRegistrationEventActor,
  type MessagingRegistrationReasonCode,
} from "@/lib/messaging/registration-events";
import {
  lockPracticeForExternalSideEffects,
  RECOVERY_HOLD_BLOCK_MESSAGE,
} from "@/lib/recovery-hold";
import { hostedSmsConfigurationDiagnostics } from "@/lib/messaging/hosted-sms-readiness";
import { checkTelnyxAccountAccess } from "@/lib/messaging/telnyx-account-access";
import { envFlagEnabled } from "@/lib/env-bool";

/**
 * Platform-operator only. Crosses tenant boundaries deliberately, so it is
 * gated by the PLATFORM_ADMIN_EMAILS allowlist (not the practice "admin" role).
 */
const platformAdminProcedure = protectedProcedure.meta({ platformAdminRead: true }).use(async ({ ctx, next }) => {
  if (!isPlatformAdmin(ctx.session?.user?.email)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Platform admin access only.",
    });
  }
  return next();
});

async function withMessagingProviderEffectsAllowed<T>(
  practiceId: string,
  action: (tx: Database) => Promise<T>,
  options?: {
    requireProviderEventClear?: boolean;
    locationId?: string;
  },
): Promise<T> {
  return withSystem(db, async (tx) => {
    const practiceAllowsEffects = options?.requireProviderEventClear
      ? (
          await tx
            .select({ recoveryHold: practices.recoveryHold })
            .from(practices)
            .where(
              and(eq(practices.id, practiceId), isNull(practices.deletedAt)),
            )
            .limit(1)
            .for("update", { of: practices })
        )[0]?.recoveryHold === false
      : await lockPracticeForExternalSideEffects(tx, practiceId);
    if (!practiceAllowsEffects) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: RECOVERY_HOLD_BLOCK_MESSAGE,
      });
    }
    if (options?.requireProviderEventClear) {
      const providerEventGate =
        await loadSmsProviderEventGateSummaryInTransaction(
          tx as unknown as Database,
          { practiceId, locationId: options.locationId },
        );
      if (providerEventGate.total > 0) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `${providerEventGate.total} provider event${providerEventGate.total === 1 ? "" : "s"} must be projected or reconciled before the provider profile can be enabled.`,
        });
      }
    }
    return action(tx as unknown as Database);
  });
}

const MESSAGING_SUBMISSION_LOCK_STALE_MS = 15 * 60 * 1000;
const MESSAGING_PROVIDER_PROFILE_ATTESTATION_MAX_AGE_MS = 15 * 60 * 1000;
const WITHHELD_PHONE_LIKE_OPERATIONAL_ID = "[withheld: phone-like identifier]";

const smsProviderEventResolutionBaseInput = z
  .object({
    eventId: z.string().guid(),
    conflictId: z.string().guid().nullable().optional(),
    operationId: z.string().guid(),
  })
  .strict();

const smsProviderEventResolutionInput = z.discriminatedUnion("resolution", [
  smsProviderEventResolutionBaseInput.extend({
    resolution: z.literal("authoritative_projection"),
  }),
  smsProviderEventResolutionBaseInput.extend({
    resolution: z.literal("conservative_opt_out"),
  }),
  smsProviderEventResolutionBaseInput.extend({
    resolution: z.literal("carrier_state_reconciled"),
    messagingRegistrationEventId: z.string().guid(),
  }),
  smsProviderEventResolutionBaseInput.extend({
    resolution: z.literal("provider_attested_no_projection"),
    externalEvidenceReference: z
      .string()
      .min(3)
      .max(255)
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.:/#-]{2,254}$/),
    reasonCode: z.enum([
      "provider_support_invalid_callback",
      "provider_support_duplicate_callback",
    ]),
    providerAttestationConfirmed: z.literal(true),
  }),
]);

const clinicPilotQualificationInput = z
  .object({
    supportedClinicType: z.boolean(),
    supportedJurisdictionConfirmed: z.boolean(),
    singleLocation: z.boolean(),
    connectedModeAccepted: z.boolean(),
    parallelRunAccepted: z.boolean(),
    championConfirmed: z.boolean(),
    supportedWorkflowConfirmed: z.boolean(),
    noUnsupportedMustHave: z.boolean(),
  })
  .strict();

const clinicPilotReadinessInput = z
  .object({
    rolesAndDevicesValidated: z.boolean(),
    migrationPlanAccepted: z.boolean(),
    sampleValidationAccepted: z.boolean(),
    firstVisitScheduled: z.boolean(),
    exportAndRollbackConfirmed: z.boolean(),
    supportCadenceConfirmed: z.boolean(),
  })
  .strict();

const clinicPilotSaveInput = z
  .object({
    practiceId: z.string().guid(),
    operationId: z.string().guid(),
    expectedVersion: z.number().int().positive().nullable(),
    cohortKey: z.string().regex(/^pilot-[0-9]{4}-[0-9]{2}$/),
    workflow: z.enum(CLINIC_PILOT_WORKFLOWS),
    stage: z.enum(CLINIC_PILOT_STAGES),
    decision: z.enum(CLINIC_PILOT_DECISIONS),
    qualificationChecklist: clinicPilotQualificationInput,
    readinessChecklist: clinicPilotReadinessInput,
    blockerCodes: z.array(z.enum(CLINIC_PILOT_BLOCKERS)).max(12),
    nextAction: z.enum(CLINIC_PILOT_NEXT_ACTIONS),
    supportCadence: z.enum(CLINIC_PILOT_SUPPORT_CADENCES),
    communicationMode: z.enum(CLINIC_PILOT_COMMUNICATION_MODES),
    communicationTested: z.boolean(),
    firstVisitValidated: z.boolean(),
    clinicUseValidated: z.boolean(),
    clinicAcceptanceConfirmed: z.boolean(),
    clinicAcceptanceByUserId: z.string().guid().nullable(),
    lastContactAt: z.string().datetime({ offset: true }).nullable(),
    lastContactOutcome: z.enum(CLINIC_PILOT_CONTACT_OUTCOMES).nullable(),
    targetStartOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
    nextReviewAt: z.string().datetime({ offset: true }).nullable(),
    reason: z.enum(CLINIC_PILOT_REASONS),
  })
  .strict();

function safeOperationalProviderId(value: string | null): string | null {
  if (!value) return null;
  return /^\+?\d[\d ().-]{6,18}$/.test(value.trim())
    ? WITHHELD_PHONE_LIKE_OPERATIONAL_ID
    : value;
}

function assertMessagingProviderMutationsEnabled() {
  const flag = process.env.MESSAGING_PROVISIONING_ENABLED?.trim().toLowerCase();
  if (flag !== "true" && flag !== "1") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Messaging provider mutations are disabled by the platform kill-switch.",
    });
  }
}

function assertHostedInboundProjectionEnabled() {
  if (
    envFlagEnabled("HOSTED_BILLING_ENABLED") &&
    !envFlagEnabled("MESSAGING_INBOUND_ENABLED")
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Hosted inbound messaging is still deferred; provider activation is blocked.",
    });
  }
}

function telnyxRegistrationWebhookUrl(): string {
  const raw =
    process.env.NEXT_PUBLIC_APP_URL?.trim() || process.env.NEXTAUTH_URL?.trim();
  const webhookUrl = publicTelnyxWebhookUrl(raw);
  if (!webhookUrl) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "A public HTTPS app URL is required for Telnyx registration.",
    });
  }
  return webhookUrl;
}

function providerFailure(error: unknown): TRPCError {
  if (error instanceof MessagingRegistrationEncryptionError) {
    return new TRPCError({
      code: "PRECONDITION_FAILED",
      message: error.message,
    });
  }
  const message =
    error instanceof Error ? error.message : "Provider request failed.";
  return new TRPCError({
    code:
      error instanceof TelnyxError && error.status === 409
        ? "CONFLICT"
        : "BAD_GATEWAY",
    message,
  });
}

async function messagingSenderForOperator(
  practiceId: string,
  locationId: string,
) {
  return withSystem(db, async (tx) => {
    const [sender] = await tx
      .select({
        practiceId: locationMessaging.practiceId,
        locationId: locationMessaging.locationId,
        provider: locationMessaging.provider,
        messagingProfileId: locationMessaging.messagingProfileId,
        senderE164: locationMessaging.senderE164,
        registrationStatus: locationMessaging.registrationStatus,
        registrationDetail: locationMessaging.registrationDetail,
        providerProfileReady: locationMessaging.providerProfileReady,
        providerProfileSyncedAt: locationMessaging.providerProfileSyncedAt,
        enabled: locationMessaging.enabled,
      })
      .from(locationMessaging)
      .where(
        and(
          eq(locationMessaging.practiceId, practiceId),
          eq(locationMessaging.locationId, locationId),
          isNull(locationMessaging.deletedAt),
          sql`exists (
            select 1
            from ${locations}
            where ${locations.id} = ${locationId}
              and ${locations.practiceId} = ${practiceId}
              and ${locations.deletedAt} is null
          )`,
          sql`exists (
            select 1
            from ${practices}
            where ${practices.id} = ${practiceId}
              and ${practices.deletedAt} is null
          )`,
        ),
      )
      .limit(1);
    if (
      !sender ||
      sender.provider !== "telnyx" ||
      !sender.messagingProfileId ||
      !sender.senderE164
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "This clinic location does not have a complete Telnyx sender identity.",
      });
    }
    return {
      ...sender,
      messagingProfileId: sender.messagingProfileId,
      senderE164: sender.senderE164,
    };
  });
}

async function inspectMessagingProviderReadiness(input: {
  practiceId: string;
  locationId: string;
  requireAutoresponses?: boolean;
}) {
  const registration = await registrationForOperator(input.practiceId);
  const sender = await messagingSenderForOperator(
    input.practiceId,
    input.locationId,
  );
  const providerBrandId = registration.providerBrandId;
  const providerCampaignId = registration.providerCampaignId;
  if (!providerBrandId || !providerCampaignId) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "The clinic brand and campaign must be submitted first.",
    });
  }

  const webhookUrl = telnyxRegistrationWebhookUrl();
  const { profile, blockers } = await inspectTelnyxProviderReadiness({
    practiceId: input.practiceId,
    locationId: sender.locationId,
    messagingProfileId: sender.messagingProfileId,
    senderE164: sender.senderE164,
    providerBrandId,
    providerCampaignId,
    registrationStatus: registration.status,
    senderRegistrationStatus: sender.registrationStatus,
    webhookUrl,
    programKind: registration.programKind,
    staffPilotSenderE164: registration.staffPilotSenderE164,
    staffPilotMessagingProfileId: registration.staffPilotMessagingProfileId,
    registrationDisplayName: registration.displayName,
    registrationEntityType: registration.entityType,
    registrationBusinessPhone: registration.businessPhone,
    requireAutoresponses: input.requireAutoresponses,
  });

  return {
    profile,
    sender,
    blockers,
    registration: {
      ...registration,
      providerBrandId,
      providerCampaignId,
    },
  };
}

function expectedMessagingProfileState(
  inspection: Awaited<ReturnType<typeof inspectMessagingProviderReadiness>>,
) {
  return {
    registrationId: inspection.registration.id,
    providerBrandId: inspection.registration.providerBrandId,
    providerCampaignId: inspection.registration.providerCampaignId,
    messagingProfileId: inspection.sender.messagingProfileId,
    senderE164: inspection.sender.senderE164,
    clinicEnabled: inspection.sender.enabled,
    providerProfileReady: inspection.sender.providerProfileReady,
    providerProfileSyncedAt: inspection.sender.providerProfileSyncedAt,
    registration: inspection.registration,
  };
}

async function updateMessagingSenderDisabled(input: {
  practiceId: string;
  locationId: string;
  detail: string;
  syncedAt: Date | null;
}) {
  await withSystem(db, async (tx) => {
    await tx
      .update(locationMessaging)
      .set({
        enabled: false,
        registrationDetail: input.detail,
        providerProfileReady: false,
        providerProfileSyncedAt: input.syncedAt,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(locationMessaging.practiceId, input.practiceId),
          eq(locationMessaging.locationId, input.locationId),
          eq(locationMessaging.provider, "telnyx"),
          isNull(locationMessaging.deletedAt),
        ),
      );
  });
}

async function recordMessagingProfileReady(
  input: {
    practiceId: string;
    locationId: string;
    detail: string;
    expected: {
      registrationId: string;
      providerBrandId: string;
      providerCampaignId: string;
      messagingProfileId: string;
      senderE164: string;
      clinicEnabled: boolean;
      providerProfileReady: boolean;
      providerProfileSyncedAt: Date | null;
      registration: typeof messagingRegistrations.$inferSelect;
    };
    eventType: "provider_profile_enabled" | "provider_profile_verified";
    actor: MessagingRegistrationEventActor;
  },
  leaseTx?: Database,
) {
  assertHostedInboundProjectionEnabled();
  const persistReady = async (
    tx: Database,
    practiceLockAlreadyHeld: boolean,
  ) => {
    if (!practiceLockAlreadyHeld) {
      const [practice] = await tx
        .select({ recoveryHold: practices.recoveryHold })
        .from(practices)
        .where(
          and(eq(practices.id, input.practiceId), isNull(practices.deletedAt)),
        )
        .limit(1)
        .for("update", { of: practices });
      if (practice?.recoveryHold !== false) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: RECOVERY_HOLD_BLOCK_MESSAGE,
        });
      }
    }
    const providerEventGate =
      await loadSmsProviderEventGateSummaryInTransaction(tx, {
        practiceId: input.practiceId,
        locationId: input.locationId,
      });
    if (providerEventGate.total > 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `${providerEventGate.total} provider event${providerEventGate.total === 1 ? "" : "s"} must be projected or reconciled before provider readiness can be recorded.`,
      });
    }
    const [updated] = await tx
      .update(locationMessaging)
      .set({
        registrationDetail: input.detail,
        providerProfileReady: true,
        providerProfileSyncedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(locationMessaging.practiceId, input.practiceId),
          eq(locationMessaging.locationId, input.locationId),
          eq(locationMessaging.provider, "telnyx"),
          eq(
            locationMessaging.messagingProfileId,
            input.expected.messagingProfileId,
          ),
          eq(locationMessaging.senderE164, input.expected.senderE164),
          eq(locationMessaging.registrationStatus, "active"),
          eq(locationMessaging.enabled, input.expected.clinicEnabled),
          eq(
            locationMessaging.providerProfileReady,
            input.expected.providerProfileReady,
          ),
          input.expected.providerProfileSyncedAt === null
            ? isNull(locationMessaging.providerProfileSyncedAt)
            : eq(
                locationMessaging.providerProfileSyncedAt,
                input.expected.providerProfileSyncedAt,
              ),
          isNull(locationMessaging.deletedAt),
          sql`exists (
            select 1
            from ${messagingRegistrations}
            where ${messagingRegistrations.id} = ${input.expected.registrationId}
              and ${messagingRegistrations.practiceId} = ${input.practiceId}
              and ${messagingRegistrations.providerBrandId} = ${input.expected.providerBrandId}
              and ${messagingRegistrations.providerCampaignId} = ${input.expected.providerCampaignId}
              and ${messagingRegistrations.status} = 'active'
              and ${messagingRegistrations.deletedAt} is null
          )`,
        ),
      )
      .returning({ id: locationMessaging.id });
    if (!updated) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Messaging lifecycle state changed during provider verification. Refresh and inspect again.",
      });
    }
    await recordMessagingRegistrationEvent(tx, {
      registration: input.expected.registration,
      eventType: input.eventType,
      operation:
        input.eventType === "provider_profile_enabled"
          ? "profile_activation"
          : "profile_verification",
      statusBefore: input.expected.registration.status,
      operationId: randomUUID(),
      reasonCode:
        input.eventType === "provider_profile_enabled"
          ? "provider_profile_enabled"
          : "provider_profile_verified",
      actor: input.actor,
      locationId: input.locationId,
      messagingProfileId: input.expected.messagingProfileId,
    });
  };
  if (leaseTx) {
    await persistReady(leaseTx, true);
    return;
  }
  await withSystem(db, async (tx) =>
    persistReady(tx as unknown as Database, false),
  );
}

async function recordMessagingProfileDisabled(input: {
  practiceId: string;
  locationId: string;
  detail: string;
  expected: {
    messagingProfileId: string;
    senderE164: string;
  };
  registration: typeof messagingRegistrations.$inferSelect;
  actor: MessagingRegistrationEventActor;
}) {
  await withSystem(db, async (tx) => {
    const [updated] = await tx
      .update(locationMessaging)
      .set({
        enabled: false,
        registrationDetail: input.detail,
        providerProfileReady: false,
        providerProfileSyncedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(locationMessaging.practiceId, input.practiceId),
          eq(locationMessaging.locationId, input.locationId),
          eq(locationMessaging.provider, "telnyx"),
          eq(
            locationMessaging.messagingProfileId,
            input.expected.messagingProfileId,
          ),
          eq(locationMessaging.senderE164, input.expected.senderE164),
          isNull(locationMessaging.deletedAt),
        ),
      )
      .returning({ id: locationMessaging.id });
    if (!updated) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Messaging sender identity changed during provider deactivation. Refresh and disable the current profile.",
      });
    }
    await recordMessagingRegistrationEvent(tx, {
      registration: input.registration,
      eventType: "provider_profile_disabled",
      operation: "profile_deactivation",
      statusBefore: input.registration.status,
      operationId: randomUUID(),
      reasonCode: "provider_profile_disabled",
      actor: input.actor,
      locationId: input.locationId,
      messagingProfileId: input.expected.messagingProfileId,
    });
  });
}

function assertDesignatedRegistration(
  practiceId: string,
  registration: Pick<
    typeof messagingRegistrations.$inferSelect,
    "programKind" | "businessPhone"
  >,
) {
  const { programKind } = registration;
  if (
    programKind === "staff_pilot" &&
    isStaffPilotRecipient(practiceId, registration.businessPhone)
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "The public staff program help number cannot be a designated recipient.",
    });
  }
  if (isDesignatedStaffPilot(practiceId) !== (programKind === "staff_pilot")) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "The saved carrier registration does not match this practice's deployment designation.",
    });
  }
}

async function verifiedStaffPilotSender(practiceId: string) {
  const candidate = await withSystem(db, (tx) =>
    getStaffPilotSubmissionCandidateInTransaction(
      tx as unknown as Database,
      practiceId,
    ),
  );
  if (!candidate) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Staff registration requires exactly one dedicated US texting number at an active location.",
    });
  }
  const owned = await findOwnedPhoneNumbers(candidate.senderE164);
  if (
    owned.length !== 1 ||
    owned[0]?.phoneNumber !== candidate.senderE164 ||
    owned[0]?.messagingProfileId !== candidate.messagingProfileId ||
    owned[0]?.status?.toLowerCase() !== "active" ||
    !isOwnedUsLocalNumber(owned[0])
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "The carrier must confirm ownership of the dedicated US local 10DLC staff number on its exact profile.",
    });
  }
  return candidate;
}

function providerRegistrationIdentityMatches(input: {
  practiceId: string;
  registration: Pick<
    typeof messagingRegistrations.$inferSelect,
    | "providerBrandId"
    | "providerCampaignId"
    | "displayName"
    | "entityType"
    | "programKind"
  >;
  brand: Awaited<ReturnType<typeof getA2pBrand>>;
  campaign: Awaited<ReturnType<typeof getA2pCampaign>> | null;
}) {
  return (
    isDesignatedStaffPilot(input.practiceId) ===
      (input.registration.programKind === "staff_pilot") &&
    (input.registration.programKind !== "staff_pilot" ||
      input.brand.vertical === "TECHNOLOGY") &&
    input.registration.providerBrandId !== null &&
    input.brand.brandId === input.registration.providerBrandId &&
    new Set(["VERIFIED", "VETTED_VERIFIED"]).has(
      (input.brand.identityStatus ?? "").toUpperCase(),
    ) &&
    input.brand.displayName === input.registration.displayName &&
    input.brand.entityType === input.registration.entityType &&
    input.brand.country === "US" &&
    (!input.brand.status || input.brand.status.toUpperCase() === "OK") &&
    (input.campaign === null ||
      (input.registration.providerCampaignId !== null &&
        input.campaign.campaignId === input.registration.providerCampaignId &&
        input.campaign.brandId === input.registration.providerBrandId &&
        (input.registration.programKind !== "staff_pilot" ||
          input.campaign.usecase === "ACCOUNT_NOTIFICATION") &&
        input.campaign.referenceId ===
          campaignReferenceId(
            input.practiceId,
            input.registration.programKind,
          )))
  );
}

export function messagingCampaignCopy(input: {
  programKind: MessagingProgramKind;
  staffPilotSenderE164?: string | null;
  displayName: string;
  businessPhone: string;
  website: string;
  programUrl: string;
  privacyPolicyUrl: string;
  termsUrl: string;
  optInUrl: string;
}) {
  if (input.programKind === "staff_pilot") {
    if (!input.staffPilotSenderE164)
      throw new Error("A verified staff sender is required.");
    const keywords = staffPilotKeywordMessages(
      input.displayName,
      input.businessPhone,
    );
    const sample = (content: string) =>
      `${input.displayName}: ${content} ${SMS_COMPLIANCE_FOOTER}`;
    return {
      description:
        "Approved staff receive synthetic notifications about their internal test accounts and may reply to acknowledge a test update. The program uses no patient, client, marketing or billing data.",
      sample1: sample(STAFF_PILOT_MESSAGES[0]),
      sample2: sample(STAFF_PILOT_MESSAGES[1]),
      sample3: sample(STAFF_PILOT_MESSAGES[2]),
      messageFlow: `${input.displayName} runs an optional staff test-account SMS program. Pre-approved staff read the disclosure at ${input.optInUrl} and text START from their own approved mobile number to ${input.staffPilotSenderE164} to enroll. The carrier replies to START with “${keywords.optinMessage}” An acknowledgment alone does not enroll an unapproved number. Only pre-approved staff who opt in receive test-account notifications using synthetic data and may reply. Message frequency varies. Message and data rates may apply. Reply HELP for help or STOP to opt out. Consent is not a condition of purchase. Privacy: ${input.privacyPolicyUrl} Terms: ${input.termsUrl}`,
      ...keywords,
    };
  }
  return {
    description:
      "Veterinary clinic communications including appointment reminders, vaccination and care follow-ups, and two-way client support. Messages are sent only to clients whose SMS consent is recorded by the clinic.",
    sample1: `${input.displayName}: Reminder—your pet's appointment is tomorrow at 10:00 AM. Call ${input.businessPhone} if you need to reschedule. Reply STOP to opt out or HELP for help.`,
    sample2: `${input.displayName}: Your pet's care instructions are ready. Reply here with questions or call ${input.businessPhone}. Reply STOP to opt out or HELP for help.`,
    sample3: `${input.displayName}: Clinic text messaging information: ${input.programUrl} Reply STOP to opt out or HELP for help.`,
    messageFlow: `Clients opt in during phone or in-person intake. Clinic staff read or show the exact disclosure at ${input.optInUrl}, ask for an explicit choice, and record the consent decision, timestamp, disclosure, consent source, and mobile number in OpenVPM. The consent control is optional and unchecked by default. No SMS is sent before consent is recorded. Message frequency varies. Message and data rates may apply. Consent is not a condition of purchase. Reply STOP to opt out or HELP for help. Privacy: ${input.privacyPolicyUrl} Terms: ${input.termsUrl}`,
    helpMessage: `Contact ${input.displayName} at ${input.businessPhone} or ${input.website}. Reply STOP to opt out.`,
    optinMessage: `${input.displayName}: You agreed to receive clinic service texts. Frequency varies. Msg & data rates may apply. Consent is not a condition of purchase. Reply HELP for help or STOP to opt out.`,
    optoutMessage: `${input.displayName}: You have been unsubscribed and will receive no further SMS messages. Reply START to opt back in.`,
  };
}

async function registrationForOperator(practiceId: string) {
  return withSystem(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(messagingRegistrations)
      .where(
        and(
          eq(messagingRegistrations.practiceId, practiceId),
          isNull(messagingRegistrations.deletedAt),
        ),
      )
      .limit(1);
    if (!row) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "The clinic has not completed carrier registration details.",
      });
    }
    return row;
  });
}

// A stale provider read must never overwrite a newer claim, fee-bearing result or retry hold.
function unchangedStaffRegistration(
  registration: typeof messagingRegistrations.$inferSelect,
) {
  if (registration.programKind !== "staff_pilot") return undefined;
  return sql`${messagingRegistrations.providerBrandId} is not distinct from ${registration.providerBrandId}
    and ${messagingRegistrations.providerCampaignId} is not distinct from ${registration.providerCampaignId}
    and ${messagingRegistrations.staffPilotSenderE164} is not distinct from ${registration.staffPilotSenderE164}
    and ${messagingRegistrations.staffPilotMessagingProfileId} is not distinct from ${registration.staffPilotMessagingProfileId}
    and ${messagingRegistrations.submissionLockId} is not distinct from ${registration.submissionLockId}
    and ${messagingRegistrations.lastError} is not distinct from ${registration.lastError}`;
}

async function claimRegistrationOperation(opts: {
  registration: typeof messagingRegistrations.$inferSelect;
  operation: "brand" | "campaign" | "assignment";
  allowReviewedRetry: boolean;
  verifiedStaffPilotSender?: {
    senderE164: string;
    messagingProfileId: string;
  } | null;
  actor: MessagingRegistrationEventActor;
}) {
  return withSystem(db, async (tx) => {
    const lockId = randomUUID();
    const [claimed] = await tx
      .update(messagingRegistrations)
      .set({
        ...(opts.verifiedStaffPilotSender
          ? {
              staffPilotSenderE164: opts.verifiedStaffPilotSender.senderE164,
              staffPilotMessagingProfileId:
                opts.verifiedStaffPilotSender.messagingProfileId,
            }
          : {}),
        submissionLockId: lockId,
        submissionLockAt: new Date(),
        status: "pending",
        statusDetail: `OpenVPM is submitting the ${opts.operation} step to the carrier.`,
        attemptCount: sql`${messagingRegistrations.attemptCount} + 1`,
        lastSubmittedAt: new Date(),
        lastError: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(messagingRegistrations.id, opts.registration.id),
          eq(messagingRegistrations.status, opts.registration.status),
          unchangedStaffRegistration(opts.registration),
          isNull(messagingRegistrations.deletedAt),
          isNull(messagingRegistrations.submissionLockId),
          opts.allowReviewedRetry
            ? sql`true`
            : sql`${messagingRegistrations.lastError} is null`,
        ),
      )
      .returning();
    if (!claimed) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "A provider operation is already running or a previous ambiguous failure needs operator review.",
      });
    }
    const operation =
      opts.operation === "brand"
        ? ("brand_submission" as const)
        : opts.operation === "campaign"
          ? ("campaign_submission" as const)
          : ("number_assignment" as const);
    const reasonCode =
      opts.operation === "brand"
        ? ("carrier_brand_submission_started" as const)
        : opts.operation === "campaign"
          ? ("carrier_campaign_submission_started" as const)
          : ("carrier_number_assignment_started" as const);
    await recordMessagingRegistrationEvent(tx, {
      registration: claimed,
      eventType: "provider_operation_started",
      operation,
      statusBefore: opts.registration.status,
      operationId: lockId,
      reasonCode,
      actor: opts.actor,
    });
    return lockId;
  });
}

async function finishRegistrationOperation(opts: {
  registrationId: string;
  lockId: string;
  values: Partial<typeof messagingRegistrations.$inferInsert>;
  operation: "brand_submission" | "campaign_submission" | "number_assignment";
  eventType: "provider_operation_succeeded" | "provider_operation_failed";
  reasonCode: MessagingRegistrationReasonCode;
  actor: MessagingRegistrationEventActor;
}) {
  return withSystem(db, async (tx) => {
    const [updated] = await tx
      .update(messagingRegistrations)
      .set({
        ...opts.values,
        submissionLockId: null,
        submissionLockAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(messagingRegistrations.id, opts.registrationId),
          eq(messagingRegistrations.submissionLockId, opts.lockId),
          isNull(messagingRegistrations.deletedAt),
        ),
      )
      .returning();
    if (!updated) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Registration changed while the provider operation was running.",
      });
    }
    await recordMessagingRegistrationEvent(tx, {
      registration: updated,
      eventType: opts.eventType,
      operation: opts.operation,
      statusBefore: "pending",
      operationId: opts.lockId,
      reasonCode: opts.reasonCode,
      actor: opts.actor,
    });
  });
}

async function failRegistrationOperation(opts: {
  registrationId: string;
  practiceId: string;
  lockId: string;
  error: unknown;
  operation: "brand_submission" | "campaign_submission" | "number_assignment";
  actor: MessagingRegistrationEventActor;
}) {
  const detail =
    opts.error instanceof Error
      ? opts.error.message.slice(0, 1000)
      : "Provider request failed.";
  await finishRegistrationOperation({
    registrationId: opts.registrationId,
    lockId: opts.lockId,
    values: {
      status: "action_required",
      statusDetail: "Carrier registration needs OpenVPM operator review.",
      lastError: detail,
    },
    operation: opts.operation,
    eventType: "provider_operation_failed",
    reasonCode: "carrier_provider_operation_failed",
    actor: opts.actor,
  });
  await withSystem(db, async (tx) => {
    await tx
      .update(locationMessaging)
      .set({
        enabled: false,
        registrationStatus: "action_required",
        providerProfileReady: false,
        providerProfileSyncedAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(locationMessaging.practiceId, opts.practiceId),
          eq(locationMessaging.provider, "telnyx"),
          isNull(locationMessaging.deletedAt),
        ),
      );
  });
}

type AdminPracticeSettings = {
  acquisition?: { source?: string; campaign?: string };
  analyticsExcluded?: boolean;
  onboardingCompletedAt?: string | null;
  onboardingState?: {
    onboardingIntent?: OnboardingIntent;
    journeyStepId?: string | null;
    journeyDismissed?: boolean;
    setupHelpRequestedAt?: string | null;
  };
};

const setupStepLabels: Record<string, string> = {
  intent: "Starting path",
  basics: "Clinic basics",
  branding: "Branding",
  team: "Team",
  data: "Data import",
  agent: "AI helper",
  phone: "Texting",
  billing: "Billing",
  allSet: "Finish",
};

function conversionContext(value: unknown) {
  const settings = (value ?? {}) as AdminPracticeSettings;
  const acquisition = settings.acquisition;
  const acquisitionSource =
    [acquisition?.source, acquisition?.campaign].filter(Boolean).join(" · ") ||
    "Unknown";
  const state = settings.onboardingState;
  const onboardingIntent = onboardingIntentLabel(state?.onboardingIntent);
  const analyticsExcluded = settings.analyticsExcluded === true;
  const setupHelpRequestedAt = state?.setupHelpRequestedAt ?? null;

  if (settings.onboardingCompletedAt) {
    return {
      acquisitionSource,
      onboardingIntent,
      analyticsExcluded,
      setupHelpRequestedAt,
      setupStage: "Complete",
    };
  }
  const step = state?.journeyStepId;
  if (step) {
    const label = setupStepLabels[step] ?? step;
    return {
      acquisitionSource,
      onboardingIntent,
      analyticsExcluded,
      setupHelpRequestedAt,
      setupStage: state?.journeyDismissed ? `Paused at ${label}` : label,
    };
  }
  return {
    acquisitionSource,
    onboardingIntent,
    analyticsExcluded,
    setupHelpRequestedAt,
    setupStage: "Not started",
  };
}

export const adminRouter = createRouter({
  /** Am I a platform admin? (drives whether the /admin nav shows.) */
  isPlatformAdmin: protectedProcedure.query(({ ctx }) => {
    return isPlatformAdmin(ctx.session?.user?.email);
  }),

  /** Bounded, recipient-free verification-email recovery queue. */
  authEmailRecoveryQueue: platformAdminProcedure
    .input(
      z
        .object({ limit: z.number().int().min(1).max(100).default(50) })
        .prefault({}),
    )
    .query(({ input }) => {
      noStore();
      return withSystem(db, async (tx) => {
        const result = await tx.execute(sql`
          with latest_attempts as (
            select distinct on (attempt.practice_id, attempt.user_id)
              attempt.*
            from auth_email_attempts attempt
            join users account
              on account.id = attempt.user_id
             and account.practice_id = attempt.practice_id
             and account.deleted_at is null
             and account.email_verified_at is null
            order by
              attempt.practice_id,
              attempt.user_id,
              attempt.created_at desc,
              attempt.id desc
          ), attempt_issues as (
            select
              attempt.created_at as "occurredAt",
              practice.name as "practiceName",
              attempt.source::text as source,
              attempt.outcome::text as outcome,
              case
                when attempt.outcome = 'reserved'
                  then 'provider_outcome_missing'
                when attempt.outcome = 'outcome_unknown'
                  then 'provider_outcome_unknown'
                when attempt.outcome = 'definite_failure'
                  then 'provider_definite_failure'
                else 'delivery_confirmation_missing'
              end as reason
            from latest_attempts attempt
            join practices practice
              on practice.id = attempt.practice_id
             and practice.deleted_at is null
            where (
              (
                attempt.outcome = 'reserved'
                and attempt.created_at <= now() - interval '15 minutes'
              ) or attempt.outcome in ('outcome_unknown', 'definite_failure')
                or (
                  attempt.provider = 'resend'
                  and attempt.outcome = 'accepted'
                  and attempt.resolved_at <= now() - interval '60 minutes'
                  and not exists (
                    select 1
                    from auth_email_delivery_events delivery
                    where (
                      delivery.attempt_id = attempt.id
                      or (
                        delivery.attempt_id is null
                        and delivery.provider = attempt.provider
                        and delivery.provider_message_id = attempt.provider_message_id
                      )
                    )
                    and delivery.classification in (
                      'delivered', 'failed', 'complained'
                    )
                  )
                )
            )
          ), delivery_incidents as (
            select
              terminal.received_at as "occurredAt",
              practice.name as "practiceName",
              attempt.source::text as source,
              attempt.outcome::text as outcome,
              case
                when terminal.classification = 'complained'
                  then 'delivery_complained'
                else 'delivery_failed'
              end as reason
            from latest_attempts attempt
            join practices practice
              on practice.id = attempt.practice_id
             and practice.deleted_at is null
            join lateral (
              select
                delivery.received_at,
                delivery.classification
              from auth_email_delivery_events delivery
              where (
                delivery.attempt_id = attempt.id
                or (
                  delivery.attempt_id is null
                  and delivery.provider = attempt.provider
                  and delivery.provider_message_id = attempt.provider_message_id
                )
              )
                and delivery.classification in (
                  'delivered', 'failed', 'complained'
                )
              order by
                delivery.occurred_at desc,
                delivery.received_at desc,
                delivery.id desc
              limit 1
            ) terminal on true
            where attempt.outcome = 'accepted'
              and terminal.classification in ('failed', 'complained')
          ), attribution_issues as (
            select
              delivery.received_at as "occurredAt",
              coalesce(practice.name, 'Unattributed auth email') as "practiceName",
              null::text as source,
              null::text as outcome,
              case
                when delivery.attribution = 'identity_conflict'
                  then 'delivery_identity_conflict'
                else 'delivery_attribution_unmatched'
              end as reason
            from auth_email_delivery_events delivery
            left join auth_email_attempts attempt
              on attempt.id = delivery.attempt_id
              or (
                delivery.attempt_id is null
                and attempt.provider = delivery.provider
                and attempt.provider_message_id = delivery.provider_message_id
              )
            left join practices practice
              on practice.id = attempt.practice_id
             and practice.deleted_at is null
            where delivery.attribution = 'identity_conflict'
              or (
                delivery.attribution = 'unmatched'
                and attempt.id is null
              )
          ), identity_mismatches as (
            select
              delivery.received_at as "occurredAt",
              practice.name as "practiceName",
              attempt.source::text as source,
              attempt.outcome::text as outcome,
              'delivery_identity_conflict'::text as reason
            from auth_email_delivery_events delivery
            join auth_email_attempts attempt
              on attempt.id = delivery.attempt_id
            join practices practice
              on practice.id = attempt.practice_id
             and practice.deleted_at is null
            where delivery.provider <> attempt.provider
               or (
                 attempt.provider_message_id is not null
                 and delivery.provider_message_id <> attempt.provider_message_id
               )
          ), webhook_conflicts as (
            select
              quarantine.received_at as "occurredAt",
              coalesce(practice.name, 'Unattributed auth email') as "practiceName",
              attempt.source::text as source,
              attempt.outcome::text as outcome,
              'webhook_payload_conflict'::text as reason
            from auth_email_webhook_conflicts quarantine
            join auth_email_delivery_events original
              on original.webhook_id = quarantine.original_webhook_id
            left join auth_email_attempts attempt
              on attempt.id = original.attempt_id
              or (
                original.attempt_id is null
                and attempt.provider = original.provider
                and attempt.provider_message_id = original.provider_message_id
              )
            left join practices practice
              on practice.id = attempt.practice_id
             and practice.deleted_at is null
          ), provider_identity_conflicts as (
            select
              conflict.occurred_at as "occurredAt",
              practice.name as "practiceName",
              conflict.source::text as source,
              attempt.outcome::text as outcome,
              'provider_identity_conflict'::text as reason
            from auth_email_provider_identity_conflicts conflict
            join auth_email_attempts attempt
              on attempt.id = conflict.attempt_id
            join practices practice
              on practice.id = attempt.practice_id
             and practice.deleted_at is null
          ), queue as (
            select * from attempt_issues
            union all
            select * from delivery_incidents
            union all
            select * from attribution_issues
            union all
            select * from identity_mismatches
            union all
            select * from webhook_conflicts
            union all
            select * from provider_identity_conflicts
          )
          select
            "occurredAt",
            "practiceName",
            source,
            outcome,
            reason,
            greatest(
              0,
              floor(extract(epoch from (now() - "occurredAt")) / 60)
            )::int as "ageMinutes"
          from queue
          order by "occurredAt" asc, reason asc
          limit ${input.limit}
        `);

        return {
          cacheControl: "no-store" as const,
          items: rowsFromExecute<{
            occurredAt: Date;
            practiceName: string;
            source: "registration" | "authenticated_resend" | null;
            outcome:
              | "reserved"
              | "accepted"
              | "definite_failure"
              | "outcome_unknown"
              | null;
            reason:
              | "provider_outcome_missing"
              | "provider_outcome_unknown"
              | "provider_definite_failure"
              | "delivery_confirmation_missing"
              | "delivery_failed"
              | "delivery_complained"
              | "delivery_identity_conflict"
              | "delivery_attribution_unmatched"
              | "webhook_payload_conflict"
              | "provider_identity_conflict";
            ageMinutes: number;
          }>(result).map((row) => ({
            ...row,
            providerMessageHint: null,
          })),
        };
      });
    }),

  /** Cross-tenant operations overview: practices, plans, status, usage, MRR. */
  overview: platformAdminProcedure.query(async () =>
    // Bypass tenant RLS — this view legitimately spans all practices.
    withSystem(db, async (tx) => {
      const rows = await tx
        .select({
          id: practices.id,
          name: practices.name,
          tier: practices.subscriptionTier,
          billingStatus: practices.billingStatus,
          trialEndsAt: practices.trialEndsAt,
          timezone: practices.timezone,
          country: practices.country,
          createdAt: practices.createdAt,
          settings: practices.settings,
        })
        .from(practices)
        .where(isNull(practices.deletedAt))
        .orderBy(desc(practices.createdAt));

      const countBy = async (
        table:
          | typeof users
          | typeof clients
          | typeof patients
          | typeof locations,
      ) => {
        const res = await tx
          .select({
            practiceId: table.practiceId,
            c: sql<number>`count(*)::int`,
          })
          .from(table)
          .where(isNull(table.deletedAt))
          .groupBy(table.practiceId);
        return new Map(res.map((r) => [r.practiceId, Number(r.c)]));
      };

      const [
        userCounts,
        clientCounts,
        patientCounts,
        locationCounts,
        adminRows,
      ] = await Promise.all([
        countBy(users),
        countBy(clients),
        countBy(patients),
        countBy(locations),
        tx
          .select({
            practiceId: users.practiceId,
            name: users.name,
            email: users.email,
            emailVerifiedAt: users.emailVerifiedAt,
            createdAt: users.createdAt,
          })
          .from(users)
          .where(and(eq(users.role, "admin"), isNull(users.deletedAt)))
          .orderBy(users.practiceId, users.createdAt),
      ]);

      const primaryAdminByPractice = new Map<
        string,
        (typeof adminRows)[number]
      >();
      for (const admin of adminRows) {
        if (!primaryAdminByPractice.has(admin.practiceId)) {
          primaryAdminByPractice.set(admin.practiceId, admin);
        }
      }

      const practiceRows = rows.map((p) => {
        const { settings, ...practice } = p;
        const primaryAdmin = primaryAdminByPractice.get(p.id);
        const userCount = userCounts.get(p.id) ?? 0;
        const locationCount = Math.max(1, locationCounts.get(p.id) ?? 0);
        const estimatedMrr =
          p.billingStatus === "active" && getPlan(p.tier).tier === "cloud"
            ? locationCount * CLOUD_LOCATION_UNIT_PRICE_MONTHLY_USD +
              userCount * CLOUD_SEAT_UNIT_PRICE_MONTHLY_USD
            : 0;
        return {
          ...practice,
          ...conversionContext(settings),
          userCount,
          locationCount,
          estimatedMrr,
          clientCount: clientCounts.get(p.id) ?? 0,
          patientCount: patientCounts.get(p.id) ?? 0,
          adminName: primaryAdmin?.name ?? null,
          adminEmail: primaryAdmin?.email ?? null,
          adminEmailVerifiedAt: primaryAdmin?.emailVerifiedAt ?? null,
        };
      });

      // MRR: active hosted Cloud subscriptions use hybrid location + staff pricing.
      const estimatedMrr = practiceRows
        .filter(
          (p) =>
            p.billingStatus === "active" && getPlan(p.tier).tier === "cloud",
        )
        .reduce((sum, p) => sum + p.estimatedMrr, 0);

      const byTier: Record<PlanTier, number> = {
        free: 0,
        cloud: 0,
        enterprise: 0,
      };
      for (const p of practiceRows) {
        const t = getPlan(p.tier).tier;
        byTier[t] += 1;
      }

      const overviewNow = new Date();

      return {
        practices: practiceRows,
        totals: {
          practices: practiceRows.length,
          estimatedMrr,
          byTier,
          activeTrials: practiceRows.filter(
            (p) =>
              p.billingStatus === "trialing" &&
              p.trialEndsAt != null &&
              p.trialEndsAt.getTime() > overviewNow.getTime(),
          ).length,
          active: practiceRows.filter((p) => p.billingStatus === "active")
            .length,
          pastDue: practiceRows.filter((p) => p.billingStatus === "past_due")
            .length,
        },
      };
    }),
  ),

  /**
   * Platform-operator tooling: give a trialing practice more time. Extends
   * from the later of now / the current trial end, so a lapsed no-card trial
   * comes back to life. Paid, past-due, and canceled practices are managed in
   * Stripe, never here.
   */
  extendTrial: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        days: z.number().int().min(1).max(90),
      }),
    )
    .mutation(async ({ input }) =>
      withSystem(db, async (tx) => {
        const [practice] = await tx
          .select({
            id: practices.id,
            billingStatus: practices.billingStatus,
            trialEndsAt: practices.trialEndsAt,
          })
          .from(practices)
          .where(
            and(
              eq(practices.id, input.practiceId),
              isNull(practices.deletedAt),
            ),
          )
          .limit(1);

        if (!practice) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Practice not found.",
          });
        }
        if (practice.billingStatus !== "trialing") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Only trialing practices can be extended. Paid and canceled practices are managed through Stripe.",
          });
        }

        const now = Date.now();
        const base =
          practice.trialEndsAt && practice.trialEndsAt.getTime() > now
            ? practice.trialEndsAt.getTime()
            : now;
        const trialEndsAt = new Date(base + input.days * 24 * 60 * 60 * 1000);

        await tx
          .update(practices)
          .set({ trialEndsAt, updatedAt: new Date() })
          .where(eq(practices.id, input.practiceId));

        return { practiceId: input.practiceId, trialEndsAt };
      }),
    ),

  /** Reversibly exclude internal/test practices from conversion reporting. */
  setAnalyticsExcluded: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        excluded: z.boolean(),
      }),
    )
    .mutation(async ({ input }) =>
      withSystem(db, async (tx) => {
        const [updated] = await tx
          .update(practices)
          .set({
            settings: sql`coalesce(${practices.settings}, '{}'::jsonb) || ${JSON.stringify(
              {
                analyticsExcluded: input.excluded,
              },
            )}::jsonb`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(practices.id, input.practiceId),
              isNull(practices.deletedAt),
            ),
          )
          .returning({ id: practices.id });

        if (!updated) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Practice not found.",
          });
        }
        return { practiceId: input.practiceId, excluded: input.excluded };
      }),
    ),

  /** Bounded, PHI-free, read-only launch and delivery exception monitor. */
  smsOperationsHealth: platformAdminProcedure.query(() => {
    noStore();
    return getSmsOperationsHealth(db);
  }),

  /** Bounded provider-event state only; bodies, phones and provider detail stay server-side. */
  smsProviderEventQueue: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid().optional(),
        limit: z.number().int().min(1).max(100).default(50),
      }),
    )
    .query(({ input }) => {
      noStore();
      return loadSmsProviderEventQueue(db, input);
    }),

  /** Append an audited, evidence-bound resolution for one exact incident. */
  resolveSmsProviderEvent: platformAdminProcedure
    .input(smsProviderEventResolutionInput)
    .mutation(async ({ ctx, input }) => {
      const actor = platformMessagingRegistrationActor(ctx.session!.user);
      if (actor.actorType !== "platform_operator") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Platform admin access only.",
        });
      }
      try {
        return await resolveSmsProviderEvent({
          ...input,
          conflictId: input.conflictId ?? null,
          actorIdentity: actor.actorIdentity,
          actorName: actor.actorName,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        throw new TRPCError({
          code:
            message.includes("collision") ||
            message.includes("already resolved")
              ? "CONFLICT"
              : "PRECONDITION_FAILED",
          message:
            message ||
            "Provider-event resolution evidence could not be validated.",
        });
      }
    }),

  /** PHI-free append-only history; resolved work is separate from the live queue. */
  smsProviderEventResolutionHistory: platformAdminProcedure
    .input(
      z
        .object({
          practiceId: z.string().guid().optional(),
          limit: z.number().int().min(1).max(100).default(50),
        })
        .strict(),
    )
    .query(({ input }) => {
      noStore();
      return loadSmsProviderEventResolutionHistory(db, input);
    }),

  /** Secret-free structural configuration state for the platform operator. */
  hostedSmsConfiguration: platformAdminProcedure.query(() => {
    noStore();
    return hostedSmsConfigurationDiagnostics();
  }),

  checkTelnyxAccountAccess: platformAdminProcedure.query(() => {
    noStore();
    return checkTelnyxAccountAccess();
  }),

  /** Newest-first, PHI-free carrier lifecycle evidence for one exact clinic. */
  messagingRegistrationHistory: platformAdminProcedure
    .input(
      z
        .object({
          practiceId: z.string().guid(),
          limit: z.number().int().min(1).max(200).default(100),
        })
        .strict(),
    )
    .query(({ input }) => {
      noStore();
      return withSystem(db, async (tx) => {
        const rows = await tx
          .select({
            id: messagingRegistrationEvents.id,
            createdAt: messagingRegistrationEvents.createdAt,
            practiceId: messagingRegistrationEvents.practiceId,
            registrationId: messagingRegistrationEvents.registrationId,
            locationId: messagingRegistrationEvents.locationId,
            eventType: messagingRegistrationEvents.eventType,
            operation: messagingRegistrationEvents.operation,
            statusBefore: messagingRegistrationEvents.statusBefore,
            statusAfter: messagingRegistrationEvents.statusAfter,
            provider: messagingRegistrationEvents.provider,
            providerBrandId: messagingRegistrationEvents.providerBrandId,
            providerCampaignId: messagingRegistrationEvents.providerCampaignId,
            messagingProfileId: messagingRegistrationEvents.messagingProfileId,
            providerBrandStatus:
              messagingRegistrationEvents.providerBrandStatus,
            providerCampaignStatus:
              messagingRegistrationEvents.providerCampaignStatus,
            actorType: messagingRegistrationEvents.actorType,
            actorIdentity: messagingRegistrationEvents.actorIdentity,
            operationId: messagingRegistrationEvents.operationId,
            reasonCode: messagingRegistrationEvents.reasonCode,
          })
          .from(messagingRegistrationEvents)
          .where(eq(messagingRegistrationEvents.practiceId, input.practiceId))
          .orderBy(
            desc(messagingRegistrationEvents.createdAt),
            desc(messagingRegistrationEvents.id),
          )
          .limit(input.limit + 1);
        const truncated = rows.length > input.limit;
        return {
          cacheControl: "no-store" as const,
          events: rows.slice(0, input.limit).map((row) => ({
            id: row.id,
            createdAt: row.createdAt,
            practiceId: row.practiceId,
            registrationId: row.registrationId,
            locationId: row.locationId,
            eventType: row.eventType,
            operation: row.operation,
            statusBefore: row.statusBefore,
            statusAfter: row.statusAfter,
            provider: row.provider,
            providerBrandId: row.providerBrandId,
            providerCampaignId: row.providerCampaignId,
            messagingProfileId: row.messagingProfileId,
            providerBrandStatus: row.providerBrandStatus,
            providerCampaignStatus: row.providerCampaignStatus,
            actorType: row.actorType,
            actorLabel:
              row.actorType === "clinic_user"
                ? "Clinic admin"
                : row.actorType === "platform_operator"
                  ? row.actorIdentity || "OpenVPM operator"
                  : "OpenVPM system",
            operationId: row.operationId,
            reasonCode: row.reasonCode,
          })),
          truncated,
        };
      });
    }),

  /** Redacted A2P work queue. Legal tax IDs are never exposed here. */
  messagingRegistrationQueue: platformAdminProcedure.query(async () =>
    withSystem(db, async (tx) => {
      const rows = await tx
        .select({
          id: messagingRegistrations.id,
          practiceId: messagingRegistrations.practiceId,
          practiceName: practices.name,
          programKind: messagingRegistrations.programKind,
          displayName: messagingRegistrations.displayName,
          legalName: messagingRegistrations.legalName,
          entityType: messagingRegistrations.entityType,
          taxIdLast4: messagingRegistrations.taxIdLast4,
          status: messagingRegistrations.status,
          statusDetail: messagingRegistrations.statusDetail,
          providerBrandId: messagingRegistrations.providerBrandId,
          providerBrandStatus: messagingRegistrations.providerBrandStatus,
          providerCampaignId: messagingRegistrations.providerCampaignId,
          providerCampaignStatus: messagingRegistrations.providerCampaignStatus,
          attemptCount: messagingRegistrations.attemptCount,
          lastSubmittedAt: messagingRegistrations.lastSubmittedAt,
          lastSyncedAt: messagingRegistrations.lastSyncedAt,
          lastError: messagingRegistrations.lastError,
          submissionLockAt: messagingRegistrations.submissionLockAt,
          updatedAt: messagingRegistrations.updatedAt,
        })
        .from(messagingRegistrations)
        .innerJoin(
          practices,
          and(
            eq(practices.id, messagingRegistrations.practiceId),
            isNull(practices.deletedAt),
          ),
        )
        .where(isNull(messagingRegistrations.deletedAt))
        .orderBy(desc(messagingRegistrations.updatedAt));

      const senders = await tx
        .select({
          practiceId: locationMessaging.practiceId,
          locationId: locationMessaging.locationId,
          provider: locationMessaging.provider,
          messagingProfileId: locationMessaging.messagingProfileId,
          senderLast4: sql<
            string | null
          >`nullif(right(regexp_replace(coalesce(${locationMessaging.senderE164}, ''), '[^0-9]', '', 'g'), 4), '')`,
          registrationStatus: locationMessaging.registrationStatus,
          registrationDetail: locationMessaging.registrationDetail,
          providerProfileReady: locationMessaging.providerProfileReady,
          providerProfileSyncedAt: locationMessaging.providerProfileSyncedAt,
          enabled: locationMessaging.enabled,
        })
        .from(locationMessaging)
        .where(isNull(locationMessaging.deletedAt));
      return rows.map((row) => ({
        ...row,
        senders: senders
          .filter((sender) => sender.practiceId === row.practiceId)
          .map((sender) => ({
            ...sender,
            providerProfileReady:
              sender.providerProfileReady &&
              sender.providerProfileSyncedAt !== null &&
              sender.providerProfileSyncedAt.getTime() >=
                Date.now() - MESSAGING_PROVIDER_PROFILE_ATTESTATION_MAX_AGE_MS,
          })),
      }));
    }),
  ),

  /** Read the exact provider profile and every prerequisite without mutating it. */
  inspectMessagingProfile: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        locationId: z.string().guid(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const actor = platformMessagingRegistrationActor(ctx.session!.user);
      try {
        const inspection = await inspectMessagingProviderReadiness(input);
        const { profile, blockers } = inspection;
        const ready = blockers.length === 0 && profile.enabled === true;
        if (ready) {
          await recordMessagingProfileReady({
            ...input,
            detail:
              "Provider profile is active and verified. A clinic admin may now enable this approved pilot sender.",
            expected: expectedMessagingProfileState(inspection),
            eventType: "provider_profile_verified",
            actor,
          });
        } else {
          await updateMessagingSenderDisabled({
            ...input,
            detail:
              blockers.length > 0
                ? `Provider profile is not ready: ${blockers.join("; ")}.`
                : "Provider profile is verified but remains disabled. Clinic sending stays off.",
            syncedAt: new Date(),
          });
        }
        return {
          locationId: input.locationId,
          enabled: profile.enabled === true,
          activationReady: blockers.length === 0,
          clinicEnableReady: ready,
          blockers,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw providerFailure(error);
      }
    }),

  /**
   * Explicit provider-side profile switch. Clinic sending remains disabled
   * until its own admin performs the final, separately allowlisted enable.
   */
  setMessagingProfileEnabled: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        locationId: z.string().guid(),
        enabled: z.boolean(),
        confirmProviderMutation: z.literal(true),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertMessagingProviderMutationsEnabled();
      if (input.enabled) assertHostedInboundProjectionEnabled();
      return withMessagingProviderEffectsAllowed(
        input.practiceId,
        async (providerTx) => {
          const actor = platformMessagingRegistrationActor(ctx.session!.user);
          const sender = await messagingSenderForOperator(
            input.practiceId,
            input.locationId,
          );

          if (!input.enabled) {
            await updateMessagingSenderDisabled({
              ...input,
              detail:
                "OpenVPM disabled the provider profile. Clinic sending remains off.",
              syncedAt: null,
            });
            try {
              const targetSender = await messagingSenderForOperator(
                input.practiceId,
                input.locationId,
              );
              const registration = await registrationForOperator(
                input.practiceId,
              );
              let profile = await getMessagingProfile(
                targetSender.messagingProfileId,
              );
              const reused = profile.enabled === false;
              if (!reused) {
                assertMessagingProviderMutationsEnabled();
                await updateMessagingProfileEnabled({
                  profileId: targetSender.messagingProfileId,
                  enabled: false,
                });
                profile = await getMessagingProfile(
                  targetSender.messagingProfileId,
                );
              }
              if (profile.enabled !== false) {
                throw new TRPCError({
                  code: "BAD_GATEWAY",
                  message:
                    "Telnyx did not confirm that the messaging profile is disabled.",
                });
              }
              await recordMessagingProfileDisabled({
                ...input,
                detail:
                  "OpenVPM disabled the provider profile. Clinic sending remains off.",
                expected: {
                  messagingProfileId: targetSender.messagingProfileId,
                  senderE164: targetSender.senderE164,
                },
                registration,
                actor,
              });
              return {
                locationId: input.locationId,
                enabled: false,
                clinicEnabled: false,
                reused,
              };
            } catch (error) {
              if (error instanceof TRPCError) throw error;
              throw providerFailure(error);
            }
          }

          if (sender.enabled) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                "Turn off clinic sending before changing its provider profile.",
            });
          }

          await updateMessagingSenderDisabled({
            ...input,
            detail:
              "OpenVPM is verifying the provider profile. Clinic sending remains off.",
            syncedAt: null,
          });

          try {
            const preconfigurationInspection =
              await inspectMessagingProviderReadiness({
                ...input,
                requireAutoresponses: false,
              });
            if (preconfigurationInspection.blockers.length > 0) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: `Provider profile is not safe to configure: ${preconfigurationInspection.blockers.join(
                  "; ",
                )}.`,
              });
            }
            assertMessagingProviderMutationsEnabled();
            await ensureMessagingProfileAutoresponses(
              preconfigurationInspection.sender.messagingProfileId,
              {
                assertMutationAllowed: assertMessagingProviderMutationsEnabled,
                expectedPolicy: messagingProfileAutoresponsesForProgram({
                  programKind:
                    preconfigurationInspection.registration.programKind,
                  displayName:
                    preconfigurationInspection.registration.displayName,
                  businessPhone:
                    preconfigurationInspection.registration.businessPhone,
                }),
              },
            );
            const inspection = await inspectMessagingProviderReadiness(input);
            if (inspection.blockers.length > 0) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: `Provider profile is not safe to enable: ${inspection.blockers.join(
                  "; ",
                )}.`,
              });
            }
            let profile = inspection.profile;
            const inspectedSender = inspection.sender;
            const reused = profile.enabled === true;
            if (!reused) {
              assertMessagingProviderMutationsEnabled();
              await updateMessagingProfileEnabled({
                profileId: inspectedSender.messagingProfileId,
                enabled: true,
              });
              const [profileReadback, autoresponseReadback] = await Promise.all(
                [
                  getMessagingProfile(inspectedSender.messagingProfileId),
                  getMessagingProfileAutoresponses(
                    inspectedSender.messagingProfileId,
                  ),
                ],
              );
              profile = profileReadback;
              const readbackIssues = [
                ...messagingProfileSafetyIssues(profile, {
                  id: inspectedSender.messagingProfileId,
                  name: openVpmMessagingProfileName(inspectedSender.locationId),
                  webhookUrl: telnyxRegistrationWebhookUrl(),
                }),
                ...messagingProfileAutoresponseSafetyIssues(
                  autoresponseReadback,
                  messagingProfileAutoresponsesForProgram({
                    programKind: inspection.registration.programKind,
                    displayName: inspection.registration.displayName,
                    businessPhone: inspection.registration.businessPhone,
                  }),
                ),
              ];
              if (profile.enabled !== true || readbackIssues.length > 0) {
                throw new TRPCError({
                  code: "BAD_GATEWAY",
                  message:
                    "Telnyx did not confirm the exact safe messaging-profile state.",
                });
              }
            }
            await recordMessagingProfileReady(
              {
                ...input,
                detail:
                  "Provider profile is active and verified. A clinic admin may now enable this approved pilot sender.",
                expected: expectedMessagingProfileState(inspection),
                eventType: "provider_profile_enabled",
                actor,
              },
              providerTx,
            );
            return {
              locationId: input.locationId,
              enabled: true,
              clinicEnabled: false,
              reused,
            };
          } catch (error) {
            if (error instanceof TRPCError) throw error;
            throw providerFailure(error);
          }
        },
        {
          requireProviderEventClear: input.enabled,
          locationId: input.locationId,
        },
      );
    }),

  /** Fee-bearing TCR brand creation; platform operator only and explicitly confirmed. */
  submitMessagingBrand: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        confirmProviderCharges: z.literal(true),
        retryAfterProviderReview: z.boolean().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertMessagingProviderMutationsEnabled();
      return withMessagingProviderEffectsAllowed(input.practiceId, async () => {
        const actor = platformMessagingRegistrationActor(ctx.session!.user);
        const registration = await registrationForOperator(input.practiceId);
        assertDesignatedRegistration(input.practiceId, registration);
        if (registration.providerBrandId) {
          return {
            ok: true,
            providerBrandId: registration.providerBrandId,
            reused: true,
          };
        }
        if (registration.programKind === "staff_pilot") {
          await verifiedStaffPilotSender(input.practiceId);
        }
        const lockId = await claimRegistrationOperation({
          registration,
          operation: "brand",
          allowReviewedRetry: input.retryAfterProviderReview,
          actor,
        });
        try {
          assertMessagingProviderMutationsEnabled();
          const brand = await createA2pBrand({
            programKind: registration.programKind,
            entityType: registration.entityType,
            displayName: registration.displayName,
            legalName: registration.legalName,
            ein: decryptRegistrationTaxId(registration.taxIdEncrypted),
            firstName: registration.contactFirstName,
            lastName: registration.contactLastName,
            email: registration.contactEmail,
            phone: registration.businessPhone,
            street: registration.street,
            city: registration.city,
            state: registration.state,
            postalCode: registration.postalCode,
            website: registration.website,
            webhookUrl: telnyxRegistrationWebhookUrl(),
          });
          await finishRegistrationOperation({
            registrationId: registration.id,
            lockId,
            values: {
              providerBrandId: brand.brandId,
              providerBrandStatus: brand.identityStatus ?? brand.status,
              status:
                brand.identityStatus === "UNVERIFIED"
                  ? "action_required"
                  : "pending",
              statusDetail:
                brand.identityStatus === "UNVERIFIED"
                  ? "Carrier could not verify the clinic identity; OpenVPM review is required."
                  : "Carrier brand submitted. Waiting for identity verification.",
              lastError: brand.failureReasons,
              lastSyncedAt: new Date(),
            },
            operation: "brand_submission",
            eventType: "provider_operation_succeeded",
            reasonCode: "carrier_brand_submitted",
            actor,
          });
          return { ok: true, providerBrandId: brand.brandId, reused: false };
        } catch (error) {
          await failRegistrationOperation({
            registrationId: registration.id,
            practiceId: registration.practiceId,
            lockId,
            error,
            operation: "brand_submission",
            actor,
          });
          throw providerFailure(error);
        }
      });
    }),

  /** Fee-bearing campaign submission with reference-id recovery before POST. */
  submitMessagingCampaign: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        confirmProviderCharges: z.literal(true),
        retryAfterProviderReview: z.boolean().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertMessagingProviderMutationsEnabled();
      return withMessagingProviderEffectsAllowed(input.practiceId, async () => {
        const actor = platformMessagingRegistrationActor(ctx.session!.user);
        const registration = await registrationForOperator(input.practiceId);
        assertDesignatedRegistration(input.practiceId, registration);
        if (!registration.providerBrandId) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Submit the clinic brand before its campaign.",
          });
        }
        const providerBrandId = registration.providerBrandId;
        if (registration.providerCampaignId) {
          return {
            ok: true,
            providerCampaignId: registration.providerCampaignId,
            reused: true,
          };
        }

        const brand = await getA2pBrand(providerBrandId);
        if (
          !providerRegistrationIdentityMatches({
            practiceId: input.practiceId,
            registration,
            brand,
            campaign: null,
          })
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "The verified carrier brand identity does not match this clinic.",
          });
        }
        if (
          !new Set(["VERIFIED", "VETTED_VERIFIED"]).has(
            brand.identityStatus ?? "",
          ) ||
          (brand.status !== null && brand.status.toUpperCase() !== "OK")
        ) {
          await withSystem(db, async (tx) => {
            const [updated] = await tx
              .update(messagingRegistrations)
              .set({
                providerBrandStatus: brand.identityStatus ?? brand.status,
                status:
                  brand.identityStatus === "UNVERIFIED"
                    ? "action_required"
                    : "pending",
                statusDetail:
                  "Carrier brand verification must finish before campaign submission.",
                lastError: brand.failureReasons,
                lastSyncedAt: new Date(),
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(messagingRegistrations.id, registration.id),
                  eq(messagingRegistrations.status, registration.status),
                  eq(messagingRegistrations.providerBrandId, providerBrandId),
                  isNull(messagingRegistrations.providerCampaignId),
                  isNull(messagingRegistrations.submissionLockId),
                  isNull(messagingRegistrations.deletedAt),
                ),
              )
              .returning();
            if (!updated) {
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "Registration changed during carrier brand inspection. Refresh and retry.",
              });
            }
            await recordMessagingRegistrationEvent(tx, {
              registration: updated,
              eventType: "provider_state_observed",
              operation: "brand_submission",
              statusBefore: registration.status,
              operationId: randomUUID(),
              reasonCode: "carrier_brand_not_verified",
              actor,
            });
          });
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Carrier brand verification is not complete.",
          });
        }

        const referenceId = campaignReferenceId(
          input.practiceId,
          registration.programKind,
        );
        const recovered = await findA2pCampaignByReference({
          brandId: providerBrandId,
          referenceId,
        });
        if (recovered) {
          if (registration.programKind === "staff_pilot") {
            if (
              recovered.usecase !== "ACCOUNT_NOTIFICATION" ||
              !registration.staffPilotSenderE164 ||
              !registration.staffPilotMessagingProfileId
            ) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message:
                  "Recovered campaign does not match the registered staff program and dedicated sender.",
              });
            }
            const sender = await verifiedStaffPilotSender(input.practiceId);
            if (
              sender.senderE164 !== registration.staffPilotSenderE164 ||
              sender.messagingProfileId !==
                registration.staffPilotMessagingProfileId
            ) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message:
                  "Recovered campaign does not match the current staff sender and profile.",
              });
            }
          }
          await withSystem(db, async (tx) => {
            const [updated] = await tx
              .update(messagingRegistrations)
              .set({
                providerCampaignId: recovered.campaignId,
                providerCampaignStatus:
                  recovered.campaignStatus ??
                  recovered.status ??
                  recovered.submissionStatus,
                status: "pending",
                statusDetail:
                  "Recovered the existing carrier campaign; awaiting approval.",
                lastError: recovered.failureReasons,
                lastSyncedAt: new Date(),
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(messagingRegistrations.id, registration.id),
                  eq(messagingRegistrations.status, registration.status),
                  eq(messagingRegistrations.providerBrandId, providerBrandId),
                  isNull(messagingRegistrations.providerCampaignId),
                  unchangedStaffRegistration(registration),
                  isNull(messagingRegistrations.submissionLockId),
                  isNull(messagingRegistrations.deletedAt),
                ),
              )
              .returning();
            if (!updated) {
              throw new TRPCError({
                code: "CONFLICT",
                message: "Registration changed during campaign recovery.",
              });
            }
            await recordMessagingRegistrationEvent(tx, {
              registration: updated,
              eventType: "provider_operation_succeeded",
              operation: "campaign_submission",
              statusBefore: registration.status,
              operationId: randomUUID(),
              reasonCode: "carrier_campaign_recovered",
              actor,
            });
          });
          return {
            ok: true,
            providerCampaignId: recovered.campaignId,
            reused: true,
          };
        }

        let staffSender: Awaited<
          ReturnType<typeof verifiedStaffPilotSender>
        > | null = null;
        if (registration.programKind === "staff_pilot") {
          await qualifyStaffPilotCampaign(providerBrandId);
          staffSender = await verifiedStaffPilotSender(input.practiceId);
          if (
            registration.staffPilotSenderE164 &&
            (registration.staffPilotSenderE164 !== staffSender.senderE164 ||
              registration.staffPilotMessagingProfileId !==
                staffSender.messagingProfileId)
          ) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                "The verified number differs from the saved staff campaign sender.",
            });
          }
        }

        const lockId = await claimRegistrationOperation({
          registration,
          verifiedStaffPilotSender: staffSender,
          operation: "campaign",
          allowReviewedRetry: input.retryAfterProviderReview,
          actor,
        });
        try {
          const programUrls = messagingProgramUrls(registration.practiceId);
          const copy = messagingCampaignCopy({
            programKind: registration.programKind,
            staffPilotSenderE164: staffSender?.senderE164,
            displayName: registration.displayName,
            businessPhone: registration.businessPhone,
            website: registration.website,
            programUrl: programUrls.programUrl,
            privacyPolicyUrl: registration.privacyPolicyUrl,
            termsUrl: registration.termsUrl,
            optInUrl: programUrls.optInUrl,
          });
          assertMessagingProviderMutationsEnabled();
          const campaign = await createA2pCampaign({
            programKind: registration.programKind,
            brandId: providerBrandId,
            referenceId,
            displayName: registration.displayName,
            ...copy,
            privacyPolicyUrl: registration.privacyPolicyUrl,
            termsUrl: registration.termsUrl,
            webhookUrl: telnyxRegistrationWebhookUrl(),
          });
          await finishRegistrationOperation({
            registrationId: registration.id,
            lockId,
            values: {
              providerBrandStatus: brand.identityStatus ?? brand.status,
              providerCampaignId: campaign.campaignId,
              providerCampaignStatus:
                campaign.campaignStatus ??
                campaign.status ??
                campaign.submissionStatus,
              status: "pending",
              statusDetail:
                "Carrier campaign submitted. Waiting for mobile-network approval.",
              lastError: campaign.failureReasons,
              lastSyncedAt: new Date(),
            },
            operation: "campaign_submission",
            eventType: "provider_operation_succeeded",
            reasonCode: "carrier_campaign_submitted",
            actor,
          });
          return {
            ok: true,
            providerCampaignId: campaign.campaignId,
            reused: false,
          };
        } catch (error) {
          await failRegistrationOperation({
            registrationId: registration.id,
            practiceId: registration.practiceId,
            lockId,
            error,
            operation: "campaign_submission",
            actor,
          });
          throw providerFailure(error);
        }
      });
    }),

  /** Idempotent number-to-campaign assignment; never enables sending. */
  assignMessagingNumbers: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        confirmProviderMutation: z.literal(true),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertMessagingProviderMutationsEnabled();
      return withMessagingProviderEffectsAllowed(input.practiceId, async () => {
        const actor = platformMessagingRegistrationActor(ctx.session!.user);
        const registration = await registrationForOperator(input.practiceId);
        assertDesignatedRegistration(input.practiceId, registration);
        if (!registration.providerCampaignId || !registration.providerBrandId) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "An approved brand and campaign are required before assignment.",
          });
        }
        const campaign = await getA2pCampaign(registration.providerCampaignId);
        const brand = await getA2pBrand(registration.providerBrandId);
        if (
          !providerRegistrationIdentityMatches({
            practiceId: input.practiceId,
            registration,
            brand,
            campaign,
          })
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "The carrier brand or campaign identity does not match this clinic.",
          });
        }
        if (!telnyxCampaignIsActive(campaign)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "The carrier campaign is not fully active yet.",
          });
        }
        const senders = await withSystem(db, async (tx) =>
          tx
            .select({
              phoneNumber: locationMessaging.senderE164,
              profileId: locationMessaging.messagingProfileId,
            })
            .from(locationMessaging)
            .where(
              and(
                eq(locationMessaging.practiceId, input.practiceId),
                eq(locationMessaging.provider, "telnyx"),
                isNull(locationMessaging.deletedAt),
                sql`nullif(trim(${locationMessaging.senderE164}), '') is not null`,
              ),
            ),
        );
        if (
          registration.programKind === "staff_pilot" &&
          (!registration.staffPilotSenderE164 ||
            senders.length !== 1 ||
            senders[0]?.phoneNumber !== registration.staffPilotSenderE164 ||
            senders[0]?.profileId !== registration.staffPilotMessagingProfileId)
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Only the dedicated number in the staff campaign can be assigned.",
          });
        }
        if (senders.length === 0) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Provision at least one clinic texting number first.",
          });
        }

        if (registration.programKind === "staff_pilot") {
          await verifiedStaffPilotSender(input.practiceId);
        }
        const lockId = await claimRegistrationOperation({
          registration,
          operation: "assignment",
          allowReviewedRetry: false,
          actor,
        });
        try {
          const assignments: TelnyxNumberAssignment[] = [];
          for (const sender of senders) {
            if (!sender.phoneNumber) continue;
            assertMessagingProviderMutationsEnabled();
            assignments.push(
              await ensureA2pNumberAssignment({
                phoneNumber: sender.phoneNumber,
                campaignId: registration.providerCampaignId,
              }),
            );
          }
          const observed = observedRegistrationStatus({
            brandIdentityStatus: registration.providerBrandStatus,
            campaignStatus: campaign.campaignStatus,
            campaignLifecycleStatus: campaign.status,
            campaignSubmissionStatus: campaign.submissionStatus,
            assignmentStatuses: assignments.map((row) => row.assignmentStatus),
          });
          const next = mergeRegistrationStatus("pending", observed);
          await withSystem(db, async (tx) => {
            const [updated] = await tx
              .update(messagingRegistrations)
              .set({
                providerCampaignStatus:
                  campaign.campaignStatus ??
                  campaign.status ??
                  campaign.submissionStatus,
                status: next,
                statusDetail:
                  next === "active"
                    ? "Carrier registration and all clinic number assignments are active."
                    : "Clinic numbers were submitted for carrier assignment.",
                lastError:
                  assignments
                    .map((row) => row.failureReasons)
                    .filter(Boolean)
                    .join("; ") || null,
                lastSyncedAt: new Date(),
                submissionLockId: null,
                submissionLockAt: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(messagingRegistrations.id, registration.id),
                  eq(messagingRegistrations.submissionLockId, lockId),
                  isNull(messagingRegistrations.deletedAt),
                ),
              )
              .returning();
            if (!updated) {
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "Registration changed while assigning carrier numbers.",
              });
            }
            await recordMessagingRegistrationEvent(tx, {
              registration: updated,
              eventType: "provider_operation_succeeded",
              operation: "number_assignment",
              statusBefore: "pending",
              operationId: lockId,
              reasonCode: "carrier_numbers_assigned",
              actor,
            });
            await tx
              .update(locationMessaging)
              .set({
                a2pBrandId: registration.providerBrandId,
                a2pCampaignId: registration.providerCampaignId,
                registrationStatus: next,
                registrationDetail:
                  next === "active"
                    ? "Carrier registration active. An admin may now enable sending."
                    : "Carrier number assignment is pending.",
                providerProfileReady: false,
                providerProfileSyncedAt: null,
                enabled: false,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(locationMessaging.practiceId, input.practiceId),
                  eq(locationMessaging.provider, "telnyx"),
                  isNull(locationMessaging.deletedAt),
                ),
              );
          });
          return { ok: true, status: next, assigned: assignments.length };
        } catch (error) {
          await failRegistrationOperation({
            registrationId: registration.id,
            practiceId: registration.practiceId,
            lockId,
            error,
            operation: "number_assignment",
            actor,
          });
          throw providerFailure(error);
        }
      });
    }),

  smsDeliveryEventQueue: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid().optional(),
        staleMinutes: z.number().int().min(15).max(10_080).default(60),
        limit: z.number().int().min(1).max(100).default(50),
      }),
    )
    .query(({ input }) => {
      noStore();
      return loadSmsDeliveryEventQueue(db, input);
    }),

  reconcileSmsDeliveryEvent: platformAdminProcedure
    .input(
      z.object({
        deliveryEventId: z.string().guid(),
        reconciliationId: z.string().guid(),
        reviewedHistoryId: z.string().guid().optional(),
        classification: z.enum(["sent", "failed", "delivered"]).optional(),
        reasonCode: z.enum([
          "exact_attribution_retry",
          "provider_portal_status_review",
          "projection_repair",
          "identity_conflict_review",
          "unmatched_evidence_review",
        ]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await reconcileSmsDeliveryEvent({
          deliveryEventId: input.deliveryEventId,
          reconciliationId: input.reconciliationId,
          reviewedHistoryId: input.reviewedHistoryId,
          classification: input.classification,
          reasonCode: input.reasonCode,
          actorIdentity: ctx.session!.user.email,
          actorName: ctx.session!.user.name?.trim() || ctx.session!.user.email,
        });
      } catch (error) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            error instanceof Error
              ? error.message
              : "SMS delivery reconciliation failed.",
        });
      }
    }),

  smsDeliveryEventDetail: platformAdminProcedure
    .input(
      z.object({
        deliveryEventId: z.string().guid(),
        historyLimit: z.number().int().min(1).max(200).default(100),
      }),
    )
    .query(({ input }) => {
      noStore();
      return withSystem(db, async (tx) => {
        const [event] = await tx
          .select({
            id: smsDeliveryEvents.id,
            receivedAt: smsDeliveryEvents.receivedAt,
            provider: smsDeliveryEvents.provider,
            providerEventId: smsDeliveryEvents.providerEventId,
            providerMessageId: smsDeliveryEvents.providerMessageId,
            providerEventType: smsDeliveryEvents.providerEventType,
            providerStatus: smsDeliveryEvents.providerStatus,
            providerErrorCode: smsDeliveryEvents.providerErrorCode,
            classification: smsDeliveryEvents.classification,
            payloadFingerprintSha256:
              smsDeliveryEvents.payloadFingerprintSha256,
          })
          .from(smsDeliveryEvents)
          .where(eq(smsDeliveryEvents.id, input.deliveryEventId))
          .limit(1);
        if (!event) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "SMS delivery evidence not found.",
          });
        }
        const candidateAttempts = event.providerMessageId
          ? await tx
              .select({
                practiceId: smsSendAttempts.practiceId,
                attemptId: smsSendAttempts.id,
              })
              .from(smsSendAttempts)
              .innerJoin(
                smsSendAttemptEvents,
                and(
                  eq(
                    smsSendAttemptEvents.practiceId,
                    smsSendAttempts.practiceId,
                  ),
                  eq(smsSendAttemptEvents.attemptId, smsSendAttempts.id),
                  eq(smsSendAttemptEvents.outcome, "accepted"),
                  eq(
                    smsSendAttemptEvents.providerMessageId,
                    event.providerMessageId,
                  ),
                ),
              )
              .where(eq(smsSendAttempts.provider, event.provider))
              .groupBy(smsSendAttempts.practiceId, smsSendAttempts.id)
              .orderBy(smsSendAttempts.practiceId, smsSendAttempts.id)
              .limit(101)
          : [];
        const history = await tx
          .select({
            id: smsDeliveryEventHistory.id,
            createdAt: smsDeliveryEventHistory.createdAt,
            reviewedHistoryId: smsDeliveryEventHistory.reviewedHistoryId,
            practiceId: smsDeliveryEventHistory.practiceId,
            attemptId: smsDeliveryEventHistory.attemptId,
            kind: smsDeliveryEventHistory.kind,
            result: smsDeliveryEventHistory.result,
            classification: smsDeliveryEventHistory.classification,
            eventKey: smsDeliveryEventHistory.eventKey,
          })
          .from(smsDeliveryEventHistory)
          .where(
            eq(smsDeliveryEventHistory.deliveryEventId, input.deliveryEventId),
          )
          .orderBy(
            desc(smsDeliveryEventHistory.createdAt),
            desc(smsDeliveryEventHistory.id),
          )
          .limit(input.historyLimit + 1);
        const truncated = history.length > input.historyLimit;
        const visibleHistory = history.slice(0, input.historyLimit).reverse();
        return {
          cacheControl: "no-store" as const,
          event: {
            ...event,
            providerMessageId: safeOperationalProviderId(
              event.providerMessageId,
            ),
          },
          candidateAttempts: candidateAttempts.slice(0, 100),
          candidateAttemptsTruncated: candidateAttempts.length > 100,
          history: visibleHistory,
          truncated,
        };
      });
    }),

  smsSendAttemptQueue: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid().optional(),
        staleMinutes: z
          .number()
          .int()
          .min(15)
          .max(7 * 24 * 60)
          .default(15),
        limit: z.number().int().min(1).max(100).default(50),
      }),
    )
    .query(({ input }) => {
      noStore();
      return loadSmsSendAttemptQueue(db, input);
    }),

  smsSendAttempt: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        attemptId: z.string().guid(),
      }),
    )
    .query(({ input }) => {
      noStore();
      return withSystem(db, async (tx) => {
        const [attempt] = await tx
          .select({
            id: smsSendAttempts.id,
            createdAt: smsSendAttempts.createdAt,
            practiceId: smsSendAttempts.practiceId,
            locationId: smsSendAttempts.locationId,
            communicationId: smsSendAttempts.communicationId,
            source: smsSendAttempts.source,
            provider: smsSendAttempts.provider,
          })
          .from(smsSendAttempts)
          .where(
            and(
              eq(smsSendAttempts.practiceId, input.practiceId),
              eq(smsSendAttempts.id, input.attemptId),
            ),
          )
          .limit(1);
        if (!attempt) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "SMS send attempt not found.",
          });
        }
        const events = await tx
          .select({
            id: smsSendAttemptEvents.id,
            createdAt: smsSendAttemptEvents.createdAt,
            kind: smsSendAttemptEvents.kind,
            outcome: smsSendAttemptEvents.outcome,
            providerMessageId: smsSendAttemptEvents.providerMessageId,
            eventKey: smsSendAttemptEvents.eventKey,
          })
          .from(smsSendAttemptEvents)
          .where(
            and(
              eq(smsSendAttemptEvents.practiceId, input.practiceId),
              eq(smsSendAttemptEvents.attemptId, input.attemptId),
            ),
          )
          .orderBy(
            desc(smsSendAttemptEvents.createdAt),
            desc(smsSendAttemptEvents.id),
          );
        return {
          cacheControl: "no-store" as const,
          attempt,
          events: events.map((event) => ({
            ...event,
            providerMessageId: safeOperationalProviderId(
              event.providerMessageId,
            ),
          })),
        };
      });
    }),

  reconcileSmsSendAttempt: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        attemptId: z.string().guid(),
        reconciliationId: z.string().guid(),
        outcome: z.enum(["accepted", "definite_failure"]),
        providerMessageId: z.string().trim().min(1).max(255).optional(),
        detail: z.string().trim().min(1).max(2000),
      }),
    )
    .mutation(({ ctx, input }) =>
      reconcileSmsSendAttempt({
        practiceId: input.practiceId,
        attemptId: input.attemptId,
        outcome: input.outcome,
        providerMessageId: input.providerMessageId,
        detail: input.detail,
        actorType: "platform_operator",
        actorUserId: ctx.session!.user.id,
        actorIdentity: ctx.session!.user.email,
        actorName: ctx.session!.user.name?.trim() || ctx.session!.user.email,
        reconciliationKey: `operator-reconciliation:${input.reconciliationId}`,
      }),
    ),

  resendSmsSendAttempt: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        attemptId: z.string().guid(),
        resendId: z.string().guid(),
      }),
    )
    .mutation(({ ctx, input }) =>
      resendSmsAttempt({
        practiceId: input.practiceId,
        attemptId: input.attemptId,
        idempotencyKey: `sms:operator-resend:${input.resendId}`,
        actorType: "platform_operator",
        actorUserId: ctx.session!.user.id,
        actorIdentity: ctx.session!.user.email,
        actorName: ctx.session!.user.name?.trim() || ctx.session!.user.email,
      }),
    ),

  /**
   * Recover an ambiguous provider timeout after an operator confirms the IDs in
   * the Telnyx portal. This clears a stale operation lock without creating or
   * charging for anything; reconciliation must run next.
   */
  attachMessagingProviderIds: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        providerBrandId: z.string().trim().min(3).max(128),
        providerCampaignId: z.string().trim().min(3).max(128).optional(),
        confirmProviderPortalReviewed: z.literal(true),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const actor = platformMessagingRegistrationActor(ctx.session!.user);
      const registration = await registrationForOperator(input.practiceId);
      assertDesignatedRegistration(input.practiceId, registration);
      if (
        registration.submissionLockId &&
        (!registration.submissionLockAt ||
          registration.submissionLockAt.getTime() >
            Date.now() - MESSAGING_SUBMISSION_LOCK_STALE_MS)
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "The provider operation is still within its 15-minute safety window.",
        });
      }
      return withSystem(db, async (tx) => {
        const [updated] = await tx
          .update(messagingRegistrations)
          .set({
            providerBrandId: input.providerBrandId,
            providerBrandStatus: null,
            providerCampaignId: input.providerCampaignId ?? null,
            providerCampaignStatus: null,
            status: "pending",
            statusDetail:
              "Provider IDs recovered by an OpenVPM operator; refresh status next.",
            submissionLockId: null,
            submissionLockAt: null,
            lastError: null,
            lastSyncedAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(messagingRegistrations.id, registration.id),
              eq(messagingRegistrations.status, registration.status),
              registration.providerBrandId
                ? eq(
                    messagingRegistrations.providerBrandId,
                    registration.providerBrandId,
                  )
                : isNull(messagingRegistrations.providerBrandId),
              registration.providerCampaignId
                ? eq(
                    messagingRegistrations.providerCampaignId,
                    registration.providerCampaignId,
                  )
                : isNull(messagingRegistrations.providerCampaignId),
              registration.submissionLockId
                ? eq(
                    messagingRegistrations.submissionLockId,
                    registration.submissionLockId,
                  )
                : isNull(messagingRegistrations.submissionLockId),
              isNull(messagingRegistrations.deletedAt),
            ),
          )
          .returning();
        if (!updated) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Registration changed during provider ID recovery. Refresh and review again.",
          });
        }
        await recordMessagingRegistrationEvent(tx, {
          registration: updated,
          eventType: "provider_ids_attached",
          operation: "provider_id_recovery",
          statusBefore: registration.status,
          operationId: randomUUID(),
          reasonCode: "provider_ids_attached_after_portal_review",
          actor,
        });
        await tx
          .update(locationMessaging)
          .set({
            enabled: false,
            registrationStatus: "pending",
            registrationDetail:
              "Provider IDs changed. OpenVPM must reconcile carrier and provider-profile state again.",
            providerProfileReady: false,
            providerProfileSyncedAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(locationMessaging.practiceId, input.practiceId),
              eq(locationMessaging.provider, "telnyx"),
              isNull(locationMessaging.deletedAt),
            ),
          );
        return { ok: true };
      });
    }),

  /**
   * Clear a crash-stale submission lock only after an operator verifies in the
   * Telnyx portal that the fee-bearing object was not created. A fresh lock can
   * never be cleared, and all clinic senders remain disabled.
   */
  clearStaleMessagingSubmissionLock: platformAdminProcedure
    .input(
      z.object({
        practiceId: z.string().guid(),
        providerObject: z.enum(["brand", "campaign"]),
        confirmProviderPortalReviewed: z.literal(true),
        confirmNoProviderObjectExists: z.literal("NO_PROVIDER_OBJECT"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const actor = platformMessagingRegistrationActor(ctx.session!.user);
      return withSystem(db, async (tx) => {
        const [registration] = await tx
          .select()
          .from(messagingRegistrations)
          .where(
            and(
              eq(messagingRegistrations.practiceId, input.practiceId),
              isNull(messagingRegistrations.deletedAt),
            ),
          )
          .limit(1);
        if (!registration?.submissionLockId || !registration.submissionLockAt) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "No locked provider operation exists.",
          });
        }
        if (
          registration.submissionLockAt.getTime() >
          Date.now() - MESSAGING_SUBMISSION_LOCK_STALE_MS
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "The provider operation is still within its 15-minute safety window.",
          });
        }
        if (
          (input.providerObject === "brand" && registration.providerBrandId) ||
          (input.providerObject === "campaign" &&
            registration.providerCampaignId) ||
          (input.providerObject === "campaign" && !registration.providerBrandId)
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Stored provider IDs do not match the operation being recovered.",
          });
        }

        const [updated] = await tx
          .update(messagingRegistrations)
          .set({
            submissionLockId: null,
            submissionLockAt: null,
            status: "action_required",
            statusDetail:
              "OpenVPM confirmed no provider object exists; a reviewed retry is available.",
            lastError: `Operator cleared a stale ${input.providerObject} lock after confirming no provider object exists.`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(messagingRegistrations.id, registration.id),
              eq(
                messagingRegistrations.submissionLockId,
                registration.submissionLockId,
              ),
              isNull(messagingRegistrations.deletedAt),
            ),
          )
          .returning();
        if (!updated) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The provider operation changed during recovery. Refresh and review again.",
          });
        }
        await recordMessagingRegistrationEvent(tx, {
          registration: updated,
          eventType: "stale_lock_cleared",
          operation: "submission_lock_recovery",
          statusBefore: registration.status,
          operationId: registration.submissionLockId,
          reasonCode:
            input.providerObject === "brand"
              ? "stale_brand_lock_cleared"
              : "stale_campaign_lock_cleared",
          actor,
        });
        await tx
          .update(locationMessaging)
          .set({
            enabled: false,
            registrationStatus: "action_required",
            registrationDetail: "Carrier registration needs OpenVPM review.",
            providerProfileReady: false,
            providerProfileSyncedAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(locationMessaging.practiceId, input.practiceId),
              eq(locationMessaging.provider, "telnyx"),
              isNull(locationMessaging.deletedAt),
            ),
          );
        return { ok: true, providerObject: input.providerObject };
      });
    }),

  /** Read-only provider reconciliation. Safe to retry and never enables sending. */
  reconcileMessagingRegistration: platformAdminProcedure
    .input(
      z
        .object({
          practiceId: z.string().guid(),
          remediation: z
            .object({
              providerEventId: z.string().guid(),
              conflictId: z.string().guid().nullable().optional(),
              operationId: z.string().guid(),
            })
            .strict()
            .optional(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      const actor = platformMessagingRegistrationActor(ctx.session!.user);
      if (actor.actorType !== "platform_operator") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Platform admin access only.",
        });
      }
      const operationId = input.remediation?.operationId ?? randomUUID();
      try {
        return await withSystem(db, async (tx) => {
          const [practice] = await tx
            .select({ recoveryHold: practices.recoveryHold })
            .from(practices)
            .where(
              and(
                eq(practices.id, input.practiceId),
                isNull(practices.deletedAt),
              ),
            )
            .limit(1)
            .for(input.remediation ? "update" : "share", { of: practices });
          if (
            !practice ||
            (!input.remediation && practice.recoveryHold !== false)
          ) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: RECOVERY_HOLD_BLOCK_MESSAGE,
            });
          }
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`sms-provider-resolution:${operationId}`}, 0))`,
          );

          let remediationEventLocationId: string | null = null;
          if (input.remediation) {
            const [priorResolution] = await tx
              .select()
              .from(smsProviderEventResolutions)
              .where(eq(smsProviderEventResolutions.operationId, operationId))
              .limit(1);
            if (priorResolution) {
              if (
                priorResolution.eventId !== input.remediation.providerEventId ||
                priorResolution.conflictId !==
                  (input.remediation.conflictId ?? null) ||
                priorResolution.practiceId !== input.practiceId ||
                priorResolution.resolution !== "carrier_state_reconciled" ||
                !priorResolution.messagingRegistrationEventId
              ) {
                throw new TRPCError({
                  code: "CONFLICT",
                  message: "Provider-event resolution operation id collision.",
                });
              }
              return {
                ok: true,
                status: "reconciled" as const,
                assignments: 0,
                messagingRegistrationEventId:
                  priorResolution.messagingRegistrationEventId,
                resolutionId: priorResolution.id,
                duplicate: true,
              };
            }

            const [providerEvent] = await tx
              .select({
                id: smsProviderEvents.id,
                practiceId: smsProviderEvents.practiceId,
                kind: smsProviderEvents.kind,
                state: smsProviderEvents.state,
                lastErrorCode: smsProviderEvents.lastErrorCode,
                locationId: smsProviderEvents.locationId,
                a2pPhoneE164: smsProviderEvents.a2pPhoneE164,
              })
              .from(smsProviderEvents)
              .where(
                eq(smsProviderEvents.id, input.remediation.providerEventId),
              )
              .limit(1);
            if (
              !providerEvent ||
              providerEvent.kind !== "a2p" ||
              providerEvent.practiceId !== input.practiceId ||
              !["quarantined", "projected", "ignored"].includes(
                providerEvent.state,
              )
            ) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message:
                  "Carrier remediation requires an exact terminal A2P event for this clinic.",
              });
            }
            if (
              providerEvent.state !== "quarantined" &&
              !input.remediation.conflictId
            ) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message:
                  "A projected or ignored event requires its exact conflict id.",
              });
            }
            if (
              providerEvent.lastErrorCode === "provider_identity_conflict" &&
              !input.remediation.conflictId
            ) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message:
                  "Identity-conflict quarantine must resolve one exact conflict.",
              });
            }
            if (input.remediation.conflictId) {
              const [conflict] = await tx
                .select({ id: smsProviderEventConflicts.id })
                .from(smsProviderEventConflicts)
                .where(
                  and(
                    eq(
                      smsProviderEventConflicts.id,
                      input.remediation.conflictId,
                    ),
                    eq(
                      smsProviderEventConflicts.originalEventId,
                      providerEvent.id,
                    ),
                  ),
                )
                .limit(1);
              if (!conflict) {
                throw new TRPCError({
                  code: "PRECONDITION_FAILED",
                  message:
                    "Provider-event conflict does not belong to this event.",
                });
              }
            }
            if (providerEvent.a2pPhoneE164 && !providerEvent.locationId) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message:
                  "Phone-level carrier evidence requires an exact sender location.",
              });
            }
            remediationEventLocationId = providerEvent.locationId;
          }

          const [registration] = await tx
            .select()
            .from(messagingRegistrations)
            .where(
              and(
                eq(messagingRegistrations.practiceId, input.practiceId),
                isNull(messagingRegistrations.deletedAt),
              ),
            )
            .limit(1);
          if (!registration) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                "The clinic has not completed carrier registration details.",
            });
          }
          if (!registration.providerBrandId) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: "No provider brand has been submitted.",
            });
          }

          const [priorEvidence] = await tx
            .select({ id: messagingRegistrationEvents.id })
            .from(messagingRegistrationEvents)
            .where(
              and(
                eq(messagingRegistrationEvents.practiceId, input.practiceId),
                eq(messagingRegistrationEvents.operationId, operationId),
                eq(
                  messagingRegistrationEvents.eventType,
                  "provider_state_observed",
                ),
                eq(
                  messagingRegistrationEvents.operation,
                  "registration_reconciliation",
                ),
              ),
            )
            .limit(1);
          if (priorEvidence && input.remediation) {
            const resolution = await resolveSmsProviderEventInTransaction(
              tx,
              {
                eventId: input.remediation.providerEventId,
                conflictId: input.remediation.conflictId ?? null,
                operationId,
                resolution: "carrier_state_reconciled",
                messagingRegistrationEventId: priorEvidence.id,
                actorIdentity: actor.actorIdentity,
                actorName: actor.actorName,
              },
              { lockedPracticeId: input.practiceId },
            );
            return {
              ok: true,
              status: registration.status,
              assignments: 0,
              messagingRegistrationEventId: priorEvidence.id,
              resolutionId: resolution.resolutionId,
              duplicate: resolution.duplicate,
            };
          }

          const brand = await getA2pBrand(registration.providerBrandId);
          const campaign = registration.providerCampaignId
            ? await getA2pCampaign(registration.providerCampaignId)
            : null;
          const senders = await tx
            .select({
              phoneNumber: locationMessaging.senderE164,
              profileId: locationMessaging.messagingProfileId,
            })
            .from(locationMessaging)
            .where(
              and(
                eq(locationMessaging.practiceId, input.practiceId),
                eq(locationMessaging.provider, "telnyx"),
                isNull(locationMessaging.deletedAt),
                sql`nullif(trim(${locationMessaging.senderE164}), '') is not null`,
              ),
            );
          const assignments: Array<TelnyxNumberAssignment | null> = [];
          if (campaign) {
            for (const sender of senders) {
              if (!sender.phoneNumber) continue;
              assignments.push(
                await getA2pNumberAssignment(sender.phoneNumber),
              );
            }
          }
          // A brand can be verified before the first campaign claim pins its sender.
          const staffBrandOnly =
            registration.programKind === "staff_pilot" &&
            registration.providerCampaignId === null &&
            registration.staffPilotSenderE164 === null &&
            registration.staffPilotMessagingProfileId === null;
          const staffSenderMatches =
            registration.programKind !== "staff_pilot" ||
            staffBrandOnly ||
            (Boolean(registration.staffPilotSenderE164) &&
              Boolean(registration.staffPilotMessagingProfileId) &&
              senders.length === 1 &&
              senders[0]?.phoneNumber === registration.staffPilotSenderE164 &&
              senders[0]?.profileId ===
                registration.staffPilotMessagingProfileId);
          const providerIdentityMatches =
            staffSenderMatches &&
            providerRegistrationIdentityMatches({
              practiceId: input.practiceId,
              registration,
              brand,
              campaign,
            });
          const observed = providerIdentityMatches
            ? observedRegistrationStatus({
                brandIdentityStatus: brand.identityStatus,
                brandStatus: brand.status,
                campaignStatus: campaign?.campaignStatus,
                campaignLifecycleStatus: campaign?.status,
                campaignSubmissionStatus: campaign?.submissionStatus,
                assignmentStatuses: assignments.map(
                  (row) => row?.assignmentStatus,
                ),
              })
            : ("action_required" as const);
          // This readback comes directly from the provider. An
          // active sender must close when its current evidence is incomplete.
          const next =
            registration.status === "active"
              ? observed
              : mergeRegistrationStatus(registration.status, observed);
          const failureDetail = [
            providerIdentityMatches
              ? null
              : "Provider registration identity does not match this clinic.",
            brand.failureReasons,
            campaign?.failureReasons,
            ...assignments.map((row) => row?.failureReasons),
          ]
            .filter(Boolean)
            .join("; ")
            .slice(0, 1000);
          // A verified brand alone cannot resolve a previously attempted campaign POST.
          const outstandingCampaignError =
            registration.programKind === "staff_pilot" &&
            !registration.providerCampaignId &&
            !staffBrandOnly
              ? registration.lastError
              : null;
          const [updated] = await tx
            .update(messagingRegistrations)
            .set({
              providerBrandStatus: brand.identityStatus ?? brand.status,
              providerCampaignStatus:
                campaign?.campaignStatus ??
                campaign?.status ??
                campaign?.submissionStatus,
              status: next,
              statusDetail:
                next === "active"
                  ? "Carrier registration and all clinic number assignments are active."
                  : next === "action_required" ||
                      next === "failed" ||
                      next === "suspended"
                    ? "Carrier registration needs OpenVPM operator review."
                    : "Carrier registration is still processing.",
              lastError: failureDetail || outstandingCampaignError || null,
              lastSyncedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(messagingRegistrations.id, registration.id),
                eq(messagingRegistrations.status, registration.status),
                unchangedStaffRegistration(registration),
                isNull(messagingRegistrations.deletedAt),
              ),
            )
            .returning();
          if (!updated) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Registration changed during provider reconciliation. Refresh and retry.",
            });
          }
          await recordMessagingRegistrationEvent(tx, {
            registration: updated,
            eventType: "provider_state_observed",
            operation: "registration_reconciliation",
            statusBefore: registration.status,
            operationId,
            reasonCode: "carrier_registration_reconciled",
            actor,
            locationId: remediationEventLocationId,
          });
          await tx
            .update(locationMessaging)
            .set({
              a2pBrandId: registration.providerBrandId,
              a2pCampaignId: registration.providerCampaignId,
              registrationStatus: next,
              registrationDetail:
                next === "active"
                  ? "Carrier registration active. An admin may now enable sending."
                  : next === "action_required" ||
                      next === "failed" ||
                      next === "suspended"
                    ? "Carrier registration needs OpenVPM review."
                    : "Carrier registration is pending.",
              ...(next === "active" && !input.remediation
                ? {}
                : {
                    enabled: false,
                    providerProfileReady: false,
                    providerProfileSyncedAt: null,
                  }),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(locationMessaging.practiceId, input.practiceId),
                eq(locationMessaging.provider, "telnyx"),
                isNull(locationMessaging.deletedAt),
              ),
            );
          const [registrationEvidence] = await tx
            .select({ id: messagingRegistrationEvents.id })
            .from(messagingRegistrationEvents)
            .where(
              and(
                eq(messagingRegistrationEvents.practiceId, input.practiceId),
                eq(messagingRegistrationEvents.operationId, operationId),
                eq(
                  messagingRegistrationEvents.eventType,
                  "provider_state_observed",
                ),
                eq(
                  messagingRegistrationEvents.operation,
                  "registration_reconciliation",
                ),
              ),
            )
            .limit(1);
          if (!registrationEvidence) {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Carrier reconciliation evidence was not durable.",
            });
          }
          const resolution = input.remediation
            ? await resolveSmsProviderEventInTransaction(
                tx,
                {
                  eventId: input.remediation.providerEventId,
                  conflictId: input.remediation.conflictId ?? null,
                  operationId,
                  resolution: "carrier_state_reconciled",
                  messagingRegistrationEventId: registrationEvidence.id,
                  actorIdentity: actor.actorIdentity,
                  actorName: actor.actorName,
                },
                { lockedPracticeId: input.practiceId },
              )
            : null;
          return input.remediation
            ? {
                ok: true,
                status: next,
                assignments: assignments.length,
                messagingRegistrationEventId: registrationEvidence.id,
                resolutionId: resolution!.resolutionId,
                duplicate: resolution!.duplicate,
              }
            : {
                ok: true,
                status: next,
                assignments: assignments.length,
              };
        });
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw providerFailure(error);
      }
    }),

  /**
   * Trial funnel: signups -> activated -> subscribed, derived from existing
   * rows (see lib/admin/activation-funnel.ts for the definitions).
   */
  activationFunnel: platformAdminProcedure
    .input(
      z
        .object({ days: z.number().int().min(1).max(365).default(30) })
        .optional(),
    )
    .query(({ input }) => computeActivationFunnel(db, input?.days ?? 30)),

  /** Ranked, cross-tenant operator queue for recovering clinic activation. */
  activationRecovery: platformAdminProcedure.query(() =>
    computeActivationRecovery(db, new Date()),
  ),

  /** Recent hosted-demo visitors, what they explored, and follow-up sent. */
  demoLeads: platformAdminProcedure.query(() => {
    noStore();
    return listDemoLeads(db);
  }),

  /** Where visitors leave "Build your clinic". */
  buildFunnel: platformAdminProcedure.query(() => {
    noStore();
    return buildFunnelSummary(db);
  }),

  /** Net Promoter answers from paying clinics. */
  nps: platformAdminProcedure.query(() => {
    noStore();
    return npsSummary(db);
  }),

  /** Preview-before-card experiment funnel by arm. */
  previewExperiment: platformAdminProcedure.query(() => {
    noStore();
    return previewExperimentSummary(db);
  }),

  /** Pause automated follow-up when a person takes over the conversation. */
  setDemoLeadPaused: platformAdminProcedure
    .input(z.object({ leadId: z.string().guid(), paused: z.boolean() }))
    .mutation(async ({ input }) => {
      if (!(await setDemoLeadPaused(db, input.leadId, input.paused))) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Lead not found." });
      }
      return input;
    }),

  /** Audited operating queue for the deliberately bounded clinic pilot. */
  clinicPilotQueue: platformAdminProcedure.query(() => {
    noStore();
    return loadClinicPilotQueue(db);
  }),

  /**
   * Save one bounded pilot decision and its immutable snapshot atomically.
   * This never sends a message, enables SMS, changes billing, or calls an
   * external provider.
   */
  saveClinicPilot: platformAdminProcedure
    .input(clinicPilotSaveInput)
    .mutation(async ({ ctx, input }) => {
      const actorIdentity = ctx.session?.user?.email?.trim();
      if (!actorIdentity) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "A verified platform operator identity is required.",
        });
      }
      try {
        return await saveClinicPilot(db, input, actorIdentity);
      } catch (error) {
        if (error instanceof ClinicPilotConflictError) {
          throw new TRPCError({ code: "CONFLICT", message: error.message });
        }
        if (error instanceof ClinicPilotEligibilityError) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: error.message,
          });
        }
        if (error instanceof ClinicPilotNotFoundError) {
          throw new TRPCError({ code: "NOT_FOUND", message: error.message });
        }
        throw error;
      }
    }),

  /** Privacy-safe first-touch cohorts spanning visit through paid. */
  journeyFunnel: platformAdminProcedure
    .input(
      z
        .object({ days: z.number().int().min(1).max(365).default(30) })
        .optional(),
    )
    .query(({ input }) => computeJourneyFunnel(db, input?.days ?? 30)),
});
