import { test as base, expect, chromium, webkit, type Page, type BrowserContext } from "@playwright/test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const require = createRequire(path.resolve("apps/web/package.json"));
const postgres = require("postgres") as typeof import("../apps/web/node_modules/postgres");
const { hash } = require("bcryptjs") as typeof import("../apps/web/node_modules/@types/bcryptjs");
const baseURL = process.env.OFFLINE_E2E_BASE_URL ?? "http://127.0.0.1:3457";
const passphrase = "Synthetic offline acceptance passphrase";
const fields = ["Subjective", "Objective", "Assessment", "Plan"] as const;
const sections = {
  subjective: "Synthetic history & follow-up",
  objective: "Synthetic examination <literal text>",
  assessment: "Synthetic assessment",
  plan: "Synthetic plan — review after reconnect",
};
type Clinic = {
  patientId: string;
  appointmentId: string;
  userId: string;
  email: string;
  password: string;
  secondEmail: string;
  controlToken: string;
  certificate?: string;
  sql: ReturnType<typeof postgres>;
};

const test = base.extend<{ clinic: Clinic }>({
  clinic: async ({}, use) => {
    const directory = process.env.OFFLINE_E2E_DIRECTORY;
    if (!directory) throw new Error("Use e2e/playwright.offline.config.ts; this suite never attaches to an existing clinic.");
    const { ownerUrl, controlToken } = JSON.parse(await readFile(path.join(directory, "fixture.json"), "utf8"));
    const certificate = baseURL.startsWith("https:")
      ? await readFile(path.join(directory, "loopback-cert.pem"), "utf8")
      : undefined;
    const url = new URL(ownerUrl);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
        !/^\/openvpm_offline_e2e_[a-f0-9]{32}$/.test(url.pathname)) {
      throw new Error("Unsafe offline acceptance database.");
    }
    const sql = postgres(ownerUrl, { max: 1 });
    try {
      const [database] = await sql`select current_database() as name`;
      expect(database!.name).toBe(url.pathname.slice(1));
      // Browser contexts share one loopback IP. Reset only that test-run IP
      // budget between independent cases; per-account limiting remains real.
      await sql`delete from rate_limit_buckets where key like 'login:ip:%'`;
      const suffix = randomUUID();
      const password = `Synthetic-${randomUUID()}`;
      const passwordHash = await hash(password, 10);
      const [practice] = await sql`insert into practices (name, timezone) values ('Synthetic offline acceptance clinic', 'UTC') returning id`;
      const email = `offline-${suffix}@example.invalid`;
      const secondEmail = `offline-second-${suffix}@example.invalid`;
      const [user] = await sql`insert into users (practice_id, email, password_hash, name, role, is_veterinarian, email_verified_at)
        values (${practice!.id}, ${email}, ${passwordHash}, 'Synthetic Offline Clinician', 'veterinarian', true, now()) returning id`;
      await sql`insert into users (practice_id, email, password_hash, name, role, is_veterinarian, email_verified_at)
        values (${practice!.id}, ${secondEmail}, ${passwordHash}, 'Synthetic Second Clinician', 'veterinarian', true, now())`;
      await sql`insert into locations (practice_id, name, is_primary) values (${practice!.id}, 'Synthetic location', true)`;
      const [client] = await sql`insert into clients (practice_id, first_name, last_name) values (${practice!.id}, 'Synthetic', 'Owner') returning id`;
      const [patient] = await sql`insert into patients (practice_id, client_id, name, species)
        values (${practice!.id}, ${client!.id}, 'Synthetic Offline Patient', 'feline') returning id`;
      const [appointment] = await sql`insert into appointments (practice_id, patient_id, client_id, doctor_id, status, start_time, end_time)
        values (${practice!.id}, ${patient!.id}, ${client!.id}, ${user!.id}, 'in_exam', now(), now() + interval '30 minutes') returning id`;
      await use({ sql, email, secondEmail, password, controlToken, certificate, userId: user!.id, patientId: patient!.id, appointmentId: appointment!.id });
    } finally {
      try {
        const response = await fetch("http://127.0.0.1:3456/reconnect", { method: "POST", headers: { authorization: `Bearer ${controlToken}` } });
        expect(response.ok).toBe(true);
      } finally {
        await sql.end();
      }
    }
  },
});

async function login(context: BrowserContext, clinic: Clinic, email = clinic.email) {
  const csrf = await context.request.get("/api/auth/csrf");
  expect(csrf.ok()).toBe(true);
  const { csrfToken } = await csrf.json();
  const response = await context.request.post("/api/auth/callback/credentials", {
    form: { csrfToken, email, password: clinic.password, callbackUrl: "/", json: "true" },
  });
  expect(response.ok()).toBe(true);
  const session = await context.request.get("/api/auth/session");
  expect((await session.json()).user?.email).toBe(email);
}

