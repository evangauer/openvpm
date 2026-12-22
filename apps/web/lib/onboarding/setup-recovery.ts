import { hasPreviewAccess } from "@/lib/billing/preview";

const HOUR_MS = 60 * 60 * 1000;

export const SETUP_RECOVERY_VERSION = "v1";
export const SETUP_RECOVERY_FIRST_STALL_HOURS = 24;
export const SETUP_RECOVERY_SECOND_STALL_HOURS = 72;
export const SETUP_RECOVERY_COOLDOWN_HOURS = 72;
export const SETUP_RECOVERY_MINIMUM_TRIAL_HOURS = 48;
/** Paid clinics start without a trial, so their reminders stop after a month. */
export const SETUP_RECOVERY_PAID_DAYS = 30;
export const SETUP_RECOVERY_MAX_EMAILS = 2;

export type SetupRecoveryStage = "start" | "basics" | "data" | "first_day";
export type SetupRecoveryAttempt = 1 | 2;

type OnboardingSettings = {
  onboardingCompletedAt?: string | null;
  onboardingState?: {
    onboardingIntent?: string | null;
    onboardingIntentSelectedAt?: string | null;
    journeyStepId?: string | null;
    journeyLastProgressAt?: string | null;
    setupHelpRequestedAt?: string | null;
  };
};

export interface SetupRecoveryState {
  selfHost: boolean;
  helpRequested: boolean;
  stage: SetupRecoveryStage;
  lastProgressAt: Date;
}

export interface SetupRecoveryCopy {
  stepTitle: string;
  nextAction: string;
}

function validDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function stageFromStep(step: string | null | undefined): SetupRecoveryStage {
  switch (step) {
    case "basics":
      return "basics";
    case "data":
      return "data";
    case "allSet":
      return "first_day";
    // Retired setup chores now resume at data in the live journey.
    case "branding":
    case "team":
    case "agent":
    case "phone":
    case "billing":
      return "data";
    default:
      return "start";
  }
}

export function setupRecoveryState(
  settingsValue: unknown,
  createdAtValue: Date | string,
): SetupRecoveryState {
  const settings = (settingsValue ?? {}) as OnboardingSettings;
  const state = settings.onboardingState;
  const createdAt =
    createdAtValue instanceof Date ? createdAtValue : new Date(createdAtValue);
  const safeCreatedAt = Number.isNaN(createdAt.getTime())
    ? new Date(0)
    : createdAt;

  const completedAt = validDate(settings.onboardingCompletedAt);
  const journeyProgressAt =
    validDate(state?.journeyLastProgressAt) ??
    validDate(state?.onboardingIntentSelectedAt) ??
    safeCreatedAt;

  return {
    selfHost: state?.onboardingIntent === "self_host",
    helpRequested: validDate(state?.setupHelpRequestedAt) != null,
    stage: completedAt ? "first_day" : stageFromStep(state?.journeyStepId),
    lastProgressAt:
      completedAt && completedAt > journeyProgressAt ? completedAt : journeyProgressAt,
  };
}

export function setupRecoveryCopy(
  stage: SetupRecoveryStage,
): SetupRecoveryCopy {
  switch (stage) {
    case "basics":
      return {
        stepTitle: "your clinic basics",
        nextAction:
          "Confirm your clinic country, time zone, and contact details. This keeps scheduling, billing, and rollout guidance accurate.",
      };
    case "data":
      return {
        stepTitle: "bringing in your clinic records",
        nextAction:
          "Start with one small client or patient file, keep the sample workspace while you explore, or request a private migration review.",
      };
    case "first_day":
      return {
        stepTitle: "your first booked visit",
        nextAction:
          "Add one real client and their patient, then book their first visit on your schedule.",
      };
    case "start":
      return {
        stepTitle: "choosing how to start",
        nextAction:
          "Tell us your clinic country and whether OpenVPM will replace, run alongside, or simply be evaluated against your current PIMS.",
      };
  }
}

export function setupRecoveryAttempt(input: {
  now: Date;
  billingStatus: string;
  createdAt: Date | string;
  trialEndsAt: Date | string | null;
  previewEndsAt: Date | string | null;
  stripeSubscriptionId: string | null;
  recipientVerified: boolean;
  activated: boolean;
  state: SetupRecoveryState;
  existingEmailCount: number;
  lastEmailAt: Date | string | null;
}): SetupRecoveryAttempt | null {
  if (input.activated || input.state.selfHost || input.state.helpRequested) {
    return null;
  }

  const trialEligible =
    input.billingStatus === "trialing" &&
    input.trialEndsAt !== null &&
    new Date(input.trialEndsAt).getTime() >
      input.now.getTime() + SETUP_RECOVERY_MINIMUM_TRIAL_HOURS * HOUR_MS;
  const newlyPaid =
    input.billingStatus === "active" &&
    new Date(input.createdAt).getTime() >
      input.now.getTime() - SETUP_RECOVERY_PAID_DAYS * 24 * HOUR_MS;
  if (!trialEligible && !newlyPaid && !hasPreviewAccess(input, input.now)) {
    return null;
  }

  const count = Math.max(0, Math.floor(input.existingEmailCount));
  if (count >= SETUP_RECOVERY_MAX_EMAILS || (count > 0 && !input.recipientVerified)) {
    return null;
  }

  const stalledFor = input.now.getTime() - input.state.lastProgressAt.getTime();
  if (count === 0) {
    return stalledFor >= SETUP_RECOVERY_FIRST_STALL_HOURS * HOUR_MS ? 1 : null;
  }

  const lastEmailAt = input.lastEmailAt ? new Date(input.lastEmailAt) : null;
  if (!lastEmailAt || Number.isNaN(lastEmailAt.getTime())) return null;
  const sinceLastEmail = input.now.getTime() - lastEmailAt.getTime();
  return stalledFor >= SETUP_RECOVERY_SECOND_STALL_HOURS * HOUR_MS &&
    sinceLastEmail >= SETUP_RECOVERY_COOLDOWN_HOURS * HOUR_MS
    ? 2
    : null;
}

export function setupRecoveryDedupeKey(
  practiceId: string,
  attempt: SetupRecoveryAttempt,
): string {
  return `lc:setup-recovery:${SETUP_RECOVERY_VERSION}:${practiceId}:${attempt}`;
}
