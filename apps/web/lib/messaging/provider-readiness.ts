import { isOwnedUsLocalNumber } from "./us-local-number";
import type { MessagingProgramKind } from "@openpims/db";
import { isDesignatedStaffPilot, isStaffPilotRecipient } from "./staff-pilot";
import { campaignReferenceId } from "./registration-program";
import {
  findOwnedPhoneNumbers,
  getA2pBrand,
  getA2pCampaign,
  getA2pNumberAssignment,
  getMessagingProfile,
  getMessagingProfileAutoresponses,
  messagingProfileAutoresponseSafetyIssues,
  messagingProfileAutoresponsesForProgram,
  messagingProfileSafetyIssues,
  openVpmMessagingProfileName,
} from "@/lib/messaging/telnyx-provisioning";
import { telnyxCampaignIsActive } from "@/lib/messaging/a2p-lifecycle";

export interface TelnyxProviderReadinessInput {
  practiceId: string;
  locationId: string;
  messagingProfileId: string;
  senderE164: string;
  providerBrandId: string;
  providerCampaignId: string;
  programKind: MessagingProgramKind;
  staffPilotSenderE164: string | null;
  staffPilotMessagingProfileId: string | null;
  registrationStatus: string;
  senderRegistrationStatus: string;
  webhookUrl: string;
  registrationDisplayName: string;
  registrationEntityType: string;
  registrationBusinessPhone: string;
  requireAutoresponses?: boolean;
}

/**
 * Read the exact Telnyx profile, number, carrier registration, and assignment.
 * This helper is deliberately read-only so activation controls and operational
 * monitoring use one definition of provider readiness without changing state.
 */
export async function inspectTelnyxProviderReadiness(
  input: TelnyxProviderReadinessInput,
) {
  const [profile, autoresponses, ownedNumbers, brand, campaign, assignment] =
    await Promise.all([
      getMessagingProfile(input.messagingProfileId),
      getMessagingProfileAutoresponses(input.messagingProfileId),
      findOwnedPhoneNumbers(input.senderE164),
      getA2pBrand(input.providerBrandId),
      getA2pCampaign(input.providerCampaignId),
      getA2pNumberAssignment(input.senderE164),
    ]);

  const blockers = messagingProfileSafetyIssues(profile, {
    id: input.messagingProfileId,
    name: openVpmMessagingProfileName(input.locationId),
    webhookUrl: input.webhookUrl,
  });
  if (
    isDesignatedStaffPilot(input.practiceId) !==
    (input.programKind === "staff_pilot")
  ) {
    blockers.push("registration does not match deployment program designation");
  }
  if (
    input.programKind === "staff_pilot" &&
    (isStaffPilotRecipient(input.practiceId, input.registrationBusinessPhone) ||
      input.senderE164 !== input.staffPilotSenderE164 ||
      input.messagingProfileId !== input.staffPilotMessagingProfileId ||
      brand.vertical !== "TECHNOLOGY" ||
      campaign.usecase !== "ACCOUNT_NOTIFICATION")
  ) {
    blockers.push(
      "staff program sender, brand vertical or campaign use case mismatch",
    );
  }
  if (input.requireAutoresponses !== false) {
    blockers.push(
      ...messagingProfileAutoresponseSafetyIssues(
        autoresponses,
        messagingProfileAutoresponsesForProgram({
          programKind: input.programKind,
          displayName: input.registrationDisplayName,
          businessPhone: input.registrationBusinessPhone,
        }),
      ),
    );
  }
  const ownedNumber = ownedNumbers.length === 1 ? ownedNumbers[0] : undefined;
  if (
    !ownedNumber ||
    (input.programKind === "staff_pilot" && !isOwnedUsLocalNumber(ownedNumber)) ||
    ownedNumber.messagingProfileId !== input.messagingProfileId ||
    ownedNumber.status?.toLowerCase() !== "active"
  ) {
    blockers.push("phone number is not active on the exact messaging profile");
  }
  if (brand.brandId !== input.providerBrandId) {
    blockers.push("carrier brand identity mismatch");
  }
  if (
    (brand.displayName !== undefined &&
      brand.displayName !== input.registrationDisplayName) ||
    (brand.entityType !== undefined &&
      brand.entityType !== input.registrationEntityType) ||
    (brand.country !== undefined && brand.country !== "US")
  ) {
    blockers.push("carrier brand registration details mismatch");
  }
  if (
    !new Set(["VERIFIED", "VETTED_VERIFIED"]).has(
      (brand.identityStatus ?? "").toUpperCase(),
    ) ||
    (brand.status !== undefined &&
      brand.status !== null &&
      brand.status.toUpperCase() !== "OK")
  ) {
    blockers.push("carrier brand is not verified");
  }
  if (campaign.campaignId !== input.providerCampaignId) {
    blockers.push("carrier campaign identity mismatch");
  }
  if (
    (campaign.brandId !== undefined &&
      campaign.brandId !== input.providerBrandId) ||
    (campaign.referenceId !== undefined &&
      campaign.referenceId !==
        campaignReferenceId(input.practiceId, input.programKind))
  ) {
    blockers.push("carrier campaign registration identity mismatch");
  }
  if (!telnyxCampaignIsActive(campaign)) {
    blockers.push("carrier campaign is not active");
  }
  if (
    !assignment ||
    assignment.phoneNumber !== input.senderE164 ||
    assignment.campaignId !== input.providerCampaignId ||
    assignment.assignmentStatus?.toUpperCase() !== "ASSIGNED"
  ) {
    blockers.push("phone number is not assigned to the active campaign");
  }
  if (
    input.registrationStatus !== "active" ||
    input.senderRegistrationStatus !== "active"
  ) {
    blockers.push("OpenVPM carrier reconciliation is not active");
  }

  return { profile, blockers };
}
