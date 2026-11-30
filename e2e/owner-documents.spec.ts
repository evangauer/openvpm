import { test, expect, type Page } from "@playwright/test";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import postgres from "postgres";
const enabled = process.env.OWNER_DOCUMENT_UI_E2E === "1";
test.skip(
  !enabled,
  "Requires an explicitly selected disposable synthetic local database and server",
);
async function seed() {
  const url = process.env.OWNER_DOCUMENT_UI_DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname))
    throw Error("Disposable loopback database required");
  const db = postgres(url, { max: 1 });
  try {
    const [user] =
      await db`select id,practice_id,name from users where email='admin@neighborhoodvet.example.com' and deleted_at is null`;
    if (!user) throw Error("Synthetic seed user required");
    const [location] =
      await db`select id from locations where practice_id=${user.practice_id} and deleted_at is null limit 1`;
    const client = randomUUID(),
      pet = randomUUID(),
      otherPet = randomUUID(),
      appointment = randomUUID();
    const token = randomBytes(32).toString("hex"),
      hash = createHash("sha256").update(token).digest("hex");
    await db`insert into clients(id,practice_id,first_name,last_name,access_token,portal_access_token_expires_at) values(${client},${user.practice_id},'Casey','Fictional',${hash},now()+interval '15 minutes')`;
    await db`insert into patients(id,practice_id,client_id,name,species) values(${pet},${user.practice_id},${client},'Maple Fictional','canine'),(${otherPet},${user.practice_id},${client},'Juniper Fictional','feline')`;
    await db`insert into appointments(id,practice_id,patient_id,client_id,doctor_id,location_id,status,start_time,end_time) values(${appointment},${user.practice_id},${pet},${client},${user.id},${location.id},'in_exam',now()-interval '2 hours',now()-interval '1 hour')`;
    await db`insert into visit_closeouts(practice_id,appointment_id,status,revision,diagnosis_summary,discharge_instructions,warning_signs,prescription_disposition,follow_up_disposition,follow_up_notes,clinical_finalized_at,clinical_finalized_by,clinical_finalizer_name) values(${user.practice_id},${appointment},'clinical_finalized',1,'Synthetic assessment for Maple','Reviewed home care for Maple only.','Call the fictional clinic.','not_needed','none','Synthetic terminal follow-up.',now()-interval '1 hour',${user.id},${user.name})`;
    return {
      appointment,
      pet,
      otherPet,
      client,
      ownerUrl: `/portal/access/${token}`,
    };
  } finally {
    await db.end();
  }
}
async function login(page: Page) {
  await page.addInitScript(() => {
    // HTTP self-hosted installs expose getRandomValues but not randomUUID.
    Object.defineProperty(Crypto.prototype, "randomUUID", {
      value: undefined,
      configurable: true,
    });
    localStorage.setItem("openvpm.cookie-consent.v1", "essential");
    sessionStorage.setItem("ovpm_verify_email_dismissed", "1");
  });
  await page.goto("/login");
  await page.getByLabel("Email").fill("admin@neighborhoodvet.example.com");
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
}
test("staff reviews exact aftercare, owner retrieves correct pet/PDF across reload and staff revokes", async ({
  page,
}, info) => {
  const f = await seed();
  await login(page);
  await page.goto(`/encounters/${f.appointment}`);
  await page
    .getByRole("button", { name: "Review and share in owner portal" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Review owner aftercare" });
  await expect(dialog).toContainText("Maple Fictional");
  await expect(dialog).toContainText("Casey Fictional");
  const share = dialog.getByRole("button", { name: "Share reviewed version" });
  await expect(share).toBeDisabled();
  await dialog.getByRole("checkbox").check();
  await share.click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByText(/Version 1/).first()).toBeVisible();
  await page.goto(f.ownerUrl);
  await page.getByRole("button", { name: "Continue securely" }).click();
  await page.waitForURL((url) => !url.pathname.includes("/access/"));
  await page.goto("/portal/documents");
  await expect(
    page.getByRole("link", { name: /Aftercare for Maple Fictional/ }),
  ).toBeVisible();
  await expect(page.getByText("Juniper Fictional")).toHaveCount(0);
  await page
    .getByRole("link", { name: /Aftercare for Maple Fictional/ })
    .click();
  await expect(page.getByText("Synthetic terminal follow-up.")).toBeVisible();
  const detail = page.url();
  await page.reload();
  await expect(
    page.getByText("Reviewed home care for Maple only."),
  ).toBeVisible();
  const link = page.getByRole("link", { name: /Download/ });
  const href = await link.getAttribute("href");
  expect(href).toBeTruthy();
  const response = await page.request.get(href!);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("application/pdf");
  const bytes = await response.body();
  expect(bytes.subarray(0, 4).toString()).toBe("%PDF");
  await info.attach("owner-reviewed-aftercare.pdf", {
    body: bytes,
    contentType: "application/pdf",
  });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
  await page.goto(`/encounters/${f.appointment}`);
  await page.getByRole("button", { name: "Revoke owner access" }).click();
  await page
    .getByLabel("Revocation reason")
    .fill("Synthetic reviewed instructions withdrawn");
  await page.getByRole("button", { name: "Confirm revocation" }).click();
  await expect(page.getByText(/Revoked/).first()).toBeVisible();
  await page.goto(detail);
  await expect(page.getByText(/unavailable|not found/i).first()).toBeVisible();
  await page.goto("/portal/documents");
  await expect(
    page.getByRole("link", { name: /Aftercare for Maple Fictional/ }),
  ).toHaveCount(0);
});

test("review acknowledgment expires when a refreshed finalized snapshot changes", async ({
  page,
}) => {
  const f = await seed();
  await login(page);
  await page.goto(`/encounters/${f.appointment}`);
  await page
    .getByRole("button", { name: "Review and share in owner portal" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Review owner aftercare" });
  const checkbox = dialog.getByRole("checkbox"),
    share = dialog.getByRole("button", { name: "Share reviewed version" });
  await checkbox.check();
  await expect(share).toBeEnabled();
  // Change only the read response to reproduce a concurrent finalized amendment.
  await page.route("**/api/trpc/**", async (route) => {
    const paths = new URL(route.request().url()).pathname
      .split("/api/trpc/")[1]!
      .split(",");
    const index = paths.indexOf("ownerDocuments.previewAftercare");
    if (index < 0) return route.continue();
    const response = await route.fetch(),
      body = await response.json();
    const record = Array.isArray(body) ? body[index] : body;
    record.result.data.json.contentHash = "a".repeat(64);
    record.result.data.json.snapshot.diagnosis = "Updated by another clinician";
    await route.fulfill({ response, json: body });
  });
  await page.context().setOffline(true);
  await page.context().setOffline(false);
  await expect(dialog.getByText("Updated by another clinician")).toBeVisible();
  await expect(checkbox).not.toBeChecked();
  await expect(share).toBeDisabled();
  await page.unrouteAll({ behavior: "wait" });
});

test("uploaded file bytes stay private until explicit review and survive owner navigation", async ({
  page,
}, info) => {
  test.skip(
    process.env.OWNER_DOCUMENT_LOCAL_S3 !== "1",
    "Requires the isolated versioned local S3 store",
  );
  const f = await seed();
  await login(page);
  const { createRequire } = await import("node:module"),
    { resolve } = await import("node:path");
  const require = createRequire(resolve("apps/web/package.json"));
  const { jsPDF } = require("jspdf");
  const pdf = new jsPDF();
  pdf.text("Maple Fictional — reviewed external visit document", 20, 30);
  pdf.text("Synthetic terminal document content.", 20, 45);
  const bytes = Buffer.from(pdf.output("arraybuffer"));
  await page.goto(`/patients/${f.pet}`);
  await page.getByRole("tab", { name: "Documents", exact: true }).click();
  await page.getByLabel("File", { exact: true }).setInputFiles({
    name: "maple-fictional.pdf",
    mimeType: "application/pdf",
    buffer: bytes,
  });
  await page
    .getByRole("button", { name: "Upload document", exact: true })
    .click();
  await expect(
    page
      .getByLabel("Document to share")
      .locator("option")
      .filter({ hasText: "maple-fictional.pdf" }),
  ).toHaveCount(1, { timeout: 30_000 });
  await page.goto(f.ownerUrl);
  await page.getByRole("button", { name: "Continue securely" }).click();
  await page.waitForURL((url) => !url.pathname.includes("/access/"));
  await page.goto("/portal/documents");
  await expect(
    page.getByText("Your clinic has not shared any documents yet."),
  ).toBeVisible();
  await page.goto(`/patients/${f.pet}`);
  await page.getByRole("tab", { name: "Documents", exact: true }).click();
  await page
    .getByLabel("Document to share")
    .selectOption({ label: "maple-fictional.pdf" });
  const reviewLink = page.getByRole("link", {
    name: "Open file for review: maple-fictional.pdf",
  });
  const raw = await page.request.get((await reviewLink.getAttribute("href"))!);
  expect(raw.status()).toBe(200);
  expect(await raw.body()).toEqual(bytes);
  await page
    .getByLabel("Owner-facing document title")
    .fill("Maple reviewed visit record");
  const checkbox = page.getByRole("checkbox", { name: /I reviewed this file/ }),
    share = page.getByRole("button", {
      name: "Share reviewed document",
      exact: true,
    });
  await expect(share).toBeDisabled();
  await checkbox.check();
  await expect(share).toBeEnabled();
  await page
    .getByLabel("Owner-facing document title")
    .fill("Maple reviewed visit record version one");
  await expect(checkbox).not.toBeChecked();
  await expect(share).toBeDisabled();
  await checkbox.check();
  await share.click();
  await expect(
    page.getByText(/Maple reviewed visit record version one · Version 1/),
  ).toBeVisible();
  await page.goto("/portal/documents");
  await expect(page.getByText("Juniper Fictional")).toHaveCount(0);
  await page
    .getByRole("link", { name: /Maple reviewed visit record version one/ })
    .click();
  await expect(
    page.getByRole("link", { name: "Download shared document" }),
  ).toBeVisible();
  await page.reload();
  const link = page.getByRole("link", { name: "Download shared document" });
  const download = await page.request.get((await link.getAttribute("href"))!);
  expect(download.status()).toBe(200);
  expect(await download.body()).toEqual(bytes);
  await info.attach("retrieved-file.pdf", {
    body: await download.body(),
    contentType: "application/pdf",
  });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
});
