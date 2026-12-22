import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  db: {},
  tx: {},
  insertFunnelEvent: vi.fn(async () => true),
  withSystem: vi.fn(async (_db: unknown, fn: (tx: unknown) => unknown) =>
    fn({}),
  ),
  rateLimit: vi.fn(async () => ({
    success: true,
    remaining: 119,
    resetAt: new Date("2026-08-07T12:05:00Z"),
  })),
}));

vi.mock("@openpims/db/client", () => ({ db: mocks.db }));
vi.mock("@/lib/tenant-db", () => ({ withSystem: mocks.withSystem }));
vi.mock("@/lib/funnel-events-server", () => ({
  insertFunnelEvent: mocks.insertFunnelEvent,
}));
vi.mock("@/lib/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rate-limit")>();
  return { ...actual, rateLimit: mocks.rateLimit };
});

const { OPTIONS, POST } = await import("./route");

function request(
  body: unknown,
  origin = "https://openvpm.com",
  userAgent?: string,
) {
  return new Request("https://app.openvpm.com/api/funnel-event", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      "x-forwarded-for": "203.0.113.10",
      ...(userAgent ? { "user-agent": userAgent } : {}),
    },
    body: JSON.stringify(body),
  });
}

const validEvent = {
  eventId: "223e4567-e89b-42d3-a456-426614174000",
  anonymousId: "123e4567-e89b-42d3-a456-426614174000",
  name: "visit",
  source: "homepage",
  path: "/patients/323e4567-e89b-42d3-a456-426614174000?tab=records",
  props: {
    placement: "hero",
    unsafe_key: "removed because public metadata is allowlisted",
    "bad-key": "removed",
    long: "x".repeat(201),
  },
};

afterEach(() => {
  vi.clearAllMocks();
  mocks.rateLimit.mockResolvedValue({
    success: true,
    remaining: 119,
    resetAt: new Date("2026-08-07T12:05:00Z"),
  });
});

