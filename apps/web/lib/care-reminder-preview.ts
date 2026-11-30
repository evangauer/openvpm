import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  careReminders,
  clients,
  communications,
  emailSuppressions,
  locationMessaging,
  locations,
  messagingRegistrations,
  patients,
  practices,
  smsSuppressions,
} from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { billingEnforced, hasHostedFullAccess } from "@/lib/billing/plans";
import { readTextingAvailability } from "@/lib/billing/usage-limits";
import {
  careReminderOutreachCopy,
  evaluateCareReminderOutreach,
  type CareReminderOutreachCandidate,
} from "@/lib/care-reminder-outreach";
import { formatDateInputForTimeZone } from "@/lib/date-input";
import {
  careReminderEmailCopy,
  careReminderSmsBody,
} from "@/lib/messaging/care-reminder-copy";
import { hostedSmsCredentialIssueCount } from "@/lib/messaging/hosted-sms-readiness";
import {
  hostedMessagingLaunchBlockMessage,
  hostedMessagingLaunchDecision,
} from "@/lib/messaging/launch-gate";
import { prepareCampaignSmsBody } from "@/lib/messaging/campaign-sms-body";
import { envValue } from "@/lib/messaging/env";
import { normalizeE164 } from "@/lib/messaging/phone";
import { isQuietHours } from "@/lib/messaging/reminders";
import { hasNonBlankMessagingSender } from "@/lib/messaging/sender-query";
import { telnyxProvider } from "@/lib/messaging/telnyx";
import { twilioProvider } from "@/lib/messaging/twilio";
import { RECOVERY_HOLD_BLOCK_MESSAGE } from "@/lib/recovery-hold";
import { vaccinationRecallPracticeSettings } from "@/lib/vaccination-recalls";

export type ReminderCandidate = CareReminderOutreachCandidate & {
  snoozedUntil: string | null;
  updatedAt: Date;
  smsConsentAt: Date | null;
  smsConsentSource: string | null;
  smsConsentDisclosure: string | null;
};

