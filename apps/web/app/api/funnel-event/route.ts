import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@openpims/db/client";
import { withSystem } from "@/lib/tenant-db";
import { insertFunnelEvent } from "@/lib/funnel-events-server";
import { isKnownBot } from "@/lib/known-bots";
import {
  BUILD_SCENES,
  BUILD_STORY_CHAPTERS,
  BUILD_SYSTEMS,
} from "@/lib/build/catalog";
import { rateLimit, rateLimitResponseHeaders } from "@/lib/rate-limit";
import { clientIpFromRequest } from "@/lib/request-ip";
import {
  jsonRequestContentLengthTooLarge,
  readJsonRequestBody,
} from "@/lib/request-json";

const EVENT_LIMIT = 120;
const EVENT_WINDOW_MS = 5 * 60 * 1000;
const ALLOWED_ORIGINS = new Set([
  "https://openvpm.com",
  "https://www.openvpm.com",
  "https://demo.openvpm.com",
  "https://app.openvpm.com",
  "http://localhost:3000",
]);
const ALLOWED_PROP_KEYS = new Set([
  "campaign",
  "intent",
  "placement",
  "role",
  "tool",
  "model",
  "goal",
  "step",
  "scene",
  "chapter",
  "system",
  "ms",
  "services",
  "result",
  "arm",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
]);
const UTM_PROP_KEYS: ReadonlySet<string> = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
]);
/** Same shape the signup acquisition fields accept. */
const ATTRIBUTION_VALUE_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const ALLOWED_CLINIC_MODELS = new Set([
  "companion",
  "mobile",
  "equine",
  "specialty",
  "shelter",
  "exploring",
]);
const ALLOWED_FIRST_GOALS = new Set([
  "run_visit",
  "import_records",
  "start_fresh",
  "explore_sample",
  "self_host",
]);
const ALLOWED_ONBOARDING_STEPS = new Set([
  "profile",
  "account",
  "workspace",
  "intent",
  "basics",
  "data",
  "allSet",
  "first_action",
  // Guided first clinic day after setup.
  "client",
  "patient",
  "appointment",
]);
/** How a visitor came back from Stripe Checkout. */
const ALLOWED_CHECKOUT_RESULTS = new Set(["success", "cancelled"]);
/** Arms of the preview-before-card signup experiment. */
const ALLOWED_SIGNUP_ARMS = new Set(["preview", "control", "unassigned"]);
const ALLOWED_BUILD_SCENES: ReadonlySet<string> = new Set(BUILD_SCENES);
const ALLOWED_BUILD_CHAPTERS: ReadonlySet<string> = new Set(
  BUILD_STORY_CHAPTERS,
);
const ALLOWED_BUILD_SYSTEMS: ReadonlySet<string> = new Set(BUILD_SYSTEMS);
/** Time on a scene, capped so one idle tab can't skew the averages. */
const BUILD_SCENE_MS_MAX = 60 * 60 * 1000;
const UUID_PATH_SEGMENT_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;

const eventSchema = z
  .object({
    eventId: z.string().guid(),
    anonymousId: z.string().guid(),
    name: z.enum([
      "visit",
      "demo_land",
      "demo_gate_viewed",
      "demo_gate_submitted",
      "demo_role_selected",
      "demo_tool_opened",
      "demo_welcome_viewed",
      "demo_workflow_selected",
      "demo_workflow_started",
      "demo_welcome_skipped",
      "demo_cta_start_clinic",
      "signup_land",
      "signup_profile_viewed",
      "signup_profile_completed",
      "signup_account_viewed",
      "signup_submitted",
      "signup_succeeded",
      "onboarding_model_selected",
      "onboarding_goal_selected",
      "onboarding_plan_built",
      "onboarding_step_viewed",
      "onboarding_step_completed",
      "onboarding_completed",
      "first_action_selected",
      "build_scene_viewed",
      "build_scene_completed",
      "build_chapter_viewed",
      "build_gate_submitted",
      "checkout_returned",
      "workspace_opened",
      "first_visit_step_completed",
      "import_committed",
      "migration_review_requested",
    ]),
    source: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[a-zA-Z0-9._:/-]+$/)
      .optional(),
    path: z.string().trim().min(1).max(500).startsWith("/").optional(),
    props: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional(),
  })
  .strict();

function allowedOrigin(request: Request): string | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  return ALLOWED_ORIGINS.has(origin) ? origin : null;
}

