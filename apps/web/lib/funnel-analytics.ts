/**
 * Funnel analytics helpers for demo → signup attribution.
 *
 * Event names are stable contracts for Vercel Web Analytics custom events and
 * the Monday conversion digest. Keep values short, snake_case, and free of PHI.
 */

import { ACQUISITION_VALUE_MAX_LENGTH } from "@/lib/acquisition";

export const FUNNEL_EVENTS = {
  demoLand: "demo_land",
  demoGateViewed: "demo_gate_viewed",
  demoGateSubmitted: "demo_gate_submitted",
  demoRoleSelected: "demo_role_selected",
  demoWelcomeViewed: "demo_welcome_viewed",
  demoWorkflowSelected: "demo_workflow_selected",
  demoWorkflowStarted: "demo_workflow_started",
  demoWelcomeSkipped: "demo_welcome_skipped",
  demoToolOpened: "demo_tool_opened",
  demoCtaStartClinic: "demo_cta_start_clinic",
  signupLand: "signup_land",
  signupProfileViewed: "signup_profile_viewed",
  signupProfileCompleted: "signup_profile_completed",
  signupAccountViewed: "signup_account_viewed",
  signupSubmitted: "signup_submitted",
  signupSucceeded: "signup_succeeded",
  onboardingModelSelected: "onboarding_model_selected",
  onboardingGoalSelected: "onboarding_goal_selected",
  onboardingPlanBuilt: "onboarding_plan_built",
  onboardingStepViewed: "onboarding_step_viewed",
  onboardingStepCompleted: "onboarding_step_completed",
  onboardingCompleted: "onboarding_completed",
  firstActionSelected: "first_action_selected",
  buildSceneViewed: "build_scene_viewed",
  buildSceneCompleted: "build_scene_completed",
  buildChapterViewed: "build_chapter_viewed",
  buildGateSubmitted: "build_gate_submitted",
  // After signup: the steps between account creation and a booked visit.
  checkoutReturned: "checkout_returned",
  workspaceOpened: "workspace_opened",
  firstVisitStepCompleted: "first_visit_step_completed",
  importCommitted: "import_committed",
  migrationReviewRequested: "migration_review_requested",
} as const;

/** Signup arms of the preview-before-card experiment, as reported in events. */
export type SignupArm = "preview" | "control" | "unassigned";

/** Guided first clinic day: one owner, one pet, one booked visit. */
export type FirstVisitStep = "client" | "patient" | "appointment";

export type FunnelEventName =
  (typeof FUNNEL_EVENTS)[keyof typeof FUNNEL_EVENTS];

/** Stable tool ids used in picker / demo path mapping / UTMs. */
export type FunnelToolId =
  | "ask_ai"
  | "day_board"
  | "whiteboard"
  | "client_portal"
  | "patients"
  | "clients"
  | "lab_results"
  | "records"
  | "billing"
  | "inbox"
  | "inventory"
  | "reports"
  | "settings"
  | "dashboard"
  | "other";

const PATH_TOOL_MAP: Array<{ prefix: string; tool: FunnelToolId }> = [
  { prefix: "/agent", tool: "ask_ai" },
  { prefix: "/schedule", tool: "day_board" },
  { prefix: "/whiteboard", tool: "whiteboard" },
  { prefix: "/portal", tool: "client_portal" },
  { prefix: "/patients", tool: "patients" },
  { prefix: "/clients", tool: "clients" },
  { prefix: "/lab-results", tool: "lab_results" },
  { prefix: "/records", tool: "records" },
  { prefix: "/billing", tool: "billing" },
  { prefix: "/inbox", tool: "inbox" },
  { prefix: "/inventory", tool: "inventory" },
  { prefix: "/reports", tool: "reports" },
  { prefix: "/settings", tool: "settings" },
  { prefix: "/", tool: "dashboard" },
];

const FUNNEL_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REGISTRATION_UTM_PARAMS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
] as const;

type SearchParamsReader = {
  get(name: string): string | null;
};

export function funnelToolFromPath(pathname: string): FunnelToolId {
  const path = pathname.split("?")[0] || "/";
  for (const { prefix, tool } of PATH_TOOL_MAP) {
    if (prefix === "/") {
      if (path === "/" || path === "") return tool;
      continue;
    }
    if (path === prefix || path.startsWith(`${prefix}/`)) return tool;
  }
  return "other";
}

function cleanParam(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > ACQUISITION_VALUE_MAX_LENGTH)
    return undefined;
  return /^[a-zA-Z0-9._:/-]+$/.test(trimmed) ? trimmed : undefined;
}