// Read once for a queue, rather than querying sender/consent policy per row.
export async function careReminderDeliveryContext(
  db: Database,
  practiceId: string,
  phones: Array<string | null>,
) {
  const [practice] = await db
    .select()
    .from(practices)
    .where(and(eq(practices.id, practiceId), isNull(practices.deletedAt)))
    .limit(1);
  if (!practice)
    throw new TRPCError({ code: "NOT_FOUND", message: "Practice not found" });
  const senders = await db
    .select({
      locationId: locationMessaging.locationId,
      provider: locationMessaging.provider,
      providerProfileReady: locationMessaging.providerProfileReady,
      brandId: locationMessaging.a2pBrandId,
      campaignId: locationMessaging.a2pCampaignId,
    })
    .from(locationMessaging)
    .innerJoin(
      locations,
      and(
        eq(locations.id, locationMessaging.locationId),
        eq(locations.practiceId, practiceId),
        isNull(locations.deletedAt),
      ),
    )
    .where(
      and(
        eq(locationMessaging.practiceId, practiceId),
        isNull(locationMessaging.deletedAt),
        eq(locationMessaging.enabled, true),
        eq(locationMessaging.registrationStatus, "active"),
        hasNonBlankMessagingSender(),
      ),
    )
    .limit(2);
  const normalizedPhones = [
    ...new Set(
      phones
        .map(normalizeE164)
        .filter((phone): phone is string => Boolean(phone)),
    ),
  ];
  const suppressions = normalizedPhones.length
    ? await db
        .select({ phone: smsSuppressions.phone })
        .from(smsSuppressions)
        .where(
          and(
            eq(smsSuppressions.practiceId, practiceId),
            inArray(smsSuppressions.phone, normalizedPhones),
            isNull(smsSuppressions.deletedAt),
          ),
        )
    : [];
  const sender = senders.length === 1 ? senders[0]! : null;
  const hosted = billingEnforced();
  const [registration] = sender
    ? await db
        .select({
          displayName: messagingRegistrations.displayName,
          brandId: messagingRegistrations.providerBrandId,
          campaignId: messagingRegistrations.providerCampaignId,
        })
        .from(messagingRegistrations)
        .where(
          and(
            eq(messagingRegistrations.practiceId, practiceId),
            eq(messagingRegistrations.provider, sender.provider),
            eq(messagingRegistrations.status, "active"),
            isNull(messagingRegistrations.deletedAt),
          ),
        )
        .limit(1)
    : [];
  const configuredName = envValue("MESSAGING_REGISTERED_DISPLAY_NAME");
  const displayName =
    registration?.displayName.trim() ||
    (!hosted && configuredName && configuredName.length <= 100
      ? configuredName
      : null);
  const texting = await readTextingAvailability(db, practiceId, {
    enforced: hosted,
  });
  let setupBlock: string | null = null;
  if (
    hosted &&
    !hasHostedFullAccess(
      practice.subscriptionTier,
      practice.billingStatus,
      practice.trialEndsAt,
    )
  )
    setupBlock =
      "OpenVPM Cloud is read-only until your trial or subscription is active. Review Billing in Settings.";
  else if (!texting.allowed)
    setupBlock = `${texting.message ?? "Texting is not available yet."} Review Billing in Settings.`;
  else if (!sender)
    setupBlock =
      "Set up exactly one active clinic texting number in Settings → Texting.";
  else if (
    hosted &&
    (sender.provider !== "telnyx" || !sender.providerProfileReady)
  )
    setupBlock =
      "Clinic texting needs a verified provider configuration. Contact OpenVPM support.";
  else if (
    hosted &&
    (!registration?.brandId?.trim() ||
      !registration.campaignId?.trim() ||
      registration.brandId.trim() !== sender.brandId?.trim() ||
      registration.campaignId.trim() !== sender.campaignId?.trim())
  )
    setupBlock =
      "The clinic’s carrier brand or campaign is incomplete or mismatched. Ask support to verify texting registration.";
  else if (hosted && hostedSmsCredentialIssueCount() > 0)
    setupBlock =
      "The texting provider configuration is incomplete. Contact OpenVPM support.";
  else {
    const launch = hosted
      ? hostedMessagingLaunchDecision({
          practiceId,
          locationId: sender.locationId,
        })
      : { allowed: true as const };
    if (!launch.allowed)
      setupBlock = hostedMessagingLaunchBlockMessage(launch.reason);
    else if (
      !(sender.provider === "telnyx"
        ? telnyxProvider.isConfigured()
        : sender.provider === "twilio"
          ? twilioProvider.isConfigured()
          : false)
    )
      setupBlock =
        "The clinic texting provider is not configured. Ask your administrator to complete texting setup.";
  }
  if (!setupBlock && !displayName)
    setupBlock = hosted
      ? "Complete active carrier registration in Settings → Texting."
      : "Ask your administrator to set MESSAGING_REGISTERED_DISPLAY_NAME to the carrier-registered clinic name.";
  return {
    practice,
    sender,
    displayName,
    hosted,
    setupBlock,
    smsSuppressedPhones: new Set(suppressions.map((row) => row.phone)),
    practiceSettings: vaccinationRecallPracticeSettings(practice.settings),
  };
}
export type ReminderDeliveryContext = Awaited<
  ReturnType<typeof careReminderDeliveryContext>
>;