function corsHeaders(origin: string | null): HeadersInit {
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(
  request: Request,
  body: Record<string, unknown>,
  init?: ResponseInit,
) {
  return NextResponse.json(body, {
    ...init,
    headers: {
      ...corsHeaders(allowedOrigin(request)),
      ...init?.headers,
    },
  });
}

function cleanProps(
  props: Record<string, string | number | boolean> | undefined,
): Record<string, string | number | boolean> {
  if (!props) return {};
  const entries = Object.entries(props)
    .filter(([key, value]) => {
      if (!ALLOWED_PROP_KEYS.has(key)) return false;
      if (UTM_PROP_KEYS.has(key)) {
        return typeof value === "string" && ATTRIBUTION_VALUE_RE.test(value);
      }
      if (key === "model") {
        return typeof value === "string" && ALLOWED_CLINIC_MODELS.has(value);
      }
      if (key === "goal") {
        return typeof value === "string" && ALLOWED_FIRST_GOALS.has(value);
      }
      if (key === "step") {
        return typeof value === "string" && ALLOWED_ONBOARDING_STEPS.has(value);
      }
      if (key === "result") {
        return typeof value === "string" && ALLOWED_CHECKOUT_RESULTS.has(value);
      }
      if (key === "arm") {
        return typeof value === "string" && ALLOWED_SIGNUP_ARMS.has(value);
      }
      if (key === "scene") {
        return typeof value === "string" && ALLOWED_BUILD_SCENES.has(value);
      }
      if (key === "chapter") {
        return typeof value === "string" && ALLOWED_BUILD_CHAPTERS.has(value);
      }
      if (key === "system") {
        return typeof value === "string" && ALLOWED_BUILD_SYSTEMS.has(value);
      }
      if (key === "ms") {
        return (
          typeof value === "number" &&
          Number.isInteger(value) &&
          value >= 0 &&
          value <= BUILD_SCENE_MS_MAX
        );
      }
      if (key === "services") {
        return (
          typeof value === "number" &&
          Number.isInteger(value) &&
          value >= 0 &&
          value <= 50
        );
      }
      return typeof value !== "string" || value.length <= 200;
    })
    .slice(0, 20);
  return Object.fromEntries(entries);
}

function cleanPath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  return path.split(/[?#]/, 1)[0]!.replace(UUID_PATH_SEGMENT_RE, ":id");
}

export async function OPTIONS(request: Request) {
  const origin = request.headers.get("origin");
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return new Response(null, { status: 403 });
  }
  return new Response(null, { status: 204, headers: corsHeaders(origin) });
}

export async function POST(request: Request) {
  const requestOrigin = request.headers.get("origin");
  if (requestOrigin && !ALLOWED_ORIGINS.has(requestOrigin)) {
    return NextResponse.json({ ok: false }, { status: 403 });
  }

  if (jsonRequestContentLengthTooLarge(request.headers)) {
    return json(request, { ok: false }, { status: 413 });
  }

  // Answer known bots as usual, but don't count them as visitors.
  if (isKnownBot(request.headers.get("user-agent"))) {
    return json(request, { ok: true }, { status: 202 });
  }

  let limit;
  try {
    limit = await rateLimit({
      key: `funnel-event:ip:${clientIpFromRequest(request)}`,
      limit: EVENT_LIMIT,
      windowMs: EVENT_WINDOW_MS,
    });
  } catch (error) {
    console.error("[funnel-event] rate limit failed:", error);
    return json(request, { ok: false }, { status: 429 });
  }
  if (!limit.success) {
    return json(
      request,
      { ok: false },
      {
        status: 429,
        headers: rateLimitResponseHeaders(EVENT_LIMIT, limit),
      },
    );
  }

  const body = await readJsonRequestBody(request);
  if (!body.ok) {
    return json(
      request,
      { ok: false },
      { status: body.reason === "too_large" ? 413 : 400 },
    );
  }
  const parsed = eventSchema.safeParse(body.data);
  if (!parsed.success) {
    return json(request, { ok: false }, { status: 400 });
  }

  try {
    await withSystem(db, (tx) =>
      insertFunnelEvent(tx, {
        id: parsed.data.eventId,
        eventName: parsed.data.name,
        anonymousId: parsed.data.anonymousId,
        source: parsed.data.source,
        path: cleanPath(parsed.data.path),
        origin: requestOrigin,
        metadata: cleanProps(parsed.data.props),
      }),
    );
    return json(request, { ok: true }, { status: 202 });
  } catch (error) {
    console.error("[funnel-event] insert failed:", error);
    return json(request, { ok: false }, { status: 500 });
  }
}
