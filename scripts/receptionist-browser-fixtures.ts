import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

const require = createRequire(path.resolve("packages/db/package.json"));
const postgres = require("postgres") as typeof import("../packages/db/node_modules/postgres");

export type Account = { id: string; email: string; name: string; role: string; practiceId: string; locationId: string };
export type Location = { id: string; name: string; primary: boolean; phone: string };
export type Fixture = {
  directory: string; ownerUrl: string; databaseName: string; password: string;
  internalToken: string; baseURL: string; testCallerNumber: string;
  accounts: Account[];
  practices: Array<{ id: string; name: string; locations: Location[] }>;
};
export type Clinic = Fixture & { sql: ReturnType<typeof postgres> };

export const test = base.extend<{ clinic: Clinic }>({
  clinic: async ({}, use) => {
    const filename = process.env.RECEPTIONIST_E2E_FIXTURE;
    if (!filename) throw new Error("Use the isolated playwright.receptionist.config.ts acceptance harness.");
    if (!/^\/tmp\/openvpm-receptionist-release-[A-Za-z0-9]+\/fixture\.json$/.test(filename)) throw new Error("Unsafe receptionist fixture path.");
    const stat = await lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32768) throw new Error("Unsafe receptionist fixture file.");
    const fixture = JSON.parse(await readFile(filename, "utf8")) as Fixture;
    const url = new URL(fixture.ownerUrl);
    if (fixture.baseURL !== "http://127.0.0.1:3108" ||
      fixture.directory !== path.dirname(filename) ||
      !/^openvpm_receptionist_release_[a-f0-9]{32}$/.test(fixture.databaseName) ||
      url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "55484" ||
      url.username !== "receptionist_release_test" || url.password || url.search || url.hash ||
      url.pathname !== `/${fixture.databaseName}`) throw new Error("Unsafe receptionist fixture database.");
    const sql = postgres(fixture.ownerUrl, { max: 1 });
    try {
      const [identity] = await sql`select current_database() as database, current_user as username`;
      expect(identity).toEqual({ database: fixture.databaseName, username: "receptionist_release_test" });
      // Only the owned disposable database is reset; application behavior and
      // authentication still use the restricted, tenant-scoped server role.
      await sql`truncate receptionist_activity, receptionist_events, receptionist_calls, receptionist_configs, receptionist_service_status`;
      await sql`delete from rate_limit_buckets where key like 'login:ip:%'`;
      await use({ ...fixture, sql });
    } finally { await sql.end(); }
  },
});
export { expect };

