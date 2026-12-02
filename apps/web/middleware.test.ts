import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getToken: vi.fn(),
}));

vi.mock("next-auth/jwt", () => ({
  getToken: mocks.getToken,
}));

const { config, middleware } = await import("./middleware");
const require = createRequire(import.meta.url);
const nextConfig = require("./next.config.js")(
  require("next/constants").PHASE_PRODUCTION_BUILD
) as {
  poweredByHeader?: boolean;
  headers: () => Promise<
    {
      source: string;
      headers: { key: string; value: string }[];
    }[]
  >;
};
const { contentSecurityPolicy, embeddableFormHeaders, securityHeaders } =
  require("./lib/security-headers.js") as {
    contentSecurityPolicy: string;
    embeddableFormHeaders: { key: string; value: string }[];
    securityHeaders: { key: string; value: string }[];
  };

function request(path: string) {
  return new Request(`https://openvpm.test${path}`) as never;
}

function expectSecurityHeaders(response: Response) {
  for (const { key, value } of securityHeaders) {
    expect(response.headers.get(key)).toBe(value);
  }
}

function expectCapabilitySecurityHeaders(response: Response) {
  for (const { key, value } of securityHeaders) {
    if (key.toLowerCase() !== "referrer-policy") {
      expect(response.headers.get(key)).toBe(value);
    }
  }
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("X-Robots-Tag")).toBe(
    "noindex, nofollow, noarchive",
  );
  expect(response.headers.get("Cache-Control")).toBe(
    "private, no-store, max-age=0",
  );
}