function target(clinic: Clinic) {
  return `/offline/index.html#patientId=${clinic.patientId}&appointmentId=${clinic.appointmentId}`;
}
async function unlock(page: Page, exists = true) {
  await page.getByLabel("Workspace passphrase", { exact: true }).fill(passphrase);
  if (!exists) await page.getByLabel("Confirm passphrase", { exact: true }).fill(passphrase);
  await page.getByRole("button", { name: exists ? "Unlock workspace" : "Create encrypted workspace", exact: true }).click();
  await expect(page.getByRole("button", { name: "Lock workspace", exact: true })).toBeVisible();
}
async function prepare(page: Page, clinic: Clinic, fromOnlineEditor = false) {
  await login(page.context(), clinic);
  if (fromOnlineEditor) {
    await page.goto(`/records/new-soap/${clinic.patientId}?appointmentId=${clinic.appointmentId}`);
    await page.getByRole("link", { name: "Save chart for offline notes", exact: true }).click();
  } else await page.goto(target(clinic));
  await unlock(page, false);
  await page.getByRole("button", { name: "Prepare selected chart", exact: true }).click();
  await expect(page.getByText("Chart saved for offline use. Bookmark this workspace before you disconnect.", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Subjective", exact: true })).toBeEditable();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await expect(page.locator("#main-content")).toHaveCSS("padding-left", "24px");
}
async function edit(page: Page, values: Partial<typeof sections> = sections) {
  for (const field of fields) {
    const value = values[field.toLowerCase() as keyof typeof sections];
    if (value !== undefined) await page.getByRole("textbox", { name: field, exact: true }).fill(value);
  }
  await expect(page.getByRole("status").filter({ hasText: /^Encrypted device copy saved$/ })).toBeVisible();
}
async function expectNote(clinic: Clinic, values: Partial<typeof sections>, revision = 1) {
  await expect.poll(async () => {
    const rows = await clinic.sql`select subjective, objective, assessment, plan, revision, status from soap_notes where appointment_id = ${clinic.appointmentId}`;
    return rows.map((row) => ({ ...row }));
  }).toEqual([expect.objectContaining({ ...values, revision, status: "draft" })]);
}
async function expectNoNote(clinic: Clinic) {
  expect(await clinic.sql`select id from soap_notes where appointment_id = ${clinic.appointmentId}`).toHaveLength(0);
}
async function saved(page: Page) {
  await page.getByRole("button", { name: "Save draft online", exact: true }).click();
  await expect(page.getByText("Draft saved to OpenVPM. Review and sign it in the online visit editor.", { exact: true })).toBeVisible();
}
async function reopen(page: Page) {
  const context = page.context();
  await page.close();
  const fresh = await context.newPage();
  const response = await fresh.goto("/offline/index.html");
  expect(response?.fromServiceWorker()).toBe(true);
  await unlock(fresh);
  return fresh;
}

function probeOrigin(certificate?: string) {
  return new Promise<void>((resolve, reject) => {
    const request = baseURL.startsWith("https:") ? httpsRequest : httpRequest;
    const probe = request(`${baseURL}/api/auth/csrf`, { ca: certificate }, (response) => {
      response.resume(); response.on("end", resolve);
    });
    probe.on("error", reject); probe.end();
  });
}

async function originAvailable(clinic: Clinic, available: boolean) {
  const response = await fetch(`http://127.0.0.1:3456/${available ? "reconnect" : "disconnect"}`, {
    method: "POST", headers: { authorization: `Bearer ${clinic.controlToken}` },
  });
  expect(response.ok).toBe(true);
  if (available) await probeOrigin(clinic.certificate);
  else await expect(probeOrigin(clinic.certificate)).rejects.toThrow();
}

test("cold offline reopening retains all SOAP sections and saves one exact draft after reconnecting", async ({ page, clinic, browserName }, info) => {
  const errors: string[] = [];
  page.context().on("page", (opened) => opened.on("pageerror", (error) => errors.push(error.message)));
  page.on("pageerror", (error) => errors.push(error.message));
  await prepare(page, clinic, true);
  // The server has no note before the clinician explicitly saves it.
  await expectNoNote(clinic);
  if (browserName === "webkit") await originAvailable(clinic, false);
  else await page.context().setOffline(true);
  await edit(page);
  page = await reopen(page);
  await expect(page).toHaveTitle(/Offline workspace/i);
  // Cached CSS must survive alongside HTML/JS; a bare text shell is not ready.
  await expect(page.locator("#main-content")).toHaveCSS("padding-left", "24px");
  for (const field of fields) {
    await expect(page.getByRole("textbox", { name: field, exact: true })).toHaveText(sections[field.toLowerCase() as keyof typeof sections]);
  }
  if (browserName === "webkit") {
    await page.getByRole("button", { name: "Save draft online", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("could not be reached");
  } else await expect(page.getByRole("button", { name: "Save draft online", exact: true })).toBeDisabled();
  await expectNoNote(clinic);
  await page.screenshot({ path: info.outputPath("offline-reopened.png"), fullPage: true });
  if (browserName === "webkit") await originAvailable(clinic, true);
  else await page.context().setOffline(false);
  await saved(page);
  const html = Object.fromEntries(await Promise.all(fields.map(async (field) => [field.toLowerCase(), await page.getByRole("textbox", { name: field, exact: true }).innerHTML()])));
  await expectNote(clinic, html);
  await page.getByRole("link", { name: "Review online visit", exact: true }).click();
  for (const [index, field] of fields.entries()) {
    await expect(page.getByRole("textbox", { name: "SOAP note section", exact: true }).nth(index)).toHaveText(sections[field.toLowerCase() as keyof typeof sections]);
  }
  expect(errors).toEqual([]);
});

test("a committed save with a lost response retries the same request after reopening without duplication", async ({ page, clinic }) => {
  await prepare(page, clinic);
  await edit(page, { subjective: "Synthetic lost-response note" });
  const expected = { subjective: await page.getByRole("textbox", { name: "Subjective", exact: true }).innerHTML() };
  const armed = await fetch("http://127.0.0.1:3456/drop-next-save", {
    method: "POST", headers: { authorization: `Bearer ${clinic.controlToken}` },
  });
  expect(armed.ok).toBe(true);
  await page.getByRole("button", { name: "Save draft online", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry draft save", exact: true })).toBeEnabled();
  await expect(page.getByRole("textbox", { name: "Subjective", exact: true })).toHaveAttribute("contenteditable", "false");
  await expectNote(clinic, expected);
  page = await reopen(page);
  await expect(page.getByRole("textbox", { name: "Subjective", exact: true })).toHaveText("Synthetic lost-response note");
  await page.getByRole("button", { name: "Retry draft save", exact: true }).click();
  await expect(page.getByText("Draft saved to OpenVPM. Review and sign it in the online visit editor.", { exact: true })).toBeVisible();
  const recorded = await fetch("http://127.0.0.1:3456/save-requests", {
    method: "POST", headers: { authorization: `Bearer ${clinic.controlToken}` },
  });
  expect(recorded.ok).toBe(true);
  const requests: string[] = await recorded.json();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toBe(requests[0]);
  await expectNote(clinic, expected);
});

for (const finalize of [false, true]) {
  test(`a ${finalize ? "signed note" : "newer server draft"} preserves local text for explicit review`, async ({ page, browser, clinic }, info) => {
    await prepare(page, clinic);
    await page.context().setOffline(true);
    await edit(page, { plan: "Synthetic local plan to preserve" });
    const second = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
    try {
      const online = await second.newPage();
      await prepare(online, { ...clinic, email: clinic.secondEmail });
      await edit(online, { plan: "Synthetic newer online plan" });
      const serverHtml = await online.getByRole("textbox", { name: "Plan", exact: true }).innerHTML();
      await saved(online);
      if (finalize) {
        const [note] = await clinic.sql`select id, revision from soap_notes where appointment_id = ${clinic.appointmentId}`;
        const response = await second.request.post("/api/trpc/records.finalizeSoapNote", {
          data: { json: { patientId: clinic.patientId, appointmentId: clinic.appointmentId, noteId: note!.id, expectedRevision: note!.revision } },
          headers: { origin: baseURL },
        });
        expect(response.ok(), await response.text()).toBe(true);
      }
      await page.context().setOffline(false);
      await page.getByRole("button", { name: "Save draft online", exact: true }).click();
      await expect(page.getByRole("heading", { name: finalize ? "This visit was signed online" : "A newer draft is on the server", exact: true })).toBeVisible();
      await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveText("Synthetic local plan to preserve");
      await page.getByText("Show server note", { exact: true }).click();
      await expect(page.getByText("Synthetic newer online plan", { exact: true })).toBeVisible();
      await page.screenshot({ path: info.outputPath("preserved-conflict.png"), fullPage: true });
      page = await reopen(page);
      await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveText("Synthetic local plan to preserve");
      await expect(page.getByRole("button", { name: "Review conflict online", exact: true })).toBeDisabled();
      const rows = await clinic.sql`select plan, status from soap_notes where appointment_id = ${clinic.appointmentId}`;
      expect(rows.map((row) => ({ ...row }))).toEqual([{ plan: serverHtml, status: finalize ? "finalized" : "draft" }]);
    } finally {
      await second.close();
    }
  });
}

test("a stale tab cannot overwrite the winning encrypted draft or submit its stale text", async ({ page, clinic }) => {
  await prepare(page, clinic);
  const stale = await page.context().newPage();
  await stale.goto("/offline/index.html");
  await unlock(stale);
  // Unlocking itself advances the vault revision. Reload the winning tab first.
  page = await reopen(page);
  await edit(page, { subjective: "Synthetic winning tab" });
  await stale.getByRole("textbox", { name: "Subjective", exact: true }).fill("Synthetic stale tab");
  await expect(stale.getByRole("alert")).toContainText("changed in another tab");
  await expect(stale.getByRole("button", { name: "Save draft online", exact: true })).toBeDisabled();
  await expect(stale.getByRole("textbox", { name: "Subjective", exact: true })).toHaveText("Synthetic stale tab");
  await expectNoNote(clinic);
  await stale.close();
  page = await reopen(page);
  await expect(page.getByRole("textbox", { name: "Subjective", exact: true })).toHaveText("Synthetic winning tab");
  const expected = { subjective: await page.getByRole("textbox", { name: "Subjective", exact: true }).innerHTML() };
  await saved(page);
  await expectNote(clinic, expected);
});

test("a Scribe review marker blocks signing until the clinician resolves it", async ({ page, clinic }, info) => {
  await login(page.context(), clinic);
  await page.goto(`/records/new-soap/${clinic.patientId}?appointmentId=${clinic.appointmentId}`);
  // The four editors, in order: Subjective, Objective, Assessment, Plan.
  const section = page.getByRole("textbox", { name: "SOAP note section", exact: true });
  await expect(section).toHaveCount(4);
  await section.nth(0).fill("Synthetic vomiting since yesterday.");
  await section.nth(3).fill("Synthetic maropitant 1 mg/kg [confirm] SQ once.");
  const finalize = page.getByRole("button", { name: "Finalize SOAP note", exact: true });
  await expect(page.getByRole("alert").filter({ hasText: "Scribe marked what it could not confirm" })).toBeVisible();
  await expect(finalize).toBeDisabled();
  await expect(page.getByText(/^Draft saved/)).toBeVisible();
  await page.getByRole("alert").filter({ hasText: "Scribe marked what it could not confirm" }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("review-marker-notice.png") });
  await finalize.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("review-marker-blocks-signing.png") });

  // The server refuses the saved draft too, whatever the page shows.
  const [draft] = await clinic.sql`select id, revision from soap_notes where appointment_id = ${clinic.appointmentId}`;
  const refused = await page.request.post("/api/trpc/records.finalizeSoapNote", {
    data: { json: { patientId: clinic.patientId, appointmentId: clinic.appointmentId, noteId: draft!.id, expectedRevision: draft!.revision } },
    headers: { origin: baseURL },
  });
  expect(refused.status()).toBe(400);
  expect(await refused.text()).toContain("[confirm]");

  await section.nth(3).fill("Synthetic maropitant 1 mg/kg SQ once.");
  await expect(finalize).toBeEnabled();
  await expect(page.getByRole("alert").filter({ hasText: "Scribe marked what it could not confirm" })).toHaveCount(0);
  const rows = await clinic.sql`select status from soap_notes where appointment_id = ${clinic.appointmentId}`;
  expect(rows.map((row) => row.status)).toEqual(["draft"]);

  page.once("dialog", (dialog) => dialog.accept());
  await finalize.click();
  await expect.poll(async () => {
    const [note] = await clinic.sql`select status, plan from soap_notes where id = ${draft!.id}`;
    return note;
  }).toMatchObject({ status: "finalized", plan: expect.stringContaining("SQ once.") });
  const audit = await clinic.sql`select action, changes from audit_log where entity_id = ${draft!.id}`;
  expect(audit.map((row) => row.action)).toEqual(
    expect.arrayContaining(["saveSoapDraft", "finalizeSoapNote"]),
  );
  expect(JSON.stringify(audit)).not.toContain("Synthetic maropitant");
});

test("expired offline authorization locks charts while retaining drafts for renewed online access", async ({ page, clinic, browserName }) => {
  await prepare(page, clinic);
  await edit(page, { subjective: "Synthetic retained expired draft" });
  if (browserName === "webkit") await originAvailable(clinic, false);
  else await page.context().setOffline(true);
  await page.clock.setFixedTime(new Date(Date.now() + 25 * 3_600_000));
  await page.reload();
  await page.getByLabel("Workspace passphrase", { exact: true }).fill(passphrase);
  await page.getByRole("button", { name: "Unlock workspace", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Connect and sign in");
  await expect(page.getByRole("textbox", { name: "Subjective", exact: true })).toHaveCount(0);
  await expectNoNote(clinic);
  await page.clock.setFixedTime(new Date());
  if (browserName === "webkit") await originAvailable(clinic, true);
  else await page.context().setOffline(false);
  await unlock(page);
  await expect(page.getByRole("textbox", { name: "Subjective", exact: true })).toHaveText("Synthetic retained expired draft");
  const expected = { subjective: await page.getByRole("textbox", { name: "Subjective", exact: true }).innerHTML() };
  await saved(page);
  await expectNote(clinic, expected);
});

test("changing the signed-in account locks the workspace and preserves the owner's draft", async ({ page, clinic }) => {
  await prepare(page, clinic);
  await edit(page, { subjective: "Synthetic original owner draft" });
  await login(page.context(), clinic, clinic.secondEmail);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByRole("heading", { name: "Unlock your saved charts", exact: true })).toBeVisible();
  await page.getByLabel("Workspace passphrase", { exact: true }).fill(passphrase);
  await page.getByRole("button", { name: "Unlock workspace", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Sign in as the person who prepared");
  await expectNoNote(clinic);
  await login(page.context(), clinic);
  await unlock(page);
  await expect(page.getByRole("textbox", { name: "Subjective", exact: true })).toHaveText("Synthetic original owner draft");
  const expected = { subjective: await page.getByRole("textbox", { name: "Subjective", exact: true }).innerHTML() };
  await saved(page);
  await expectNote(clinic, expected);
});

test("a failed IndexedDB write keeps unsaved text visible and leaves the prior encrypted copy recoverable", async ({ page, clinic }) => {
  await prepare(page, clinic);
  await edit(page, { subjective: "Synthetic last durable draft" });
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
      const request = put.apply(this, args);
      if (this.transaction.db.name === "openvpm-offline-workspace-v1") this.transaction.abort();
      return request;
    };
  });
  await page.getByRole("textbox", { name: "Subjective", exact: true }).fill("Synthetic newer text still in this tab");
  await expect(page.getByRole("alert")).toContainText("Unable to save the device draft. Keep this tab open.");
  await expect(page.getByText("Device copy needs attention", { exact: true })).toBeVisible();
  await expect(page.getByText("Encrypted device copy saved", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Subjective", exact: true })).toHaveText("Synthetic newer text still in this tab");
  await expect(page.getByRole("button", { name: "Save draft online", exact: true })).toBeDisabled();
  await expectNoNote(clinic);
  const recovery = await page.context().newPage();
  await recovery.goto("/offline/index.html");
  await unlock(recovery);
  await expect(recovery.getByRole("textbox", { name: "Subjective", exact: true })).toHaveText("Synthetic last durable draft");
  // Do not close the failed tab until the clinician's in-memory text is checked.
  await expect(page.getByRole("textbox", { name: "Subjective", exact: true })).toHaveText("Synthetic newer text still in this tab");
});

test("unavailable device storage cannot report a prepared or saved workspace", async ({ page, clinic }) => {
  await login(page.context(), clinic);
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", {
      get() { throw new DOMException("Synthetic storage denied", "SecurityError"); },
    });
  });
  await page.goto(target(clinic));
  await expect(page.getByRole("alert")).toContainText("Synthetic storage denied");
  await page.getByLabel("Workspace passphrase", { exact: true }).fill(passphrase);
  await page.getByLabel("Confirm passphrase", { exact: true }).fill(passphrase);
  await page.getByRole("button", { name: "Create encrypted workspace", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Synthetic storage denied");
  await expect(page.getByRole("button", { name: "Lock workspace", exact: true })).toHaveCount(0);
  await expectNoNote(clinic);
});

// Adversarial cases use the same real server, storage, and clinical routes.
test("deep: wrong passphrases preserve ciphertext and public caches contain no chart text", async ({ page, clinic }) => {
  if (clinic.certificate) {
    // Trust only this invocation's loopback certificate. The ordinary trust
    // store must reject it; valid TLS must work before simulating an outage.
    await probeOrigin(clinic.certificate);
    await expect(probeOrigin()).rejects.toThrow(/self.signed|certificate/i);
  }
  await prepare(page, clinic);
  const secretText = `Synthetic confidential canary ${randomUUID()}`;
  await edit(page, { plan: secretText });
  const record = () => page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("openvpm-offline-workspace-v1", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const value = await new Promise<{ ciphertext: ArrayBuffer; revision: string }>((resolve) => {
        const read = database.transaction("drafts", "readonly").objectStore("drafts").get("encrypted-practice-workspace-v1");
        read.onsuccess = () => resolve(read.result);
      });
      return { bytes: Array.from(new Uint8Array(value.ciphertext)), revision: value.revision };
    } finally { database.close(); }
  });
  await page.getByRole("button", { name: "Lock workspace", exact: true }).click();
  const before = await record();
  await page.getByLabel("Workspace passphrase", { exact: true }).fill("Incorrect synthetic passphrase");
  await page.getByRole("button", { name: "Unlock workspace", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Unable to unlock");
  expect(await record()).toEqual(before);
  const publicCopies = await page.evaluate(async () => {
    const bodies: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        if (!/^\/offline\/(index\.html|field\.html|app\.[a-f0-9]+\.js|style\.[a-f0-9]+\.css)$/.test(new URL(request.url).pathname)) throw new Error("Unexpected cached URL");
        bodies.push(await (await cache.match(request))!.text());
      }
    }
    return bodies.join("\n") + JSON.stringify({ ...localStorage, ...sessionStorage });
  });
  expect(publicCopies).not.toContain(secretText);
  expect(new TextDecoder().decode(new Uint8Array(before.bytes))).not.toContain(secretText);
  await unlock(page);
  await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveText(secretText);
});

test("deep: browser restart preserves encrypted notes and exposes missing offline shell storage", async ({ browserName, clinic }, info) => {
  const profile = await mkdtemp(path.join(tmpdir(), "openvpm-offline-profile-"));
  const engine = browserName === "webkit" ? webkit : chromium;
  let context: BrowserContext | undefined;
  try {
    const options = { baseURL, ignoreHTTPSErrors: true, args: browserName === "chromium" && baseURL.startsWith("https:") ? ["--ignore-certificate-errors"] : [] };
    context = await engine.launchPersistentContext(profile, options);
    let page = context.pages()[0]!;
    await prepare(page, clinic);
    await edit(page, { plan: "Synthetic note surviving a complete browser restart" });
    await context.close();
    context = undefined;
    await originAvailable(clinic, false);
    context = await engine.launchPersistentContext(profile, options);
    page = context.pages()[0]!;
    try {
      const response = await page.goto("/offline/index.html");
      expect(response?.fromServiceWorker()).toBe(true);
    } catch (error) {
      if (browserName !== "webkit") throw error;
      expect(String(error)).toMatch(/FetchEvent\.respondWith.*Load failed/);
      // This is an explicit unsupported automation outcome, not a cold-offline
      // Safari pass. Still prove IndexedDB drafts recover after reconnecting.
      info.annotations.push({ type: "limitation", description: "WebKit persistent profile lost cached shell across process restart; physical Safari remains unverified." });
      console.info("WebKit process-restart limitation: cached shell missing; verifying encrypted draft recovery after reconnecting.");
      await originAvailable(clinic, true);
      await page.goto("/offline/index.html");
      const urls = await page.evaluate(async () => {
        const results: string[] = [];
        for (const name of await caches.keys()) {
          for (const request of await (await caches.open(name)).keys()) results.push(new URL(request.url).pathname);
        }
        return results;
      });
      expect(urls).not.toContain("/offline/index.html");
      await info.attach("missing-offline-shell-cache", { body: JSON.stringify(urls), contentType: "application/json" });
    }
    await unlock(page);
    await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveText("Synthetic note surviving a complete browser restart");
    await expectNoNote(clinic);
    await originAvailable(clinic, true);
    const expected = { plan: await page.getByRole("textbox", { name: "Plan", exact: true }).innerHTML() };
    await saved(page);
    await expectNote(clinic, expected);
  } finally {
    await originAvailable(clinic, true);
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("deep: two prepared visits keep distinct notes through offline switching and independent saves", async ({ page, clinic }) => {
  await prepare(page, clinic);
  const [second] = await clinic.sql`insert into appointments (practice_id, patient_id, client_id, doctor_id, status, start_time, end_time)
    select practice_id, patient_id, client_id, doctor_id, 'in_exam', start_time + interval '1 day', end_time + interval '1 day'
    from appointments where id = ${clinic.appointmentId} returning id`;
  const secondClinic = { ...clinic, appointmentId: second!.id as string };
  await page.goto(target(secondClinic));
  await page.getByRole("button", { name: "Prepare selected chart", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Saved charts (2)", exact: true })).toBeVisible();
  const chartButtons = page.getByRole("navigation", { name: "Saved charts" }).getByRole("button");
  await originAvailable(clinic, false);
  await chartButtons.nth(0).click();
  await edit(page, { plan: "Synthetic first visit only" });
  await chartButtons.nth(1).click();
  await edit(page, { plan: "Synthetic second visit only" });
  page = await reopen(page);
  await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveText("Synthetic first visit only");
  await originAvailable(clinic, true);
  await saved(page);
  await page.getByRole("navigation", { name: "Saved charts" }).getByRole("button").nth(1).click();
  await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveText("Synthetic second visit only");
  await saved(page);
  const rows = await clinic.sql`select appointment_id, plan, revision from soap_notes where patient_id = ${clinic.patientId} order by appointment_id`;
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.appointment_id === clinic.appointmentId)?.plan).toContain("Synthetic first visit only");
  expect(rows.find((row) => row.appointment_id === second!.id)?.plan).toContain("Synthetic second visit only");
  expect(rows.every((row) => row.revision === 1)).toBe(true);
});

test("deep: a lease expiring in an already-open editor locks it and preserves the last draft", async ({ page, clinic }) => {
  await prepare(page, clinic);
  await edit(page, { plan: "Synthetic live expiry recovery" });
  await page.context().setOffline(true);
  await page.clock.setFixedTime(new Date(Date.now() + 25 * 3_600_000));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByRole("heading", { name: "Unlock your saved charts", exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveCount(0);
  await page.clock.setFixedTime(new Date());
  await page.context().setOffline(false);
  await unlock(page);
  await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveText("Synthetic live expiry recovery");
});

test("deep: a rejected audit rolls back the real save and the same pending request recovers after repair", async ({ page, clinic }) => {
  await prepare(page, clinic);
  await edit(page, { plan: "Synthetic atomic audit recovery" });
  const expected = { plan: await page.getByRole("textbox", { name: "Plan", exact: true }).innerHTML() };
  await clinic.sql.unsafe("create function public.synthetic_browser_audit_failure() returns trigger language plpgsql as $$ begin if new.action = 'offline_draft_saved' then raise exception 'Synthetic browser audit rejection'; end if; return new; end $$");
  await clinic.sql.unsafe("create trigger synthetic_browser_audit_failure before insert on public.audit_log for each row execute function public.synthetic_browser_audit_failure()");
  try {
    await page.getByRole("button", { name: "Save draft online", exact: true }).click();
    await expect(page.getByRole("button", { name: "Retry draft save", exact: true })).toBeEnabled();
    await expectNoNote(clinic);
    page = await reopen(page);
    await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveText("Synthetic atomic audit recovery");
  } finally {
    await clinic.sql.unsafe("drop trigger synthetic_browser_audit_failure on public.audit_log");
    await clinic.sql.unsafe("drop function public.synthetic_browser_audit_failure()");
  }
  await page.getByRole("button", { name: "Retry draft save", exact: true }).click();
  await expect(page.getByText("Draft saved to OpenVPM. Review and sign it in the online visit editor.", { exact: true })).toBeVisible();
  await expectNote(clinic, expected);
});

test("deep: an oversized paste never destroys the last durable draft and can be corrected", async ({ page, clinic }) => {
  await prepare(page, clinic);
  await edit(page, { plan: "Synthetic prior durable plan" });
  const plan = page.getByRole("textbox", { name: "Plan", exact: true });
  await plan.fill("Synthetic oversized paste " + "x".repeat(10_100));
  await expect(page.getByRole("alert")).toContainText("10,000 characters");
  await expect(page.getByRole("button", { name: "Save draft online", exact: true })).toBeDisabled();
  await edit(page, { plan: "Synthetic corrected plan" });
  const expected = { plan: await plan.innerHTML() };
  await saved(page);
  await expectNote(clinic, expected);
});

test("deep: failed storage followed by lease expiry retains newer unsaved text for owner recovery", async ({ page, clinic }, info) => {
  await prepare(page, clinic);
  await edit(page, { plan: "Synthetic prior saved text" });
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    (window as unknown as { restoreOfflineStorage: () => void }).restoreOfflineStorage = () => { IDBObjectStore.prototype.put = put; };
    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
      const request = put.apply(this, args);
      if (this.transaction.db.name === "openvpm-offline-workspace-v1") this.transaction.abort();
      return request;
    };
  });
  await page.getByRole("textbox", { name: "Plan", exact: true }).fill("Synthetic newest text not yet durable");
  await expect(page.getByText("Device copy needs attention", { exact: true })).toBeVisible();
  await page.context().setOffline(true);
  await page.clock.setFixedTime(new Date(Date.now() + 25 * 3_600_000));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByRole("heading", { name: "Unlock your saved charts", exact: true })).toBeVisible();
  await expect(page.getByText(/newest changes are encrypted only in this open tab/)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event); return event.defaultPrevented;
  })).toBe(true);
  await page.screenshot({ path: info.outputPath("temporary-recovery-locked.png"), fullPage: true });
  await page.clock.setFixedTime(new Date());
  await page.context().setOffline(false);
  await page.evaluate(() => (window as unknown as { restoreOfflineStorage: () => void }).restoreOfflineStorage());
  await page.getByLabel("Workspace passphrase", { exact: true }).fill("Incorrect temporary recovery passphrase");
  await page.getByRole("button", { name: "Unlock workspace", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Unable to unlock" })).toBeVisible();
  await login(page.context(), clinic, clinic.secondEmail);
  await page.getByLabel("Workspace passphrase", { exact: true }).fill(passphrase);
  await page.getByRole("button", { name: "Unlock workspace", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Sign in as the person who prepared" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveCount(0);
  await login(page.context(), clinic);
  await unlock(page);
  await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveText("Synthetic newest text not yet durable");
  await expect(page.getByText(/newest changes are encrypted only in this open tab/)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("temporary-recovery-restored.png"), fullPage: true });
  await expectNoNote(clinic);
  await saved(page);
});

test("deep: a service-worker update waits for the old tab and retains encrypted notes after activation", async ({ page, clinic }) => {
  await prepare(page, clinic);
  await edit(page, { plan: "Synthetic draft across a worker update" });
  const response = await fetch("http://127.0.0.1:3456/worker-update", {
    method: "POST", headers: { authorization: `Bearer ${clinic.controlToken}` },
  });
  expect(response.ok).toBe(true);
  await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration("/offline/"))!.update(); });
  await expect.poll(() => page.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration("/offline/"))?.waiting))).toBe(true);
  await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveText("Synthetic draft across a worker update");
  await originAvailable(clinic, false);
  page = await reopen(page);
  await expect.poll(() => page.evaluate(async () => (await caches.keys()).some((name) => name.endsWith("-drill-update")))).toBe(true);
  await expect(page.getByRole("textbox", { name: "Plan", exact: true })).toHaveText("Synthetic draft across a worker update");
  await originAvailable(clinic, true);
  await saved(page);
});