describe("/api/funnel-event", () => {
  it.each([
    "demo_welcome_viewed",
    "demo_workflow_selected",
    "demo_workflow_started",
    "demo_welcome_skipped",
  ])("records %s without contact or patient metadata", async (name) => {
    const response = await POST(request({
      ...validEvent,
      name,
      path: "/demo-start",
      props: { tool: "lab_results", email: "test@example.invalid", patientId: "private" },
    }, "https://demo.openvpm.com"));
    expect(response.status).toBe(202);
    expect(mocks.insertFunnelEvent).toHaveBeenCalledWith({}, expect.objectContaining({
      eventName: name,
      path: "/demo-start",
      metadata: { tool: "lab_results" },
    }));
  });

  it("accepts a privacy-bounded first-party event with CORS", async () => {
    const response = await POST(request(validEvent));

    expect(response.status).toBe(202);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://openvpm.com",
    );
    expect(mocks.rateLimit).toHaveBeenCalledWith({
      key: "funnel-event:ip:203.0.113.10",
      limit: 120,
      windowMs: 5 * 60 * 1000,
    });
    expect(mocks.insertFunnelEvent).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        id: validEvent.eventId,
        eventName: "visit",
        anonymousId: validEvent.anonymousId,
        source: "homepage",
        path: "/patients/:id",
        origin: "https://openvpm.com",
        metadata: {
          placement: "hero",
        },
      }),
    );
  });

  it("keeps only known build-your-clinic scene metadata", async () => {
    const response = await POST(
      request(
        {
          ...validEvent,
          name: "build_scene_completed",
          path: "/start",
          props: {
            scene: "story",
            chapter: "visit",
            system: "shepherd",
            model: "mobile",
            ms: 12_345,
            services: 5,
          },
        },
        "https://app.openvpm.com",
      ),
    );
    expect(response.status).toBe(202);
    expect(mocks.insertFunnelEvent).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        eventName: "build_scene_completed",
        metadata: {
          scene: "story",
          chapter: "visit",
          system: "shepherd",
          model: "mobile",
          ms: 12_345,
          services: 5,
        },
      }),
    );

    await POST(
      request(
        {
          ...validEvent,
          eventId: "323e4567-e89b-42d3-a456-426614174000",
          name: "build_scene_viewed",
          props: {
            scene: "not-a-scene",
            chapter: "not-a-chapter",
            system: "made-up",
            ms: -5,
            services: 1.5,
          },
        },
        "https://app.openvpm.com",
      ),
    );
    expect(mocks.insertFunnelEvent).toHaveBeenLastCalledWith(
      {},
      expect.objectContaining({ metadata: {} }),
    );
  });

  it("answers known bots without counting them as visitors", async () => {
    const response = await POST(
      request(
        validEvent,
        undefined,
        "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      ),
    );
    expect(response.status).toBe(202);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://openvpm.com",
    );
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.insertFunnelEvent).not.toHaveBeenCalled();
  });

  it.each([
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Linux; Android 13; CUBOT NOTE 50) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
    // The demo server, reporting a visitor who opened the sample clinic.
    "node",
  ])("still counts %s", async (userAgent) => {
    const response = await POST(
      request(validEvent, "https://demo.openvpm.com", userAgent),
    );
    expect(response.status).toBe(202);
    expect(mocks.insertFunnelEvent).toHaveBeenCalledTimes(1);
  });

  it("rejects untrusted origins before writing", async () => {
    const response = await POST(request(validEvent, "https://evil.example"));
    expect(response.status).toBe(403);
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.insertFunnelEvent).not.toHaveBeenCalled();
  });

  it("rejects malformed or unknown events", async () => {
    const response = await POST(request({ ...validEvent, name: "email" }));
    expect(response.status).toBe(400);
    expect(mocks.insertFunnelEvent).not.toHaveBeenCalled();
  });

  it("answers trusted preflight requests", async () => {
    const response = await OPTIONS(
      new Request("https://app.openvpm.com/api/funnel-event", {
        method: "OPTIONS",
        headers: { origin: "https://openvpm.com" },
      }),
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://openvpm.com",
    );
  });

  it("accepts events from the hosted demo origin", async () => {
    const response = await POST(
      request(
        {
          ...validEvent,
          name: "demo_gate_viewed",
          path: "/login",
          source: undefined,
        },
        "https://demo.openvpm.com",
      ),
    );

    expect(response.status).toBe(202);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://demo.openvpm.com",
    );
    expect(mocks.insertFunnelEvent).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        eventName: "demo_gate_viewed",
        origin: "https://demo.openvpm.com",
        path: "/login",
      }),
    );
  });

  it("keeps a demo landing's validated source and utm fields", async () => {
    const response = await POST(
      request(
        {
          ...validEvent,
          name: "demo_land",
          source: "newsletter",
          path: "/login?utm_source=newsletter&email=a%40b.test",
          props: {
            source: "newsletter",
            utm_source: "newsletter",
            utm_medium: "email",
            utm_campaign: "nov_digest",
            utm_content: "has spaces <b>",
            utm_term: 42,
          },
        },
        "https://demo.openvpm.com",
      ),
    );

    expect(response.status).toBe(202);
    expect(mocks.insertFunnelEvent).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        eventName: "demo_land",
        source: "newsletter",
        path: "/login",
        metadata: {
          utm_source: "newsletter",
          utm_medium: "email",
          utm_campaign: "nov_digest",
        },
      }),
    );
  });

  it("accepts only coarse onboarding dimensions", async () => {
    const response = await POST(
      request({
        ...validEvent,
        name: "onboarding_plan_built",
        path: "/",
        props: {
          model: "mobile",
          goal: "run_visit",
          step: "workspace",
          practiceName: "must not persist",
          clientName: "must not persist",
        },
      }),
    );

    expect(response.status).toBe(202);
    expect(mocks.insertFunnelEvent).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        eventName: "onboarding_plan_built",
        metadata: {
          model: "mobile",
          goal: "run_visit",
          step: "workspace",
        },
      }),
    );
  });

  it("accepts the pre-account and in-app journey transitions", async () => {
    for (const [name, step] of [
      ["signup_profile_completed", "profile"],
      ["onboarding_step_viewed", "basics"],
      ["onboarding_step_completed", "data"],
      ["onboarding_completed", "allSet"],
      ["first_action_selected", "first_action"],
    ] as const) {
      mocks.insertFunnelEvent.mockClear();
      const response = await POST(
        request({
          ...validEvent,
          eventId: crypto.randomUUID(),
          name,
          props: { model: "mobile", goal: "run_visit", step },
        }),
      );

      expect(response.status).toBe(202);
      expect(mocks.insertFunnelEvent).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          eventName: name,
          metadata: { model: "mobile", goal: "run_visit", step },
        }),
      );
    }
  });

  it("records the steps between signup and a first booked visit", async () => {
    for (const [name, props] of [
      ["checkout_returned", { result: "success", placement: "signup" }],
      ["checkout_returned", { result: "cancelled", placement: "signup" }],
      ["workspace_opened", { arm: "preview", model: "mobile" }],
      ["first_visit_step_completed", { step: "client" }],
      ["first_visit_step_completed", { step: "patient" }],
      ["first_visit_step_completed", { step: "appointment" }],
      ["import_committed", { step: "data", placement: "avimark:clients" }],
      ["migration_review_requested", { placement: "other" }],
    ] as const) {
      mocks.insertFunnelEvent.mockClear();
      const response = await POST(
        request({
          ...validEvent,
          eventId: crypto.randomUUID(),
          name,
          props,
        }),
      );

      expect(response.status).toBe(202);
      expect(mocks.insertFunnelEvent).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ eventName: name, metadata: props }),
      );
    }
  });

  it("keeps only known Checkout results and experiment arms", async () => {
    const response = await POST(
      request({
        ...validEvent,
        name: "checkout_returned",
        props: { result: "owner@example.com", arm: "vip" },
      }),
    );

    expect(response.status).toBe(202);
    expect(mocks.insertFunnelEvent).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ metadata: {} }),
    );
  });

  it("drops invented onboarding dimensions instead of storing free text", async () => {
    const response = await POST(
      request({
        ...validEvent,
        name: "onboarding_plan_built",
        path: "/",
        props: {
          model: "clinic name must not persist",
          goal: "patient detail must not persist",
          step: "custom free text",
        },
      }),
    );

    expect(response.status).toBe(202);
    expect(mocks.insertFunnelEvent).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ metadata: {} }),
    );
  });
});