function cleanFunnelId(value: string | null | undefined): string | undefined {
  const visitorId = cleanParam(value);
  return visitorId && FUNNEL_ID_RE.test(visitorId)
    ? visitorId.toLowerCase()
    : undefined;
}

export type CloudSignupUrlOptions = {
  /** Absolute app origin (e.g. https://app.openvpm.com). Empty → relative /register. */
  appOrigin?: string | null;
  tool?: FunnelToolId | string | null;
  source?: string;
  utmSource?: string;
  medium?: string;
  campaign?: string;
  visitorId?: string | null;
};

/**
 * Build the Cloud register URL with acquisition params the signup API accepts.
 * Demo CTAs should always go through this so UTMs land on practice.settings.acquisition.
 */
export function buildCloudSignupUrl(opts: CloudSignupUrlOptions = {}): string {
  const params = new URLSearchParams();
  params.set("intent", "cloud");
  const source = cleanParam(opts.source) ?? "demo";
  const medium = cleanParam(opts.medium) ?? "product";
  const campaign =
    cleanParam(opts.campaign) ??
    cleanParam(opts.tool ? `demo_${opts.tool}` : "demo_cta") ??
    "demo_cta";
  params.set("source", source);
  params.set("utm_source", cleanParam(opts.utmSource) ?? source);
  params.set("utm_medium", medium);
  params.set("utm_campaign", campaign);
  const visitorId = cleanFunnelId(opts.visitorId);
  if (visitorId) {
    params.set("funnel_id", visitorId);
  }

  const path = `/register?${params.toString()}`;
  const origin = opts.appOrigin?.trim().replace(/\/$/, "");
  if (!origin) return path;
  try {
    return new URL(path, origin).toString();
  } catch {
    return path;
  }
}

/** The readiness guide ("What's ready today") is a page on the public website. */
export const CLINIC_FIT_WEBSITE_URL = "https://openvpm.com/clinic-fit";

/**
 * Forward an old link to this app's /clinic-fit to the guide on the website.
 * Only validated attribution fields travel with it, so contact data, redirect
 * targets, and arbitrary query parameters never reach the destination.
 */
export function buildClinicFitWebsiteUrl(
  searchParams: SearchParamsReader,
): string {
  const url = new URL(CLINIC_FIT_WEBSITE_URL);

  const source = cleanParam(searchParams.get("source"));
  if (source) url.searchParams.set("source", source);

  for (const name of REGISTRATION_UTM_PARAMS) {
    const value = cleanParam(searchParams.get(name));
    if (value) url.searchParams.set(name, value);
  }

  const funnelId = cleanFunnelId(searchParams.get("funnel_id"));
  if (funnelId) url.searchParams.set("funnel_id", funnelId);

  return url.toString();
}

export const DEMO_UTM_PARAMS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
] as const;
export type DemoUtmParam = (typeof DEMO_UTM_PARAMS)[number];

export type DemoAttribution = {
  /** `source`, else `utm_source`: what signup stores as the acquisition source. */
  source?: string;
} & Partial<Record<DemoUtmParam, string>>;

/**
 * Read where a demo visitor came from. Only `source` and the `utm_*` fields
 * are read, and only short values made of URL-safe characters survive, so
 * contact details and arbitrary parameters never reach analytics.
 */
export function demoAttributionFromSearchParams(
  searchParams: SearchParamsReader,
): DemoAttribution {
  const attribution: DemoAttribution = {};
  for (const name of DEMO_UTM_PARAMS) {
    const value = cleanParam(searchParams.get(name));
    if (value) attribution[name] = value;
  }
  const source =
    cleanParam(searchParams.get("source")) ?? attribution.utm_source;
  if (source) attribution.source = source;
  return attribution;
}

/** The demo's own "Start my clinic" link, keeping the visitor's attribution. */
export function buildDemoLoginSignupUrl(
  attribution: DemoAttribution,
  options: { appOrigin?: string | null; visitorId?: string | null } = {},
): string {
  return buildCloudSignupUrl({
    appOrigin: options.appOrigin,
    source: attribution.source ?? "demo",
    utmSource: attribution.utm_source,
    medium: attribution.utm_medium ?? "product",
    campaign: attribution.utm_campaign ?? "demo_login",
    visitorId: options.visitorId,
  });
}

export function cloudSignupAppOrigin(): string | undefined {
  const raw = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (!raw) return undefined;
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

export function isDemoMode(): boolean {
  return process.env.NEXT_PUBLIC_DEMO_MODE?.trim() === "true";
}