const patientName = "Synthetic Offline Patient";

/** What someone at the screen can read; a hidden page still holds its text. */
function canRead(page: Page, text: string) {
  return page
    .evaluate((wanted) => getComputedStyle(document.documentElement).opacity !== "0" && document.body.innerText.includes(wanted), text)
    .catch(() => false); // The page is loading.
}
async function signOut(page: Page) {
  // A narrow screen keeps the sidebar behind a button.
  const menu = page.getByRole("button", { name: "Open navigation", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("button", { name: "Sign out", exact: true }).filter({ visible: true }).click();
}
async function writeUnsavedNote(page: Page, text: string) {
  await page.getByLabel("Chart note", { exact: true }).click();
  await page.keyboard.type(text);
}

/**
 * Answers and lists every dialog. A test has to listen for the browser's own
 * "Leave site?": without a listener, Playwright quietly accepts it.
 */
function answerDialogs(tabs: Page[]) {
  const dialogs = { asked: [] as string[], confirm: false };
  for (const tab of tabs) tab.on("dialog", async (dialog) => {
    dialogs.asked.push(dialog.message() || dialog.type());
    if (dialog.type() === "confirm" && dialogs.confirm) await dialog.accept();
    else await dialog.dismiss();
  });
  return dialogs;
}

test("signing out asks once about unsaved text, then takes records off every tab", async ({ page, clinic }) => {
  await login(page.context(), clinic);
  const other = await page.context().newPage();
  for (const tab of [page, other]) {
    await tab.goto(`/patients/${clinic.patientId}`);
    await expect.poll(() => canRead(tab, patientName)).toBe(true);
    await writeUnsavedNote(tab, "Synthetic unsaved note");
  }
  const question = "Some changes aren't saved, here or in another tab. Sign out and lose them?";
  const dialogs = answerDialogs([page, other]);
  const signOutButton = page.getByRole("button", { name: "Sign out", exact: true }).filter({ visible: true });
  await page.bringToFront();

  // After Cancel, or when the server can't be reached, everyone keeps their text.
  await signOut(page);
  await expect.poll(() => dialogs.asked).toEqual([question]);
  dialogs.confirm = true;
  await page.route("**/api/auth/csrf", (route) => route.abort());
  await signOutButton.click();
  await expect(page.getByText("You're still signed in. Check your connection and try again.", { exact: true })).toBeVisible();
  for (const tab of [page, other]) {
    await expect(tab.getByLabel("Chart note", { exact: true })).toHaveValue("Synthetic unsaved note");
    expect(await canRead(tab, patientName)).toBe(true);
  }
  await page.unroute("**/api/auth/csrf");

  // Records go when the session ends, however long the sign-in page takes. The
  // page reports what it draws: Safari stops drawing once it asks for the next
  // page, and until then its styles can say hidden while the screen doesn't.
  const hidden = page.waitForEvent("console", (message) => message.text() === "records hidden");
  await page.evaluate(() => {
    const look = () => {
      if (getComputedStyle(document.documentElement).opacity === "0") console.log("records hidden");
      else requestAnimationFrame(look);
    };
    look();
  });
  let showSignIn = () => {};
  const slowly = new Promise<void>((resolve) => { showSignIn = resolve; });
  await page.route("**/login", async (route) => { await slowly; await route.continue(); });
  await signOutButton.click();
  await hidden;
  expect(page.url()).toContain(clinic.patientId);
  showSignIn();
  for (const tab of [page, other]) {
    await expect(tab).toHaveURL(/\/login/);
    expect(await canRead(tab, patientName)).toBe(false);
  }
  expect(dialogs.asked).toEqual([question, question, question]);
});

test("a corrected note keeps all of its text, also through a lost connection", async ({ page, clinic }) => {
  const plan = "PCV <normal, WBC >normal";
  const [note] = await clinic.sql`insert into soap_notes
      (practice_id, patient_id, author_id, author_name, status, finalized_at, finalized_by, finalizer_name, subjective, objective, plan)
    select practice_id, id, ${clinic.userId}, 'Synthetic Offline Clinician', 'finalized', now(), ${clinic.userId}, 'Synthetic Offline Clinician',
      '<p>BAR.</p><!--<p>Template: normal exam</p>--><p>Grade 3 murmur.</p>',
      '<table><tr><td>T4</td><td>2.1</td></tr><tr><td>PCV</td><td>45</td></tr></table>', ${plan}
    from patients where id = ${clinic.patientId} returning id`;
  await login(page.context(), clinic);
  await page.goto(`/records/replace-soap/${clinic.patientId}?sourceNoteId=${note!.id}`);
  const editors = page.getByRole("textbox", { name: "SOAP note section", exact: true });
  await expect(editors.nth(3)).toHaveText(plan);
  for (const [section, text] of [" Louder today.", " Recheck today.", "Synthetic corrected assessment"].entries()) {
    await editors.nth(section).press("ControlOrMeta+End");
    await page.keyboard.type(text);
  }

  // Coming back to a tab makes next-auth look up the session. Without an answer
  // it reports that nobody is signed in, and then the page itself checks.
  let unanswered = 0;
  page.on("requestfailed", (request) => { if (request.url().endsWith("/api/auth/session")) unanswered += 1; });
  const comeBack = () => page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
  await originAvailable(clinic, false);
  await comeBack();
  await expect.poll(() => unanswered).toBeGreaterThan(1);
  await expect(editors.nth(2)).toHaveText("Synthetic corrected assessment");

  await originAvailable(clinic, true);
  const answered = page.waitForResponse("**/api/auth/session");
  await comeBack();
  await answered;
  await expect(editors.nth(2)).toHaveText("Synthetic corrected assessment");
  await expect(editors.nth(3)).toHaveText(plan);
  expect(await canRead(page, patientName)).toBe(true);

  // Someone else who signs in goes on under their own name, not the first one's.
  await login(page.context(), clinic, clinic.secondEmail);
  await comeBack();
  const menu = page.getByRole("button", { name: "Open navigation", exact: true });
  if (await menu.isVisible()) await menu.click();
  await expect(page.getByText("Synthetic Second Clinician", { exact: true }).filter({ visible: true })).toBeVisible();
  if (await menu.isVisible()) await page.keyboard.press("Escape");
  page.on("dialog", (dialog) => void dialog.accept());
  await page.getByLabel("Permanent correction reason", { exact: true }).fill("Synthetic correction of the exam");
  await page.getByRole("button", { name: "Finalize replacement", exact: true }).click();
  await expect.poll(async () => (await clinic.sql`select author_name, subjective, objective, assessment, plan from soap_notes
    where patient_id = ${clinic.patientId} and id <> ${note!.id}`).map((row) => ({ ...row }))).toEqual([{
    author_name: "Synthetic Second Clinician",
    subjective: '<p class="mb-2">BAR.</p><p class="mb-2">Grade 3 murmur. Louder today.</p>',
    objective: '<p class="mb-2">T4 2.1</p><p class="mb-2">PCV 45 Recheck today.</p>',
    assessment: '<p class="mb-2">Synthetic corrected assessment</p>',
    plan,
  }]);

  // Once nobody is signed in, records go.
  await page.context().clearCookies();
  await comeBack();
  await expect(page).toHaveURL(/\/login/);
});

test("a draft typed as plain text keeps its results in the full editor", async ({ page, clinic }) => {
  await clinic.sql`insert into soap_notes (practice_id, patient_id, appointment_id, author_id, author_name, status, plan)
    select practice_id, id, ${clinic.appointmentId}, ${clinic.userId}, 'Synthetic Offline Clinician', 'draft', 'PCV <normal, WBC >normal'
    from patients where id = ${clinic.patientId}`;
  await login(page.context(), clinic);
  await page.goto(`/records/new-soap/${clinic.patientId}?appointmentId=${clinic.appointmentId}`);
  const plan = page.getByRole("textbox", { name: "SOAP note section", exact: true }).nth(3);
  await expect(plan).toHaveText("PCV <normal, WBC >normal");

  // Typing saves what the editor shows in place of what was typed before.
  await plan.press("ControlOrMeta+End");
  await page.keyboard.type(", recheck Friday");
  await expect(plan).toHaveText("PCV <normal, WBC >normal, recheck Friday");
  await expect.poll(async () => (await clinic.sql`select plan from soap_notes where appointment_id = ${clinic.appointmentId}`)[0]!.plan)
    .toBe('<p class="mb-2">PCV &lt;normal, WBC &gt;normal, recheck Friday</p>');
});

test("signing out of the client portal clears its other tabs", async ({ page, clinic }) => {
  const token = randomBytes(32).toString("hex");
  await clinic.sql`update clients set access_token = ${createHash("sha256").update(token).digest("hex")},
    portal_access_token_expires_at = now() + interval '10 minutes', portal_access_token_used_at = null
    where id = (select client_id from patients where id = ${clinic.patientId})`;
  await page.goto(`/portal/access/${token}`);
  await page.getByRole("button", { name: "Continue securely", exact: true }).click();
  await expect.poll(() => canRead(page, patientName)).toBe(true);
  const other = await page.context().newPage();
  await other.goto("/portal");
  await expect.poll(() => canRead(other, patientName)).toBe(true);

  await other.getByRole("button", { name: "Sign out", exact: true }).click();
  for (const tab of [other, page]) await expect.poll(() => canRead(tab, patientName)).toBe(false);
});

test("Back brings records from the browser's memory only while their reader is signed in", async ({ browserName, clinic }) => {
  test.skip(browserName !== "chromium" || !baseURL.startsWith("https:"), "Only a production build in full Chromium keeps pages in memory here.");
  const browser = await chromium.launch({
    channel: "chromium",
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
    args: ["--ignore-certificate-errors"],
  });
  try {
    const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
    await login(context, clinic);
    // Reports when the browser brings a page back, and when it can be read again.
    await context.addInitScript(() => {
      addEventListener("pageshow", (event) => {
        if (!event.persisted) return;
        console.log("from memory: hidden");
        const look = () => {
          if (getComputedStyle(document.documentElement).opacity === "0") requestAnimationFrame(look);
          else console.log("from memory: shown");
        };
        look();
      });
    });
    const page = await context.newPage();
    let seen: string[] = [];
    page.on("console", (message) => {
      if (message.text().startsWith("from memory: ")) seen.push(message.text().slice("from memory: ".length));
    });
    // Playwright's goBack waits for a load, which a page from memory never has.
    const back = () => { seen = []; return page.evaluate(() => { setTimeout(() => history.back()); }); };
    // Chromium keeps the client list, and never keeps a patient's own page.
    await page.goto("/clients");
    const search = page.getByPlaceholder("Search clients", { exact: false });
    await search.fill("Synthetic");
    await expect.poll(() => canRead(page, "Synthetic Owner")).toBe(true);
    // The browser drops a page that is still busy when someone leaves it.
    await page.waitForLoadState("networkidle");

    // A lost connection must not cost a signed-in person the page they were on.
    await page.goto("/legal/privacy");
    await originAvailable(clinic, false);
    await back();
    await expect.poll(() => seen).toEqual(["hidden", "shown"]);
    expect(await canRead(page, "Synthetic Owner")).toBe(true);
    await expect(search).toHaveValue("Synthetic");
    await originAvailable(clinic, true);

    await page.goto("/clients");
    await expect.poll(() => canRead(page, "Synthetic Owner")).toBe(true);
    await page.waitForLoadState("networkidle");
    await signOut(page);
    await expect(page).toHaveURL(/\/login/);
    await back();
    await expect(page).toHaveURL(/\/login\?/);
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    expect(seen).toEqual(["hidden"]);
    expect(await canRead(page, "Synthetic Owner")).toBe(false);
  } finally {
    await browser.close();
  }
});
