import { billingEnforced } from "./plans";
import {
  hasPreviewAccess,
  isPreviewPractice,
  type PreviewPracticeState,
} from "./preview";
import { envFlagEnabled } from "@/lib/env-bool";

export const PREVIEW_LIMITS = {
  ai: 20,
  forms: 10,
  email: 25,
  uploadBytes: 50 * 1024 * 1024,
} as const;
export type PreviewResource = keyof typeof PREVIEW_LIMITS;
export type PreviewBalance = Record<PreviewResource, number>;

export const PREVIEW_LABELS: Record<PreviewResource, string> = {
  ai: "AI actions",
  forms: "owner form links",
  email: "client emails",
  uploadBytes: "upload space",
};

export function previewAllotmentsEnabled() {
  return (
    billingEnforced() && envFlagEnabled("HOSTED_PREVIEW_ALLOTMENTS_ENABLED")
  );
}

export function allottedPreviewState(
  practice: PreviewPracticeState,
  now = new Date(),
) {
  if (!previewAllotmentsEnabled() || !isPreviewPractice(practice)) return null;
  return hasPreviewAccess(practice, now) ? "active" : "ended";
}

export const TRIAL_ACTION =
  "Subscribe to continue. Monthly plans cost $0.99 for the first month, then $99/month per location. Everything you set up stays.";
export const PREVIEW_ENDED = `Your preview has ended. ${TRIAL_ACTION}`;
export const PREVIEW_VERIFY_ADMIN =
  "Verify the registering administrator’s email before sending client email in preview.";
export const PREVIEW_TRIAL_ONLY = `This tool requires a subscription. ${TRIAL_ACTION}`;
export function previewLimitMessage(resource: PreviewResource) {
  return resource === "uploadBytes"
    ? `This file exceeds your remaining preview upload space. ${TRIAL_ACTION}`
    : `You’ve used all your preview ${PREVIEW_LABELS[resource]}. ${TRIAL_ACTION}`;
}

export function previewBalance(rows: { resource: string; used: number }[]): PreviewBalance {
  const remaining: PreviewBalance = { ...PREVIEW_LIMITS };
  for (const row of rows) {
    const resource = row.resource as PreviewResource;
    remaining[resource] = Math.max(0, PREVIEW_LIMITS[resource] - row.used);
  }
  return remaining;
}