export async function login(page: Page, clinic: Clinic, account = clinic.accounts[0]!) {
  await page.addInitScript((userId) => {
    localStorage.setItem(`ovpm.welcome.v1.${userId}`, JSON.stringify({ seenAt: new Date().toISOString() }));
  }, account.id);
  await page.goto("/login?next=%2Freceptionist");
  await page.getByLabel("Email", { exact: true }).fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(clinic.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  // A fresh Next dev process compiles auth and the authenticated app shell on
  // this first redirect. Keep this startup budget separate from UI assertions.
  await expect(page).not.toHaveURL(/\/login/, { timeout: 60_000 });
  const response = await page.request.get("/api/auth/session");
  const session = await response.json();
  expect(session.user?.id).toBe(account.id);
  expect(session.user?.practiceId).toBe(account.practiceId);
}

export async function rpc(request: APIRequestContext, procedure: string, input?: unknown, mutation = false) {
  const url = `/api/trpc/receptionist.${procedure}`;
  const response = mutation
    ? await request.post(url, { data: { json: input } })
    : await request.get(url, { params: input === undefined ? {} : { input: JSON.stringify({ json: input }) } });
  const body = await response.json();
  return { response, body, data: body.result?.data?.json, error: body.error?.json };
}

export async function internal(request: APIRequestContext, clinic: Clinic, input: unknown) {
  const response = await request.post("/api/internal/receptionist", {
    headers: { authorization: `Bearer ${clinic.internalToken}` }, data: input,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

export async function serviceStatus(request: APIRequestContext, clinic: Clinic) {
  const result = await internal(request, clinic, {
    action: "service_status", workerId: "synthetic-browser-acceptance",
    phoneNumbers: clinic.practices.flatMap((practice) => practice.locations.map((location) => location.phone)),
    storageReady: true, version: "synthetic-e2e",
  });
  expect(result.status).toBe("status_recorded");
}

// This is a synthetic worker envelope. It exercises the actual authenticated
// receiver, test gate and inbox persistence; it is not carrier/provider proof.
export async function completeSyntheticCall(request: APIRequestContext, clinic: Clinic, location: Location, options: {
  caller?: string; callerName?: string; body?: string; appointment?: boolean;
} = {}) {
  await serviceStatus(request, clinic);
  const admitted = await internal(request, clinic, {
    action: "admit", workerId: "synthetic-browser-acceptance",
    providerCallId: `synthetic-${randomUUID()}`, webhookEventId: `synthetic-${randomUUID()}`,
    admissionToken: randomBytes(32).toString("hex"),
    calledNumber: location.phone, callerNumber: options.caller ?? clinic.testCallerNumber,
  });
  expect(admitted.status).toBe("admitted");
  const ownership = { callId: admitted.callId, leaseToken: admitted.leaseToken, workerId: "synthetic-browser-acceptance" };
  const events = [
    { type: "transcript", role: "assistant", text: admitted.config.greeting, itemId: "synthetic-assistant" },
    { type: "transcript", role: "caller", text: "This is a synthetic acceptance test. Please ask the front desk to call me.", itemId: "synthetic-caller" },
    { type: options.appointment ? "appointment_request" : "message", callerName: options.callerName ?? "Synthetic caller", callbackNumber: options.caller ?? clinic.testCallerNumber, petName: "Synthetic pet", body: options.body ?? "Synthetic callback request for browser acceptance." },
    ...(admitted.config.transferNumber ? [{ type: "transfer", state: "connected", detail: "Synthetic test evidence, no telephone call placed." }] : []),
  ];
  for (const event of events) {
    const result = await internal(request, clinic, { action: "event", ...ownership, eventId: `synthetic-${randomUUID()}`, event });
    expect(result.status).toBe("recorded");
  }
  const completed = await internal(request, clinic, { action: "complete", ...ownership, reason: admitted.config.transferNumber ? "transferred" : "completed", durationSeconds: 40, usageVerified: true, providerTerminated: true });
  expect(completed.status).toBe("completed");
  return admitted.callId as string;
}

export async function configuredLocation(request: APIRequestContext, clinic: Clinic, location: Location) {
  await serviceStatus(request, clinic);
  const current = await rpc(request, "getConfig", { locationId: location.id });
  expect(current.response.ok()).toBe(true);
  const saved = await rpc(request, "saveConfig", {
    ...current.data.config, expectedRevision: current.data.revision,
    greeting: "Thank you for calling our synthetic veterinary practice. I am the AI receptionist.",
    hours: "Monday to Friday, 9 AM to 5 PM UTC.",
    instructions: "Take a message or appointment request. Staff confirm every appointment.",
    emergencyInstructions: "For urgent concerns, contact your veterinarian or local emergency veterinary hospital.",
  }, true);
  expect(saved.response.ok(), JSON.stringify(saved.body)).toBe(true);
  const config = await rpc(request, "getConfig", { locationId: location.id });
  return config.data;
}

export async function publishSyntheticLocation(request: APIRequestContext, clinic: Clinic, location: Location) {
  const config = await configuredLocation(request, clinic, location);
  const started = await rpc(request, "startTest", { locationId: location.id, callerNumber: clinic.testCallerNumber, expectedRevision: config.revision }, true);
  expect(started.response.ok(), JSON.stringify(started.body)).toBe(true);
  const callId = await completeSyntheticCall(request, clinic, location);
  const approved = await rpc(request, "approveTest", { locationId: location.id, callId, expectedRevision: config.revision, checks: { greeting: true, practiceInformation: true, messageCapture: true, handoff: true } }, true);
  expect(approved.response.ok(), JSON.stringify(approved.body)).toBe(true);
  const published = await rpc(request, "publish", { locationId: location.id, expectedRevision: config.revision }, true);
  expect(published.response.ok(), JSON.stringify(published.body)).toBe(true);
  return { callId, revision: config.revision };
}