export function careReminderDeliveryDecision(
  candidate: ReminderCandidate,
  channel: "email" | "sms",
  context: ReminderDeliveryContext,
  now = new Date(),
) {
  const { practice } = context;
  let reason: string | null = null;
  if (practice.recoveryHold) reason = RECOVERY_HOLD_BLOCK_MESSAGE;
  else if (
    candidate.snoozedUntil &&
    candidate.snoozedUntil > formatDateInputForTimeZone(now, practice.timezone)
  )
    reason = `Snoozed until ${candidate.snoozedUntil}. Resume this reminder before contacting the client.`;
  const decision = evaluateCareReminderOutreach({
    practiceId: practice.id,
    candidate,
    channelPreference: channel,
    quietHours: false,
    smsSenderAvailable: true,
    smsSuppressedPhones: context.smsSuppressedPhones,
    practiceSettings: context.practiceSettings,
  });
  reason ??=
    decision.status === "eligible"
      ? null
      : channel === "sms" && decision.blockReason === "no_deliverable_channel"
        ? "Add a valid mobile number and record the client’s SMS consent in their profile before texting."
        : decision.blockMessage;
  if (!reason && channel === "sms") {
    if (
      context.hosted &&
      (!candidate.smsConsentAt ||
        !candidate.smsConsentSource?.trim() ||
        !candidate.smsConsentDisclosure?.trim())
    )
      return {
        eligible: false,
        reason:
          "Record the client’s current SMS consent date, source, and disclosure in their profile before texting.",
      };
    let validTimezone = Boolean(practice.timezone?.trim());
    try {
      if (validTimezone)
        new Intl.DateTimeFormat("en-US", {
          timeZone: practice.timezone!,
        }).format(now);
    } catch {
      validTimezone = false;
    }
    if (!validTimezone)
      reason =
        "Set a valid clinic timezone in Settings before texting so quiet hours can be checked.";
    else if (isQuietHours(now, practice.timezone))
      reason =
        "Texting is paused during quiet hours (9 PM–8 AM clinic time). Try again after 8 AM.";
    else reason = context.setupBlock;
  }
  return { eligible: !reason, reason };
}

export async function loadCareReminderCandidate(
  db: Database,
  practiceId: string,
  reminderId: string,
  lock: false | "delivery" = false,
): Promise<ReminderCandidate> {
  const query = db
    .select({
      reminderId: careReminders.id,
      practiceId: careReminders.practiceId,
      status: careReminders.status,
      title: careReminders.title,
      dueDate: careReminders.dueDate,
      snoozedUntil: careReminders.snoozedUntil,
      updatedAt: careReminders.updatedAt,
      imported: sql<boolean>`${careReminders.externalSource} is not null`,
      patientId: patients.id,
      patientName: patients.name,
      patientStatus: patients.status,
      species: patients.species,
      clientId: clients.id,
      clientName: sql<string>`${clients.firstName} || ' ' || ${clients.lastName}`,
      clientEmail: clients.email,
      clientPhone: clients.phone,
      preferredContactMethod: clients.preferredContactMethod,
      smsConsent: clients.smsConsent,
      smsConsentAt: clients.smsConsentAt,
      smsConsentSource: clients.smsConsentSource,
      smsConsentDisclosure: clients.smsConsentDisclosure,
      emailSuppressionReason: emailSuppressions.reason,
    })
    .from(careReminders)
    .innerJoin(
      patients,
      and(
        eq(patients.id, careReminders.patientId),
        eq(patients.practiceId, practiceId),
        isNull(patients.deletedAt),
      ),
    )
    .innerJoin(
      clients,
      and(
        eq(clients.id, patients.clientId),
        eq(clients.practiceId, practiceId),
        isNull(clients.deletedAt),
      ),
    )
    .leftJoin(
      emailSuppressions,
      and(
        eq(emailSuppressions.practiceId, practiceId),
        sql`${emailSuppressions.email} = lower(trim(${clients.email}))`,
        isNull(emailSuppressions.deletedAt),
      ),
    )
    .where(
      and(
        eq(careReminders.id, reminderId),
        eq(careReminders.practiceId, practiceId),
        isNull(careReminders.deletedAt),
      ),
    )
    .limit(1);
  // Email calls this in its provider transaction; SMS calls it only inside
  // the durable dispatcher, after its recipient lock, never in the outer router.
  const [row] = await (lock
    ? query.for("share", { of: [careReminders, patients, clients] })
    : query);
  if (!row)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Care reminder not found",
    });
  return { ...row, lastContactedAt: null };
}

