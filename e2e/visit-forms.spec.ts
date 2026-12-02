import { test, expect, type Browser, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import path from "node:path";

/**
 * Visit forms end to end in a browser: an admin builds and publishes a form,
 * an owner with no account answers it, the front desk files it to a new
 * client with their pets, and a booking page asks a custom intake form.
 *
 * Needs a seeded (`pnpm db:seed`) local database whose name starts with
 * `openvpm_visit_forms_e2e` and a server running against it:
 *
 *   VISIT_FORMS_E2E=1 VISIT_FORMS_E2E_DATABASE_URL=postgresql://…/openvpm_visit_forms_e2e \
 *   PLAYWRIGHT_BASE_URL=http://localhost:3000 pnpm exec playwright test -c e2e/playwright.visit-forms.config.ts
 */

const enabled = process.env.VISIT_FORMS_E2E === "1";
const databaseUrl = process.env.VISIT_FORMS_E2E_DATABASE_URL;
test.skip(!enabled, "Requires an explicitly selected disposable local clinic database");
test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);
const line = String(Date.now() % 10_000).padStart(4, "0");
const owner = {
  first: "Dana",
  last: `Rivera${run}`,
  phone: `518555${line}`,
  shownPhone: `(518) 555-${line}`,
  email: `dana.${run}@example.invalid`,
};
let sql: any;
let newClientFormId = "";
/** A real 1×1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
let linkId = "";
const require = createRequire(path.resolve("packages/db/package.json"));

async function login(page: Page, email: string) {
  await page.addInitScript(() => {
    localStorage.setItem("openvpm.cookie-consent.v1", "essential");
    sessionStorage.setItem("ovpm_verify_email_dismissed", "1");
  });
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => url.pathname !== "/login");
}

async function ownerPage(browser: Browser) {
  const context = await browser.newContext();
  return context.newPage();
}

test.beforeAll(async () => {
  if (!enabled) return;
  const url = new URL(databaseUrl!);
  const base = new URL(process.env.PLAYWRIGHT_BASE_URL!);
  if (
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !["localhost", "127.0.0.1"].includes(base.hostname) ||
    !url.pathname.startsWith("/openvpm_visit_forms_e2e")
  )
    throw new Error("Use a disposable local openvpm_visit_forms_e2e database and a local server");
  sql = require("postgres")(databaseUrl, { max: 1 });
});

test.afterAll(async () => {
  await sql?.end();
});

test("an admin builds a form from a starter and publishes it", async ({ page }) => {
  await login(page, "admin@neighborhoodvet.example.com");
  await page.goto("/forms");
  await expect(page.getByRole("heading", { name: "Forms", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "New form" }).click();
  await page.getByRole("button", { name: /New client and pet/ }).click();
  await page.waitForURL(/\/forms\/[0-9a-f-]{36}$/);
  newClientFormId = page.url().split("/forms/")[1]!;

  await page.getByLabel("Title owners see").fill(`Welcome, new friends ${run}`);
  // Add a question that's only asked after a "Yes".
  const visit = page.getByRole("region", { name: "Section Your visit" });
  await visit.getByRole("button", { name: "Add question" }).click();
  await visit.getByLabel("Question", { exact: true }).last().fill("Is your pet nervous at the vet?");
  await visit.getByLabel("Answer", { exact: true }).last().selectOption("yesno");
  await visit.getByRole("button", { name: "Add question" }).click();
  await visit.getByLabel("Question", { exact: true }).last().fill("What helps them feel calm?");
  await visit.getByLabel("Ask", { exact: true }).last().selectOption({ label: "only when “Is your pet nervous at the vet?” is" });

  // The preview runs the same page owners see.
  const preview = page.getByRole("complementary", { name: "Preview" });
  await expect(preview.getByRole("heading", { name: `Welcome, new friends ${run}` })).toBeVisible();
  await expect(preview.getByText("What helps them feel calm?")).toHaveCount(0);
  await preview.getByText("Yes", { exact: true }).last().click();
  await expect(preview.getByText("What helps them feel calm?")).toBeVisible();

  await page.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByText("Form published")).toBeVisible();
  const link = await page.getByTestId("form-link").textContent();
  expect(link).toMatch(/\/f\/new-client-and-pet-[a-z0-9]{10}$/);
  linkId = link!.split("/f/")[1]!;
  await expect(page.getByLabel("Embed code")).toHaveValue(new RegExp(`/f/${linkId}\\?embed=1`));
  await expect(page.getByLabel("QR code for the form")).toBeVisible();
});

test("the form page can be embedded, unlike the rest of the app", async ({ request }) => {
  const form = await request.get(`/f/${linkId}?embed=1`);
  expect(form.status()).toBe(200);
  expect(form.headers()["x-frame-options"]).toBeUndefined();
  expect(form.headers()["content-security-policy"]).toContain("frame-ancestors *");
  const login = await request.get("/login");
  expect(login.headers()["x-frame-options"]).toBe("DENY");
  expect(login.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
});

test("an owner with no account answers the form", async ({ browser }) => {
  const page = await ownerPage(browser);
  await page.goto(`/f/${linkId}`);
  await expect(page.getByRole("heading", { name: `Welcome, new friends ${run}` })).toBeVisible();

  // Sending too early shows what's missing, beside each question.
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Check the highlighted answers.")).toBeVisible();
  await expect(page.getByText("This is required.").first()).toBeVisible();

  await page.getByLabel("First name").fill(owner.first);
  await page.getByLabel("Last name").fill(owner.last);
  await page.getByLabel("Mobile phone").fill(owner.phone);
  await expect(page.getByLabel("Mobile phone")).toHaveValue(owner.shownPhone);
  await page.getByLabel("Email").fill(owner.email);

  const pets = page.getByRole("region", { name: "Your pets" });
  await pets.getByLabel("Pet's name").fill("Biscuit");
  await pets.getByLabel("Species").selectOption({ label: "Dog" });
  await pets.getByLabel("Sex").selectOption({ label: "Male, neutered" });
  await pets.getByLabel(/Date of birth/).fill("06012019");
  await expect(pets.getByLabel(/Date of birth/)).toHaveValue("06/01/2019");
  await pets.getByLabel(/Approximate weight/).fill("44");
  // Records from the previous clinic, attached as a photo.
  await pets.getByRole("radiogroup", { name: /seen another veterinarian/ }).first().getByText("Yes").click();
  await pets.locator('input[type="file"]').first().setInputFiles({ name: "rabies-certificate.png", mimeType: "image/png", buffer: PNG });
  await expect(pets.getByText("rabies-certificate.png")).toBeVisible();
  await pets.getByRole("button", { name: "Add another pet" }).click();
  await pets.getByLabel("Pet's name").nth(1).fill("Miso");
  await pets.getByLabel("Species").nth(1).selectOption({ label: "Cat" });

  await page.getByLabel("What brings you in?").fill("Annual exam for both");
  await page.getByText("Yes", { exact: true }).last().click();
  await page.getByLabel("What helps them feel calm?").fill("Treats and a towel");
  // Sends faster than a person can read the form are treated as scripts:
  // thanked, and never saved. Fill at human speed.
  await page.waitForTimeout(3_000);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("status")).toContainText("Thank you");
  await page.context().close();
  const saved = await sql`
    select status, contact->>'lastName' as last_name from form_submissions
    where contact->>'lastName' = ${owner.last}`;
  expect(saved).toEqual([{ status: "new", last_name: owner.last }]);
});

test("the front desk files the answers to a new client with both pets", async ({ page }) => {
  await login(page, "morgan.bailey@neighborhoodvet.example.com");
  await page.goto("/forms");
  await page.getByRole("link", { name: new RegExp(`${owner.first} ${owner.last}`) }).click();
  await expect(page.getByRole("heading", { name: new RegExp(`${owner.first} ${owner.last}`) })).toBeVisible();
  await expect(page.getByText("Treats and a towel")).toBeVisible();
  await expect(page.getByRole("region", { name: "Attachments" }).getByText("rabies-certificate.png")).toBeVisible();
  await expect(page.getByText("Male, neutered")).toBeVisible();

  await expect(page.getByLabel(`New client: ${owner.first} ${owner.last}`)).toBeChecked();
  await expect(page.getByLabel(/Biscuit/)).toHaveValue("new");
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.waitForURL(/\/clients\/[0-9a-f-]{36}$/);
  await expect(page.getByText("Biscuit").first()).toBeVisible();
  await expect(page.getByText("Miso").first()).toBeVisible();

  const [client] = await sql`select id, phone, email from clients where last_name = ${owner.last}`;
  expect(client).toMatchObject({ phone: owner.shownPhone, email: owner.email });
  const pets = await sql`
    select p.name, p.species, p.sex, p.dob::text, w.weight_kg::float as weight
    from patients p left join patient_weights w on w.patient_id = p.id
    where p.client_id = ${client.id} order by p.name`;
  expect(pets).toEqual([
    { name: "Biscuit", species: "canine", sex: "male_neutered", dob: "2019-06-01", weight: 19.958 },
    { name: "Miso", species: "feline", sex: null, dob: null, weight: null },
  ]);
  // The attached record is now one of Biscuit's documents.
  const documents = await sql`
    select f.file_name, f.storage_status, f.source from files f join patients p on p.id = f.patient_id
    where p.client_id = ${client.id} and p.name = 'Biscuit'`;
  expect(documents).toEqual([{ file_name: "rabies-certificate.png", storage_status: "available", source: "owner_form" }]);
});

test("a booking page asks the clinic's own intake form", async ({ page, browser }) => {
  await login(page, "admin@neighborhoodvet.example.com");
  await page.goto("/forms");
  await page.getByRole("button", { name: "New form" }).click();
  await page.getByRole("button", { name: /Previsit intake/ }).click();
  await page.waitForURL(/\/forms\/[0-9a-f-]{36}$/);
  await page.getByLabel("Name (only your team sees this)").fill(`Surgery intake ${run}`);
  const section = page.getByRole("region", { name: "Section Before the visit" });
  await section.getByRole("button", { name: "Add question" }).click();
  await section.getByLabel("Question", { exact: true }).last().fill("Has your pet fasted since midnight?");
  await section.getByLabel("Answer", { exact: true }).last().selectOption("yesno");
  await section.getByText("Required").last().click();
  await page.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByText("Form published")).toBeVisible();

  await page.goto("/settings?tab=booking");
  const slug = `forms-e2e-${run}`;
  await page.getByLabel("Your appointment request link").fill(slug);
  await page.getByRole("checkbox", { name: /^Dental/ }).check();
  await page.getByLabel("A booking form from Forms").check();
  await page.getByLabel("Booking form", { exact: true }).selectOption({ label: `Surgery intake ${run}` });
  // "Save changes" when an earlier run already published the page.
  await page.getByRole("button", { name: /^(Publish page|Save changes)$/ }).click();
  await expect(page.getByText("Appointment request page published")).toBeVisible();
  const [bookingPage] = await sql`select config from booking_pages where slug = ${slug}`;
  expect(bookingPage.config.intakeFormId).toBeTruthy();

  const ownerTab = await ownerPage(browser);
  await ownerTab.goto(`/book/${slug}`);
  await expect(ownerTab.getByText("Has your pet fasted since midnight?")).toBeVisible();
  await ownerTab.getByLabel("What do you need?").selectOption({ label: "Dental (45 min)" });
  // A weekday a few days out, inside the default request hours.
  const day = new Date(Date.now() + 3 * 86_400_000);
  while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
  await ownerTab.getByLabel("Pick a day").fill(day.toISOString().slice(0, 10));
  await ownerTab.locator('input[type="radio"][value*=":"]').first().check({ force: true });
  await ownerTab.getByLabel("First name").fill("Lee");
  await ownerTab.getByLabel("Last name").fill(`Park${run}`);
  await ownerTab.getByLabel("Email", { exact: true }).fill(`lee.${run}@example.invalid`);
  await ownerTab.getByLabel("Pet's name").fill("Pepper");
  await ownerTab.getByLabel("What's this visit about?").fill("Dental cleaning");
  await ownerTab.getByLabel("Current signs or symptoms").fill("Bad breath");
  await ownerTab.getByRole("button", { name: /^Request/ }).click();
  await expect(ownerTab.getByText("Choose yes or no.")).toBeVisible();
  await ownerTab.getByText("Yes", { exact: true }).click();
  await ownerTab.getByRole("button", { name: /^Request/ }).click();
  await expect(ownerTab.getByText("Request sent!")).toBeVisible();
  await ownerTab.context().close();

  const [appointment] = await sql`
    select a.id, a.notes from appointments a join clients c on c.id = a.client_id
    where c.last_name = ${`Park${run}`}`;
  expect(appointment.notes).toContain("Current signs: Bad breath");
  expect(appointment.notes).toContain("Has your pet fasted since midnight?: Yes");
  const [submission] = await sql`
    select status, source, form_name from form_submissions where appointment_id = ${appointment.id}`;
  expect(submission).toEqual({ status: "filed", source: "booking", form_name: `Surgery intake ${run}` });
});

test("a paper copy is printed, photographed, checked and filed", async ({ page }) => {
  await login(page, "admin@neighborhoodvet.example.com");
  await page.goto(`/print/forms/${newClientFormId}`);
  await expect(page.getByRole("heading", { name: `Welcome, new friends ${run}` })).toBeVisible();
  await expect(page.getByText("Pet 2")).toBeVisible();
  await expect(page.getByRole("button", { name: "Print" })).toBeVisible();

  await page.goto("/forms");
  await page.getByRole("button", { name: "Add a paper form" }).click();
  await page.getByLabel("Which form is it?").selectOption({ label: "New client and pet" });
  await page.getByLabel("Photo or scan of the paper form").setInputFiles({ name: "IMG_0412.png", mimeType: "image/png", buffer: PNG });
  // No AI provider in this environment: staff type the answers beside the scan.
  await page.getByRole("button", { name: /^(Continue|Read the page)$/ }).click();
  await page.waitForURL(/\/forms\/paper\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("img", { name: "Scan: IMG_0412.png" })).toBeVisible();
  const answers = page.getByRole("region", { name: "Answers" });
  await answers.getByLabel("First name").fill("Pat");
  await answers.getByLabel("Last name").fill(`Paper${run}`);
  await answers.getByLabel("Mobile phone").fill(`518556${line}`);
  await answers.getByLabel("Pet's name").fill("Olive");
  await answers.getByLabel("Species").selectOption({ label: "Cat" });
  await answers.getByRole("button", { name: "Save to inbox" }).click();
  await page.waitForURL(/\/forms\/submissions\/[0-9a-f-]{36}$/);
  await expect(page.getByText(/paper copy added/)).toBeVisible();
  await expect(page.getByRole("link", { name: /Paper copy/ })).toBeVisible();
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.waitForURL(/\/clients\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { name: "Forms" })).toBeVisible();

  const [scan] = await sql`
    select f.source, f.file_name from files f join patients p on p.id = f.patient_id
    join clients c on c.id = p.client_id where c.last_name = ${`Paper${run}`}`;
  expect(scan).toEqual({ source: "paper_form", file_name: "IMG_0412.png" });
});
