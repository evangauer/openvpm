import {
  and,
  eq,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  locationMessaging,
  locations,
  messagingRegistrations,
  practices,
} from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { envValue } from "./env";
import { normalizeE164 } from "./phone";
import {
  hasStaffPilotRecipients,
  isDesignatedStaffPilot,
  isStaffPilotRecipient,
} from "./staff-pilot";

type StaffPilotSender = {
  locationId: string;
  senderE164: string;
  messagingProfileId: string;
};

/**
 * Use a system transaction so a conflicting claim in another tenant is visible.
 * The registration's number is written only after live ownership verification.
 */
async function readStaffPilotNumber(
  tx: Database,
  practiceId: string,
  binding: "verified" | "submission_candidate",
): Promise<(StaffPilotSender & { active: boolean }) | null> {
  if (
    !isDesignatedStaffPilot(practiceId) ||
    (envValue("OPENVPM_SMS_STAFF_PILOT_RECIPIENTS") &&
      !hasStaffPilotRecipients(practiceId))
  )
    return null;
  const otherSender = alias(locationMessaging, "other_sender");
  const rows = await tx
    .select({
      locationId: locationMessaging.locationId,
      senderE164: locationMessaging.senderE164,
      provider: locationMessaging.provider,
      source: locationMessaging.numberSource,
      practicePhone: practices.phone,
      registrationPhone: messagingRegistrations.businessPhone,
      messagingProfileId: locationMessaging.messagingProfileId,
      assignedNumber: messagingRegistrations.staffPilotSenderE164,
      assignedProfileId: messagingRegistrations.staffPilotMessagingProfileId,
      registrationStatus: messagingRegistrations.status,
      numberStatus: locationMessaging.registrationStatus,
      registeredBrand: messagingRegistrations.providerBrandId,
      registeredCampaign: messagingRegistrations.providerCampaignId,
      numberBrand: locationMessaging.a2pBrandId,
      numberCampaign: locationMessaging.a2pCampaignId,
      enabled: locationMessaging.enabled,
      profileReady: locationMessaging.providerProfileReady,
      profileSyncedAt: locationMessaging.providerProfileSyncedAt,
      exclusive: notExists(
        tx
          .select({ id: otherSender.id })
          .from(otherSender)
          .where(
            and(
              or(
                sql`trim(${otherSender.senderE164}) = ${locationMessaging.senderE164}`,
                and(
                  eq(otherSender.provider, "telnyx"),
                  sql`trim(${otherSender.messagingProfileId}) = ${locationMessaging.messagingProfileId}`,
                ),
              ),
              ne(otherSender.id, locationMessaging.id),
              isNull(otherSender.deletedAt),
            ),
          ),
      ),
    })
    .from(locationMessaging)
    .innerJoin(
      locations,
      and(
        eq(locations.id, locationMessaging.locationId),
        eq(locations.practiceId, locationMessaging.practiceId),
        isNull(locations.deletedAt),
      ),
    )
    .innerJoin(
      practices,
      and(
        eq(practices.id, locationMessaging.practiceId),
        eq(practices.country, "US"),
        eq(practices.recoveryHold, false),
        isNull(practices.deletedAt),
      ),
    )
    .innerJoin(
      messagingRegistrations,
      and(
        eq(messagingRegistrations.practiceId, locationMessaging.practiceId),
        eq(messagingRegistrations.programKind, "staff_pilot"),
        eq(messagingRegistrations.provider, "telnyx"),
        eq(messagingRegistrations.campaignUsecase, "ACCOUNT_NOTIFICATION"),
        isNull(messagingRegistrations.deletedAt),
      ),
    )
    .where(
      and(
        eq(locationMessaging.practiceId, practiceId),
        isNotNull(locationMessaging.senderE164),
        isNull(locationMessaging.deletedAt),
      ),
    )
    .limit(2);

  const row = rows.length === 1 ? rows[0] : undefined;
  if (
    !row?.exclusive ||
    row.provider !== "telnyx" ||
    row.source !== "purchased" ||
    !row.messagingProfileId?.trim() ||
    row.messagingProfileId.trim() !== row.messagingProfileId ||
    !row.senderE164 ||
    !/^\+1\d{10}$/.test(row.senderE164) ||
    row.senderE164 === normalizeE164(row.practicePhone) ||
    row.senderE164 === normalizeE164(row.registrationPhone) ||
    isStaffPilotRecipient(practiceId, row.senderE164) ||
    row.registrationStatus === "failed" ||
    row.registrationStatus === "suspended" ||
    row.numberStatus === "failed" ||
    row.numberStatus === "suspended"
  )
    return null;

  const verified =
    row.senderE164 === row.assignedNumber &&
    row.messagingProfileId === row.assignedProfileId;
  const unbound = row.assignedNumber === null && row.assignedProfileId === null;
  if (!verified && !(binding === "submission_candidate" && unbound))
    return null;

  return {
    senderE164: row.senderE164,
    messagingProfileId: row.messagingProfileId,
    locationId: row.locationId,
    active:
      verified &&
      row.registrationStatus === "active" &&
      row.numberStatus === "active" &&
      row.enabled &&
      row.profileReady &&
      row.profileSyncedAt !== null &&
      Boolean(row.registeredBrand?.trim()) &&
      row.registeredBrand === row.numberBrand &&
      Boolean(row.registeredCampaign?.trim()) &&
      row.registeredCampaign === row.numberCampaign,
  };
}

export function getStaffPilotNumberInTransaction(
  tx: Database,
  practiceId: string,
) {
  return readStaffPilotNumber(tx, practiceId, "verified");
}

/** Only the operator submission flow may use an unverified candidate to ask Telnyx for proof of ownership. */
export async function getStaffPilotSubmissionCandidateInTransaction(
  tx: Database,
  practiceId: string,
) {
  const sender = await readStaffPilotNumber(
    tx,
    practiceId,
    "submission_candidate",
  );
  return (
    sender && {
      senderE164: sender.senderE164,
      messagingProfileId: sender.messagingProfileId,
    }
  );
}

export async function getStaffPilotSenderInTransaction(
  tx: Database,
  practiceId: string,
): Promise<StaffPilotSender | null> {
  const number = await getStaffPilotNumberInTransaction(tx, practiceId);
  if (!number?.active) return null;
  const { locationId, senderE164, messagingProfileId } = number;
  return { locationId, senderE164, messagingProfileId };
}