export function careReminderDeliveryPreview(
  candidate: ReminderCandidate,
  channel: "email" | "sms",
  context: ReminderDeliveryContext,
) {
  const copy = careReminderOutreachCopy({
    clientName: candidate.clientName,
    patientName: candidate.patientName,
    title: candidate.title,
    dueDate: candidate.dueDate,
    timeZone: context.practice.timezone,
  });
  const textInput = {
    clientName: candidate.clientName,
    patientName: candidate.patientName,
    reminderTitle: candidate.title,
    dueDate: copy.dueLabel,
    practicePhone: context.practice.phone,
  };
  const smsBody = context.displayName
    ? prepareCampaignSmsBody({
        registeredDisplayName: context.displayName,
        content: careReminderSmsBody(textInput),
      })
    : null;
  const content =
    channel === "sms"
      ? smsBody?.success
        ? smsBody.body
        : careReminderSmsBody(textInput)
      : careReminderEmailCopy(textInput).content;
  const decision = careReminderDeliveryDecision(candidate, channel, context);
  if (channel === "sms" && smsBody && !smsBody.success) {
    decision.eligible = false;
    decision.reason = smsBody.error;
  }
  const recipient =
    channel === "sms"
      ? normalizeE164(candidate.clientPhone)
      : (candidate.clientEmail?.trim().toLowerCase() ?? null);
  const subject = channel === "email" ? copy.subject : null;
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        reminderId: candidate.reminderId,
        practiceId: candidate.practiceId,
        patientId: candidate.patientId,
        clientId: candidate.clientId,
        updatedAt: candidate.updatedAt.toISOString(),
        status: candidate.status,
        snoozedUntil: candidate.snoozedUntil,
        recipient,
        channel,
        subject,
        content,
        practiceName: context.practice.name,
        practiceAddress: context.practice.address,
        timezone: context.practice.timezone,
      }),
    )
    .digest("hex");
  return {
    ...decision,
    reminderId: candidate.reminderId,
    patientName: candidate.patientName,
    clientName: candidate.clientName,
    recipient,
    channel,
    subject,
    content,
    dueLabel: copy.dueLabel,
    fingerprint,
    practiceName: context.practice.name,
    practiceAddress: context.practice.address,
  };
}

/** Final care-reminder guard in the durable SMS provider transaction. */
export async function validateCareReminderSmsDispatch(
  db: Database,
  attempt: {
    practiceId: string;
    source: string;
    sourceId: string;
    clientId: string | null;
    communicationId: string | null;
    destinationE164: string;
    body: string;
  },
) {
  const fail =
    "The reminder, patient, recipient or consent changed before dispatch. Review a fresh preview before sending.";
  if (!attempt.communicationId)
    return attempt.source === "care_reminder" ? fail : null;
  const [communication] = await db
    .select({ delivery: communications.careReminderDelivery })
    .from(communications)
    .where(
      and(
        eq(communications.id, attempt.communicationId),
        eq(communications.practiceId, attempt.practiceId),
        isNull(communications.deletedAt),
      ),
    )
    .limit(1);
  if (!communication?.delivery)
    return attempt.source === "care_reminder" ? fail : null;
  if (
    attempt.source === "care_reminder" &&
    communication.delivery.reminderId !== attempt.sourceId
  )
    return fail;
  let candidate: ReminderCandidate;
  try {
    candidate = await loadCareReminderCandidate(
      db,
      attempt.practiceId,
      communication.delivery.reminderId,
      "delivery",
    );
  } catch (error) {
    if (error instanceof TRPCError && error.code === "NOT_FOUND") return fail;
    throw error;
  }
  if (candidate.clientId !== attempt.clientId) return fail;
  const context = await careReminderDeliveryContext(db, attempt.practiceId, [
    candidate.clientPhone,
  ]);
  const current = careReminderDeliveryPreview(candidate, "sms", context);
  if (
    !current.eligible ||
    current.fingerprint !== communication.delivery.previewFingerprint ||
    current.recipient !== attempt.destinationE164 ||
    current.content !== attempt.body
  )
    return fail;
  return null;
}