beforeEach(() => {
  vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("middleware security headers", () => {
  it("allows only the public offline shell without making patient routes public", async () => {
    mocks.getToken.mockResolvedValue(null);
    expect((await middleware(request("/offline/index.html"))).headers.get("location")).toBeNull();
    expect((await middleware(request("/offline/private-chart"))).headers.get("location")).toContain("/login");
    expect((await middleware(request("/patients/synthetic"))).headers.get("location")).toContain("/login");
    expect(mocks.getToken).toHaveBeenCalledTimes(2);
  });
  it("adds security headers to public auth pages without session lookup", async () => {
    const response = await middleware(request("/login"));

    expect(mocks.getToken).not.toHaveBeenCalled();
    expect(response.headers.get("location")).toBeNull();
    expectSecurityHeaders(response);
    expect(response.headers.get("Referrer-Policy")).toBe(
      "strict-origin-when-cross-origin",
    );
    expect(response.headers.get("Cache-Control")).toBeNull();
    expect(response.headers.get("X-Robots-Tag")).toBeNull();
  });

  it("keeps email preference links public without exposing lookalike routes", async () => {
    mocks.getToken.mockResolvedValue(null);

    const preferenceResponse = await middleware(
      request("/email-preferences?token=signed"),
    );
    const lookalikeResponse = await middleware(
      request("/email-preferences-old"),
    );

    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(preferenceResponse.headers.get("location")).toBeNull();
    expect(lookalikeResponse.headers.get("location")).toBe(
      "https://openvpm.test/login?next=%2Femail-preferences-old",
    );
    expectSecurityHeaders(preferenceResponse);
    expectSecurityHeaders(lookalikeResponse);
  });

  it("keeps clinic-fit guidance public without exposing lookalike routes", async () => {
    mocks.getToken.mockResolvedValue(null);

    const fitResponse = await middleware(request("/clinic-fit"));
    const lookalikeResponse = await middleware(request("/clinic-fitness"));

    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(fitResponse.headers.get("location")).toBeNull();
    expect(lookalikeResponse.headers.get("location")).toBe(
      "https://openvpm.test/login?next=%2Fclinic-fitness",
    );
    expectSecurityHeaders(fitResponse);
    expectSecurityHeaders(lookalikeResponse);
  });

  it("keeps the build-your-clinic signup public without exposing lookalikes", async () => {
    mocks.getToken.mockResolvedValue(null);

    const startResponse = await middleware(request("/start"));
    const lookalikeResponse = await middleware(request("/starter"));

    expect(startResponse.headers.get("location")).toBeNull();
    expect(lookalikeResponse.headers.get("location")).toBe(
      "https://openvpm.test/login?next=%2Fstarter",
    );
  });

  it("adds security headers to API routes without middleware auth redirects", async () => {
    const response = await middleware(request("/api/health"));

    expect(mocks.getToken).not.toHaveBeenCalled();
    expect(response.headers.get("location")).toBeNull();
    expectSecurityHeaders(response);
  });

  it("allows public booking pages without exposing lookalike routes", async () => {
    mocks.getToken.mockResolvedValue(null);

    const bookingResponse = await middleware(request("/book/test-clinic"));
    const lookalikeResponse = await middleware(request("/bookish"));

    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(bookingResponse.headers.get("location")).toBeNull();
    expect(lookalikeResponse.headers.get("location")).toBe(
      "https://openvpm.test/login?next=%2Fbookish",
    );
    expectSecurityHeaders(bookingResponse);
    expectSecurityHeaders(lookalikeResponse);
  });

  it("lets only public visit forms be embedded, without a session lookup", async () => {
    mocks.getToken.mockResolvedValue(null);

    const formResponse = await middleware(request("/f/new-client-abcdefghij"));
    const staffResponse = await middleware(request("/forms"));
    const lookalikeResponse = await middleware(request("/fake"));

    expect(mocks.getToken).toHaveBeenCalledTimes(2);
    expect(formResponse.headers.get("location")).toBeNull();
    expect(formResponse.headers.get("X-Frame-Options")).toBeNull();
    expect(formResponse.headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors *",
    );
    expect(formResponse.headers.get("X-Robots-Tag")).toBe(
      "noindex, nofollow, noarchive",
    );
    expect(staffResponse.headers.get("location")).toBe(
      "https://openvpm.test/login?next=%2Fforms",
    );
    expectSecurityHeaders(staffResponse);
    expectSecurityHeaders(lookalikeResponse);
  });

  it("allows public SMS program pages without exposing lookalike routes", async () => {
    mocks.getToken.mockResolvedValue(null);

    const programResponse = await middleware(
      request("/sms/00000000-0000-4000-8000-000000000000/privacy"),
    );
    const lookalikeResponse = await middleware(request("/sms-settings"));

    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(programResponse.headers.get("location")).toBeNull();
    expect(lookalikeResponse.headers.get("location")).toBe(
      "https://openvpm.test/login?next=%2Fsms-settings",
    );
    expectSecurityHeaders(programResponse);
    expectSecurityHeaders(lookalikeResponse);
  });

  it("allows treatment-plan capabilities without exposing protected lookalike routes", async () => {
    mocks.getToken.mockResolvedValue(null);

    const capabilityResponse = await middleware(
      request(`/treatment-plan/${"a".repeat(64)}`),
    );
    const protectedResponse = await middleware(request("/treatment-plans"));

    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(capabilityResponse.headers.get("location")).toBeNull();
    expect(protectedResponse.headers.get("location")).toBe(
      "https://openvpm.test/login?next=%2Ftreatment-plans",
    );
    expectCapabilitySecurityHeaders(capabilityResponse);
    expectSecurityHeaders(protectedResponse);
  });

  it("enforces capability privacy headers on public page and API prefixes", async () => {
    const token = "a".repeat(64);

    for (const path of [
      `/capture/${token}`,
      `/sign/${token}`,
      `/treatment-plan/${token}`,
      `/api/capture/${token}`,
      `/api/sign/${token}`,
      `/api/treatment-plan/${token}`,
    ]) {
      const response = await middleware(request(path));

      expect(response.headers.get("location")).toBeNull();
      expectCapabilitySecurityHeaders(response);
    }

    expect(mocks.getToken).not.toHaveBeenCalled();
  });

  it("allows Vercel observability proxy paths without session lookup", async () => {
    const insights = await middleware(request("/_vercel/insights/view"));
    const proxied = await middleware(request("/5691167a7e0cfa40/view"));

    expect(mocks.getToken).not.toHaveBeenCalled();
    expect(insights.headers.get("location")).toBeNull();
    expect(proxied.headers.get("location")).toBeNull();
    expectSecurityHeaders(insights);
    expectSecurityHeaders(proxied);
  });

  it("keeps protected routes behind login and preserves headers on redirects", async () => {
    mocks.getToken.mockResolvedValue(null);

    const req = request("/patients?status=active");
    const response = await middleware(req);

    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(mocks.getToken).toHaveBeenCalledWith({
      req,
      secret: "test-secret",
    });
    expect(response.headers.get("location")).toBe(
      "https://openvpm.test/login?next=%2Fpatients%3Fstatus%3Dactive",
    );
    expectSecurityHeaders(response);
  });

  it("trims NEXTAUTH_SECRET before decoding protected-route sessions", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", " test-secret ");
    mocks.getToken.mockResolvedValue({ sub: "user-1" });

    const req = request("/patients");
    const response = await middleware(req);

    expect(mocks.getToken).toHaveBeenCalledWith({
      req,
      secret: "test-secret",
    });
    expect(response.headers.get("location")).toBeNull();
    expectSecurityHeaders(response);
  });

  it("fails closed without token decoding when NEXTAUTH_SECRET is blank", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "   ");

    const response = await middleware(request("/settings"));

    expect(mocks.getToken).not.toHaveBeenCalled();
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
    await expect(response.text()).resolves.toContain(
      "NEXTAUTH_SECRET is not set.",
    );
    expectSecurityHeaders(response);
  });

  it("keeps the dashboard root protected", async () => {
    mocks.getToken.mockResolvedValue(null);

    const response = await middleware(request("/"));

    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(response.headers.get("location")).toBe("https://openvpm.test/login");
    expectSecurityHeaders(response);
  });

  it("allows authenticated protected routes with the same headers", async () => {
    mocks.getToken.mockResolvedValue({ sub: "user-1" });

    const response = await middleware(request("/settings"));

    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(response.headers.get("location")).toBeNull();
    expectSecurityHeaders(response);
  });

  it("runs on dynamic public and API routes so headers are global", () => {
    expect(config.matcher).toEqual(["/((?!_next).*)"]);
  });

  it("also configures app-wide headers for static and framework assets", async () => {
    const [globalHeaders] = await nextConfig.headers();

    // Every path but the embeddable public forms under /f/.
    expect(globalHeaders.source).toBe("/:path((?!f/).*)");
    expect(globalHeaders.headers).toEqual(securityHeaders);
    const formHeaders = (await nextConfig.headers()).find(
      (entry) => entry.source === "/f/:path*",
    );
    expect(formHeaders?.headers).toEqual(embeddableFormHeaders);
    expect(
      embeddableFormHeaders.find(
        ({ key }) => key === "Content-Security-Policy",
      )?.value,
    ).toBe(contentSecurityPolicy.replace("frame-ancestors 'none'", "frame-ancestors *"));
  });

  it("disables the framework powered-by response header", () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });

  it("keeps the CSP compatible with accepted patient photo URLs", () => {
    expect(contentSecurityPolicy).toContain(
      "img-src 'self' data: blob: https:",
    );
    expect(contentSecurityPolicy).toContain(
      "connect-src 'self' https://app.openvpm.com",
    );
    expect(contentSecurityPolicy).toContain("default-src 'self'");
    expect(contentSecurityPolicy).toContain("object-src 'none'");
  });

  it("keeps README security header claims aligned with the global policy", () => {
    const readme = readFileSync("../../README.md", "utf8");

    expect(readme).toContain("CSP");
    expect(readme).toContain("HSTS");
    expect(readme).toContain("Permissions-Policy");
    expect(readme).toContain("X-Content-Type-Options");
    expect(readme).toContain("X-Frame-Options");
    expect(readme).toContain("Referrer-Policy");
    expect(readme).not.toContain(
      "**Headers:** X-Content-Type-Options, X-Frame-Options, X-XSS-Protection, Referrer-Policy",
    );
  });

  it("keeps middleware and deployment headers on the shared policy module", () => {
    const middlewareSource = readFileSync("middleware.ts", "utf8");
    const nextConfigSource = readFileSync("next.config.js", "utf8");

    expect(middlewareSource).toContain('from "./lib/security-headers"');
    expect(middlewareSource).toContain("isVercelObservabilityPath");
    expect(middlewareSource).toContain(
      'loginUrl.searchParams.set("next", nextPath)',
    );
    expect(middlewareSource).toContain('if (nextPath !== "/")');
    expect(nextConfigSource).toContain('require("./lib/security-headers.js")');
    expect(middlewareSource).not.toContain("const CONTENT_SECURITY_POLICY");
    expect(nextConfigSource).not.toContain("const contentSecurityPolicy");
  });
});

