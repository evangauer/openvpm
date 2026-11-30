import { test, expect, type Page } from "@playwright/test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import postgres from "postgres";
test.skip(process.env.BOOKING_WORKFLOW_UI_E2E !== "1", "Requires an explicitly selected disposable synthetic local database/server");
async function seed() {
  const url = process.env.BOOKING_WORKFLOW_UI_DATABASE_URL;
  if (!url || !["localhost", "127.0.0.1"].includes(new URL(url).hostname)) throw Error("Disposable loopback database required");
  const db = postgres(url, { max: 1 });
  try {
    const practice = randomUUID(), doctor = randomUUID(), location = randomUUID(), secondLocation = randomUUID(), client = randomUUID(), maple = randomUUID(), juniper = randomUUID(), type = randomUUID();
    const email = `booking-${doctor}@example.invalid`, token = randomBytes(32).toString("hex"), hash = createHash("sha256").update(token).digest("hex");
    await db`insert into practices(id,name,timezone) values(${practice},'Synthetic booking workflow clinic','UTC')`;
    await db`insert into users(id,practice_id,name,email,password_hash,role,is_veterinarian,email_verified_at) select ${doctor},${practice},'Fictional Booking Vet',${email},password_hash,'admin',true,now() from users where email='admin@neighborhoodvet.example.com' and deleted_at is null`;
    await db`insert into locations(id,practice_id,name,is_primary) values(${location},${practice},'Fictional Main',true),(${secondLocation},${practice},'Fictional Second',false)`;
    await db`insert into clients(id,practice_id,first_name,last_name,access_token,portal_access_token_expires_at) values(${client},${practice},'Casey','Booking Fictional',${hash},now()+interval '30 minutes')`;
    await db`insert into patients(id,practice_id,client_id,name,species) values(${maple},${practice},${client},'Maple Booking','canine'),(${juniper},${practice},${client},'Juniper Booking','feline')`;
    await db`insert into appointment_types(id,practice_id,name,duration_minutes,requires_doctor) values(${type},${practice},'Fictional consultation',30,1)`;
    const config = { hours: Array(7).fill({ open: "08:00", close: "18:00" }), leadTimeMinutes: 0, bookingWindowDays: 30, bookableTypeIds: [type], intakeFieldKeys: ["currentMedications", "allergies"], requiredIntakeFieldKeys: ["allergies"] };
    await db`insert into booking_pages(practice_id,slug,published,config) values(${practice},${"booking-" + practice},true,${db.json(config)})`;
    return { practice, doctor, location, client, maple, juniper, type, email, ownerUrl: "/portal/access/" + token, date: new Date(Date.now() + 86400000).toISOString().slice(0, 10) };
  } finally { await db.end(); }
}
async function login(page: Page, email: string) {
  await page.addInitScript(() => { localStorage.setItem("openvpm.cookie-consent.v1", "essential"); sessionStorage.setItem("ovpm_verify_email_dismissed", "1"); });
  await page.goto("/login"); await page.getByLabel("Email").fill(email); await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(url => url.pathname === "/" || url.pathname === "/dashboard");
  await page.getByRole("button", { name: "I'll finish later", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "A platform truly built for your clinic." })).not.toBeVisible();
}
test("two-pet intake stays isolated while switching, pending and reviewing; staff confirmation returns to the owner", async ({ page }) => {
  const f = await seed();
  await login(page, f.email);
  await page.goto(f.ownerUrl); await page.getByRole("button", { name: "Continue securely" }).click();
  await page.waitForURL(url => !url.pathname.includes("/access/"));
  await page.goto("/portal/book");
  const medication = page.getByLabel("Current medications or supplements", { exact: true }), allergy = page.getByLabel("Known allergies or past reactions (required)", { exact: true }), reason = page.getByLabel("Anything we should know?", { exact: true });
  await page.getByLabel("Pet", { exact: true }).selectOption(f.maple);
  await medication.fill("Maple-only medicine"); await allergy.fill("Maple-only allergy"); await reason.fill("Maple-only concern");
  page.once("dialog", dialog => dialog.dismiss());
  await page.getByLabel("Pet", { exact: true }).selectOption(f.juniper);
  await expect(page.getByLabel("Pet", { exact: true })).toHaveValue(f.maple);
  await expect(medication).toHaveValue("Maple-only medicine"); await expect(allergy).toHaveValue("Maple-only allergy");
  page.once("dialog", dialog => dialog.accept());
  await page.getByLabel("Pet", { exact: true }).selectOption(f.juniper);
  await expect(medication).toHaveValue(""); await expect(allergy).toHaveValue(""); await expect(reason).toHaveValue("");
  await page.getByLabel("Pet", { exact: true }).selectOption(f.maple);
  await page.getByLabel("Clinic location", { exact: true }).selectOption(f.location);
  await page.getByLabel("Reason for visit", { exact: true }).selectOption(f.type);
  await page.getByLabel("Preferred date", { exact: true }).fill(f.date);
  await page.getByLabel("Preferred time", { exact: true }).fill("10:00");
  await medication.fill("Maple-only medicine"); await allergy.fill("Maple-only allergy"); await reason.fill("Maple-only concern");
  let release!: () => void, persisted!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), saved = new Promise<void>(resolve => { persisted = resolve; });
  const pattern = "**/api/trpc/portal.requestAppointment*";
  await page.route(pattern, async route => { const response = await route.fetch(); persisted(); await held; await route.fulfill({ response }); });
  await page.getByRole("button", { name: "Request appointment", exact: true }).click();
  await saved;
  try {
    for (const label of ["Pet", "Clinic location", "Reason for visit", "Preferred date", "Preferred time", "Anything we should know?", "Current medications or supplements", "Known allergies or past reactions (required)"]) await expect(page.getByLabel(label, { exact: true })).toBeDisabled();
  } finally { release(); }
  await expect(page.getByRole("heading", { name: "Request sent!" })).toBeVisible();
  await expect(page.getByText("Maple Booking", { exact: true })).toBeVisible();
  await expect(page.getByText(`${f.date} at 10:00`, { exact: true })).toBeVisible();
  await expect(page.getByText("Fictional Main", { exact: true })).toBeVisible();
  await page.unroute(pattern);
  await page.goto("/portal/book");
  await page.getByLabel("Pet", { exact: true }).selectOption(f.juniper);
  await page.getByLabel("Clinic location", { exact: true }).selectOption(f.location);
  await page.getByLabel("Reason for visit", { exact: true }).selectOption(f.type);
  await page.getByLabel("Preferred date", { exact: true }).fill(f.date);
  await page.getByLabel("Preferred time", { exact: true }).fill("11:00");
  await medication.fill("Juniper-only medicine"); await allergy.fill("Juniper-only allergy"); await reason.fill("Juniper-only concern");
  await page.getByRole("button", { name: "Request appointment", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Request sent!" })).toBeVisible();
  await page.getByRole("link", { name: "View your appointments" }).click(); await page.waitForURL("/portal/appointments"); await page.reload();
  await expect(page.getByText("Requested — awaiting confirmation", { exact: true })).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => innerWidth));
  const db = postgres(process.env.BOOKING_WORKFLOW_UI_DATABASE_URL!, { max: 1 });
  try {
    const rows = await db`select b.*,a.notes from booking_intake_submissions b join appointments a on a.id=b.appointment_id where b.practice_id=${f.practice} order by a.start_time`;
    expect(rows).toHaveLength(2);
    for (const [index, pet, name] of [[0, f.maple, "Maple"], [1, f.juniper, "Juniper"]] as const) {
      expect(rows[index]!.patient_id).toBe(pet);
      expect(JSON.stringify(rows[index]!.answers)).toContain(`${name}-only medicine`);
      expect(rows[index]!.notes).not.toContain(name === "Maple" ? "Juniper-only" : "Maple-only");
      await page.goto(`/encounters/${rows[index]!.appointment_id}`);
      await expect(page.getByRole("heading", { name: `${name} Booking`, exact: true })).toBeVisible();
      await expect(page.getByText("Requested — awaiting confirmation", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Check in", exact: true })).toHaveCount(0);
      const intake = page.getByRole("region", { name: "Previsit intake", exact: true });
      await expect(intake).toContainText(`${name}-only medicine`);
      await expect(intake).toContainText(`${name}-only concern`);
      await expect(intake.getByRole("button", { name: "Copy intake summary for Subjective" })).toHaveCount(0);
      await intake.getByRole("button", { name: "Mark intake reviewed" }).click();
      await expect(intake).toContainText("Reviewed by Fictional Booking Vet");
      await page.reload();
      await expect(intake.getByRole("button", { name: "Copy intake summary for Subjective" })).toBeVisible();
    }
    // Assign and confirm through the real schedule controls, recording Portal agreement.
    await page.goto("/schedule"); await page.getByRole("button", { name: "Next date range" }).click();
    await page.getByRole("button").filter({ hasText: "Maple Booking" }).last().click();
    await expect(page.getByRole("button", { name: "Confirm", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Edit appointment", exact: true }).click();
    await page.getByLabel("Doctor", { exact: true }).selectOption(f.doctor);
    const assigned = page.waitForResponse(response => response.url().includes("appointments.reschedule") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Save changes", exact: true }).click();
    expect((await assigned).ok()).toBe(true);
    await expect(page.getByRole("button", { name: "Save changes", exact: true })).toHaveCount(0);
    await page.getByRole("button").filter({ hasText: "Maple Booking" }).last().click();
    await expect(page.getByRole("button", { name: "Confirm", exact: true })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Check In", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await page.getByRole("radio", { name: /Portal/ }).check();
    const confirmed = page.waitForResponse(response => response.url().includes("appointments.updateStatus") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Record confirmation", exact: true }).click();
    expect((await confirmed).ok()).toBe(true);
    await expect(page.getByRole("button", { name: "Record confirmation", exact: true })).toHaveCount(0);
    await page.getByRole("button").filter({ hasText: "Maple Booking" }).last().click();
    await expect(page.getByRole("button", { name: "Check In", exact: true })).toBeEnabled();
    await page.goto("/portal/appointments"); await page.reload();
    await expect(page.getByText("Confirmed", { exact: true })).toHaveCount(1);
    await expect(page.getByText("Requested — awaiting confirmation", { exact: true })).toHaveCount(1);
    const [persisted] = await db`select status,doctor_id from appointments where id=${rows[0]!.appointment_id}`;
    expect(persisted).toMatchObject({ status: "confirmed", doctor_id: f.doctor });
    const [agreement] = await db`select channel,content from communications where practice_id=${f.practice} and direction='outbound'`;
    expect(agreement.channel).toBe("portal"); expect(agreement.content).toContain("agreed by portal");
    await page.goto(`/encounters/${rows[0]!.appointment_id}`); await page.reload();
    await expect(page.getByText("Confirmed", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Check in", exact: true })).toBeVisible();
    await page.goto("/schedule"); await page.getByRole("button", { name: "Next date range" }).click();
    await page.getByRole("button").filter({ hasText: "Juniper Booking" }).last().click();
    const cancellation = page.waitForResponse(response => response.url().includes("appointments.updateStatus") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    expect((await cancellation).ok()).toBe(true);
    await page.goto("/portal/appointments"); await page.reload();
    await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
    const [cancelled] = await db`select status from appointments where id=${rows[1]!.appointment_id}`;
    expect(cancelled.status).toBe("cancelled");
    // The clinician deliberately copies attributed history into a draft; review
    // neither verifies the owner's statements nor finalizes a clinical record.
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(`/encounters/${rows[0]!.appointment_id}`);
    await page.getByRole("button", { name: "Copy intake summary for Subjective" }).click();
    await expect(page.getByText("Copied. Review and paste into Subjective for this patient and visit.")).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    for (const text of ["Maple Booking", "authenticated household portal", "Reviewed by Fictional Booking Vet", "owner statements remain unverified", "Maple-only medicine", "Maple-only concern"]) expect(copied).toContain(text);
    expect(copied).not.toContain("Juniper-only");
    await page.getByRole("button", { name: "Check in", exact: true }).click();
    await page.getByRole("button", { name: "Start exam", exact: true }).click();
    await page.getByRole("link", { name: "Write SOAP note", exact: true }).first().click();
    const subjective = page.getByRole("textbox", { name: "SOAP note section", exact: true }).first();
    await subjective.fill(copied);
    await expect(page.getByText(/Draft saved/).first()).toBeVisible();
    await page.reload();
    await expect(subjective).toContainText("Maple-only medicine");
    const [note] = await db`select subjective,objective,finalized_at,patient_id from soap_notes where appointment_id=${rows[0]!.appointment_id} and deleted_at is null`;
    expect(note.patient_id).toBe(f.maple); expect(note.finalized_at).toBeNull(); expect(note.objective || "").toBe("");
    expect(note.subjective).toContain("authenticated household portal");
    const original = await db`select answers,owner_reason from booking_intake_submissions where appointment_id=${rows[0]!.appointment_id}`;
    expect(original[0]!.answers).toEqual(rows[0]!.answers); expect(original[0]!.owner_reason).toBe("Maple-only concern");
  } finally { await db.end(); }
});