describe("middleware NEXTAUTH_SECRET guard", () => {
  const PUBLISHED_SECRET = "docker-dev-secret-change-in-production";

  it("refuses sessions and shows setup instructions in production with the published compose secret", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTAUTH_SECRET", PUBLISHED_SECRET);
    // A cookie forged with the public secret would decode successfully.
    mocks.getToken.mockResolvedValue({ id: "user-1", role: "admin" });

    const page = await middleware(request("/patients"));
    const login = await middleware(request("/login"));
    const portal = await middleware(request("/portal"));

    expect(mocks.getToken).not.toHaveBeenCalled();
    for (const response of [page, login, portal]) {
      expect(response.status).toBe(503);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("Content-Type")).toContain("text/html");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expectSecurityHeaders(response);
    }
    const html = await page.text();
    expect(html).toContain("Set NEXTAUTH_SECRET");
    expect(html).toContain("openssl rand -base64 32");
    expect(html).not.toContain(PUBLISHED_SECRET);
  });

  it("returns 503 JSON for API routes, including sign-in, in production with a weak secret", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTAUTH_SECRET", "short-secret");

    for (const path of [
      "/api/auth/callback/credentials",
      "/api/auth/session",
      "/api/trpc/patient.list",
      "/api/portal/session",
      "/api/upload",
    ]) {
      const response = await middleware(request(path));
      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body.error).toBe(
        "Authentication secret is not configured securely",
      );
      expect(body.detail).toContain("shorter than 32 characters");
      expect(JSON.stringify(body)).not.toContain("short-secret");
    }
  });

  it("keeps health checks and static assets reachable so operators can diagnose", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTAUTH_SECRET", PUBLISHED_SECRET);

    const health = await middleware(request("/api/health"));
    const favicon = await middleware(request("/favicon.ico"));

    expect(health.status).toBe(200);
    expect(favicon.status).toBe(200);
  });

  it("does not treat nested paths with a file extension as static assets", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTAUTH_SECRET", PUBLISHED_SECRET);

    for (const path of ["/patients/export.json", "/portal/records.txt"]) {
      const response = await middleware(request(path));
      expect(response.status, path).toBe(503);
    }
  });

  it("keeps routes with their own credentials running while sign-in is refused", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTAUTH_SECRET", PUBLISHED_SECRET);

    for (const path of [
      "/api/webhooks/stripe",
      "/api/webhooks/telnyx",
      "/api/webhooks/resend",
      "/api/cron/reminders",
      "/api/v1/patients",
      "/api/email-preferences/unsubscribe",
      "/email-preferences",
      "/feedback/stop-reason",
      "/api/growth/stop-reason",
      "/feedback/nps",
      "/api/growth/nps",
      "/api/calendar/feed-token",
      "/sms/practice-1/terms",
    ]) {
      const response = await middleware(request(path));
      expect(response.status, path).toBe(200);
      expectSecurityHeaders(response);
    }
    expect(mocks.getToken).not.toHaveBeenCalled();
  });

  it("keeps session-backed public routes and lookalikes blocked while sign-in is refused", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTAUTH_SECRET", PUBLISHED_SECRET);

    for (const path of [
      "/book/clinic",
      "/portal",
      "/api/webhooksx",
      "/api/v10/patients",
      "/sms-admin",
    ]) {
      const response = await middleware(request(path));
      expect(response.status, path).toBe(503);
    }
  });

  it("serves on a short secret when OPENVPM_ALLOW_SHORT_AUTH_SECRET is set", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTAUTH_SECRET", "Xk7pQ2mR9vLw");
    vi.stubEnv("OPENVPM_ALLOW_SHORT_AUTH_SECRET", "1");
    mocks.getToken.mockResolvedValue({ id: "user-1" });

    const req = request("/patients");
    const response = await middleware(req);
    const login = await middleware(request("/login"));

    expect(mocks.getToken).toHaveBeenCalledWith({
      req,
      secret: "Xk7pQ2mR9vLw",
    });
    expect(response.status).toBe(200);
    expect(login.status).toBe(200);
  });

  it("still refuses a published or missing secret when OPENVPM_ALLOW_SHORT_AUTH_SECRET is set", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("OPENVPM_ALLOW_SHORT_AUTH_SECRET", "1");

    vi.stubEnv("NEXTAUTH_SECRET", PUBLISHED_SECRET);
    expect((await middleware(request("/patients"))).status).toBe(503);
    vi.stubEnv("NEXTAUTH_SECRET", undefined);
    expect((await middleware(request("/patients"))).status).toBe(503);
    vi.stubEnv("NEXTAUTH_SECRET", "  ");
    expect((await middleware(request("/patients"))).status).toBe(503);
    expect(mocks.getToken).not.toHaveBeenCalled();
  });

  it("accepts sessions normally in production with a strong secret", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv(
      "NEXTAUTH_SECRET",
      "q3vV9rJcK0m8yTfLw2ZpXa7Ns4Hd6Bu1Ee5Gi0Ko9Rs=",
    );
    mocks.getToken.mockResolvedValue({ id: "user-1" });

    const response = await middleware(request("/patients"));

    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it("keeps development usable with the published secret", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("NEXTAUTH_SECRET", PUBLISHED_SECRET);
    mocks.getToken.mockResolvedValue({ id: "user-1" });

    const response = await middleware(request("/patients"));

    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
  });
});
