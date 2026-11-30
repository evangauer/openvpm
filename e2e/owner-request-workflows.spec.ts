import { test, expect, type Page } from "@playwright/test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import postgres from "postgres";
test.skip(
  process.env.OWNER_REQUEST_UI_E2E !== "1",
  "Requires the explicitly selected disposable synthetic database/server",
);

async function login(page: Page, email: string) {
  await page.addInitScript(() => {
    localStorage.setItem("openvpm.cookie-consent.v1", "essential");
    sessionStorage.setItem("ovpm_verify_email_dismissed", "1");
  });
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill("password123");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((u) => ["/", "/dashboard"].includes(u.pathname));
  await page.goto("/inbox");
  await page.getByRole("tab", { name: "Owner requests", exact: true }).click();
}
async function hold(page: Page, routeName: string, lose = false) {
  let release!: () => void, saved!: () => void;
  const gate = new Promise<void>((r) => (release = r)),
    persisted = new Promise<void>((r) => (saved = r));
  const pattern = `**/api/trpc/${routeName}*`;
  await page.route(pattern, async (route) => {
    const response = await route.fetch();
    saved();
    await gate;
    if (lose) {
      lose = false;
      await route.abort("failed");
    } else await route.fulfill({ response });
  });
  return { release, persisted, remove: () => page.unroute(pattern) };
}

test("two-pet appointment and clinician refill requests persist owner → staff → owner with safe drafts and retries", async ({
  page,
  browser,
  baseURL,
}) => {
  const url = process.env.OWNER_REQUEST_UI_DATABASE_URL;
  if (
    !url ||
    !["localhost", "127.0.0.1"].includes(new URL(url).hostname) ||
    !/^\/openvpm_workflow_e2e_[a-z0-9]+$/.test(new URL(url).pathname)
  )
    throw Error("Disposable workflow database required");
  const db = postgres(url, { max: 1 });
  const desk = await browser.newPage({
    baseURL,
    viewport: page.viewportSize()!,
    timezoneId: "UTC",
  });
  const vet = await browser.newPage({
    baseURL,
    viewport: page.viewportSize()!,
    timezoneId: "UTC",
  });
  try {
    const practice = randomUUID(),
      location = randomUUID(),
      clinician = randomUUID(),
      receptionist = randomUUID(),
      client = randomUUID(),
      otherClient = randomUUID(),
      maple = randomUUID(),
      juniper = randomUUID(),
      otherPet = randomUUID(),
      mapleVisit = randomUUID(),
      juniperVisit = randomUUID(),
      type = randomUUID();
    const doctorEmail = `request-vet-${clinician}@example.invalid`,
      deskEmail = `request-desk-${receptionist}@example.invalid`,
      token = randomBytes(32).toString("hex");
    const date = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10),
      movedDate = new Date(Date.now() + 8 * 86400000)
        .toISOString()
        .slice(0, 10);
    await db`insert into practices(id,name,timezone) values(${practice},'Fictional Owner Request Clinic','UTC')`;
    for (const [id, email, role, name] of [
      [clinician, doctorEmail, "veterinarian", "Fictional Reviewing Vet"],
      [receptionist, deskEmail, "front_desk", "Fictional Scheduling Staff"],
    ])
      await db`insert into users(id,practice_id,name,email,password_hash,role,is_veterinarian,email_verified_at) select ${id},${practice},${name},${email},password_hash,${role}::user_role,${role === "veterinarian"},now() from users where email='admin@neighborhoodvet.example.com' and deleted_at is null`;
    await db`insert into locations(id,practice_id,name,is_primary) values(${location},${practice},'Fictional Main',true)`;
    await db`insert into clients(id,practice_id,first_name,last_name,access_token,portal_access_token_expires_at) values(${client},${practice},'Casey','Request Fictional',${createHash("sha256").update(token).digest("hex")},now()+interval '30 minutes'),(${otherClient},${practice},'Other','Household',null,null)`;
    for (const [id, household, name, species] of [
      [maple, client, "Maple Requests", "canine"],
      [juniper, client, "Juniper Requests", "feline"],
      [otherPet, otherClient, "Private Other Pet", "canine"],
    ])
      await db`insert into patients(id,practice_id,client_id,name,species) values(${id},${practice},${household},${name},${species})`;
    await db`insert into appointment_types(id,practice_id,name,duration_minutes,requires_doctor) values(${type},${practice},'Fictional consultation',30,1)`;
    for (const [id, pet, time] of [
      [mapleVisit, maple, "10:00"],
      [juniperVisit, juniper, "11:00"],
    ])
      await db`insert into appointments(id,practice_id,patient_id,client_id,doctor_id,location_id,type_id,status,start_time,end_time) values(${id},${practice},${pet},${client},${clinician},${location},${type},'confirmed',${date + "T" + time + ":00Z"},${date + "T" + time.slice(0, 2) + ":30:00Z"})`;
    const rxMaple = randomUUID(),
      rxJuniper = randomUUID(),
      productMaple = randomUUID(),
      productJuniper = randomUUID();
    for (const [rx, pet, product] of [
      [rxMaple, maple, productMaple],
      [rxJuniper, juniper, productJuniper],
    ]) {
      await db`insert into products(id,practice_id,location_id,name,unit_price,stock_quantity,inventory_tracked) values(${product},${practice},${location},'Fictional Existing Medicine',12,20,true)`;
      await db`insert into prescriptions(id,practice_id,patient_id,medication_name,dosage,frequency,product_id,quantity,refills_remaining,prescribed_by,start_date,status) values(${rx},${practice},${pet},'Fictional Existing Medicine','Existing clinician directions','Existing clinician directions',${product},2,2,${clinician},'2026-01-01','active')`;
      await db`insert into prescription_events(practice_id,prescription_id,patient_id,product_id,quantity,event_type,status_after,refills_after,actor_id,actor_name) values(${practice},${rx},${pet},${product},2,'created','active',2,${clinician},'Fictional Reviewing Vet')`;
    }
    await page.goto(`/portal/access/${token}`);
    await page.getByRole("button", { name: "Continue securely" }).click();
    await page.waitForURL("/portal");
    await login(desk, deskEmail);
    await login(vet, doctorEmail);
    await page.goto("/portal/appointments");
    const mapleCard = page.getByRole("article", {
      name: "Maple Requests appointment",
      exact: true,
    });
    await mapleCard
      .getByRole("button", { name: "Request change or cancellation" })
      .click();
    const form = page.getByRole("form", { name: "Request for Maple Requests" });
    await form.getByLabel("Preferred date", { exact: true }).fill(movedDate);
    await form.getByLabel("Preferred time", { exact: true }).fill("14:00");
    await form
      .getByRole("textbox", { name: "Reason", exact: true })
      .fill("Maple family requests a later visit.");
    const submit = await hold(page, "portal.submitOwnerRequest", true);
    await form.getByRole("button", { name: "Submit request" }).click();
    await submit.persisted;
    try {
      await expect(form.getByRole("combobox", { name: "Request type", exact: true })).toBeDisabled();
      for (const label of [
        "Preferred date",
        "Preferred time",
        "Reason",
      ])
        await expect(form.getByRole("textbox", { name: label, exact: true })).toBeDisabled();
    } finally {
      submit.release();
    }
    await expect(form.getByRole("alert")).toBeVisible();
    await form.getByRole("button", { name: "Submit request" }).click();
    await expect(
      page.getByText("Request saved for Maple Requests.", { exact: false }),
    ).toBeVisible();
    await submit.remove();
    const [pending] =
      await db`select count(*)::int n from owner_requests where practice_id=${practice} and appointment_id=${mapleVisit}`;
    expect(pending.n).toBe(1);
    const [unchanged] =
      await db`select status,start_time from appointments where id=${mapleVisit}`;
    expect(unchanged.status).toBe("confirmed");
    expect(new Date(unchanged.start_time).toISOString()).toBe(
      `${date}T10:00:00.000Z`,
    );
    await desk.reload();
    await desk
      .getByRole("tab", { name: "Owner requests", exact: true })
      .click();
    const review = desk.getByRole("article", {
      name: "Maple Requests reschedule request",
    });
    await review
      .getByRole("textbox", { name: "Decision note (visible to owner)", exact: true })
      .fill("Reviewed availability and retained the assigned veterinarian.");
    desk.once("dialog", (d) => d.dismiss());
    await desk.getByRole("tab", { name: "Messages", exact: true }).click();
    await expect(review).toBeVisible();
    desk.once("dialog", (d) => d.dismiss());
    await desk
      .getByRole("combobox", { name: "Request status", exact: true })
      .selectOption("accepted");
    await expect(
      desk.getByRole("combobox", { name: "Request status", exact: true }),
    ).toHaveValue("pending");
    const refreshed = await hold(desk, "ownerRequests.list");
    const approval = await hold(desk, "appointments.reschedule");
    desk.once("dialog", (d) => d.accept());
    await review.getByRole("button", { name: "Approve time change" }).click();
    await approval.persisted;
    try {
      await expect(
        review.getByRole("textbox", { name: "Decision note (visible to owner)", exact: true }),
      ).toBeDisabled();
      await expect(
        review.getByLabel("Clinic-reviewed time (UTC)"),
      ).toBeDisabled();
    } finally {
      approval.release();
    }
    await refreshed.persisted;
    try {
      await expect(review.getByRole("textbox", { name: "Decision note (visible to owner)", exact: true })).toBeDisabled();
    } finally { refreshed.release(); }
    await expect(review).toHaveCount(0);
    await refreshed.remove();
    await approval.remove();
    await page.reload();
    await expect(mapleCard).toContainText("Requested — awaiting confirmation");
    await expect(
      page.getByText(
        "Clinic decision: Reviewed availability and retained the assigned veterinarian.",
      ),
    ).toBeVisible();
    const [moved] =
      await db`select status,start_time from appointments where id=${mapleVisit}`;
    expect(moved.status).toBe("scheduled");
    expect(new Date(moved.start_time).toISOString()).toBe(
      `${movedDate}T14:00:00.000Z`,
    );
    // Staff explicitly reconfirms the changed appointment using the existing
    // Schedule agreement control; approval alone must not confirm it.
    await desk.goto("/schedule");
    await desk.getByRole("button", { name: "Day", exact: true }).click();
    for (let i = 0; i < 8; i++)
      await desk.getByRole("button", { name: "Next date range" }).click();
    await desk
      .getByRole("button")
      .filter({ hasText: "Maple Requests" })
      .last()
      .click();
    await desk.getByRole("button", { name: "Confirm", exact: true }).click();
    await desk.getByRole("radio", { name: /Portal/ }).check();
    await desk
      .getByRole("button", { name: "Record confirmation", exact: true })
      .click();
    await expect(
      desk.getByRole("button", { name: "Record confirmation", exact: true }),
    ).toHaveCount(0);
    await page.reload();
    await expect(mapleCard).toContainText("Confirmed");
    await expect(
      page.getByText(
        "The changed appointment is awaiting clinic confirmation.",
      ),
    ).toHaveCount(0);

    const juniperCard = page.getByRole("article", {
      name: "Juniper Requests appointment",
      exact: true,
    });
    async function requestCancellation(reason: string) {
      await juniperCard
        .getByRole("button", { name: "Request change or cancellation" })
        .click();
      const f = page.getByRole("form", {
        name: "Request for Juniper Requests",
      });
      await f.getByLabel("Request type").selectOption("cancel");
      await f.getByRole("textbox", { name: "Reason", exact: true }).fill(reason);
      await f.getByRole("button", { name: "Submit request" }).click();
      await expect(f).toHaveCount(0);
    }
    await requestCancellation("Juniper family asks to cancel.");
    await desk.goto("/inbox");
    await desk.getByRole("tab", { name: "Owner requests" }).click();
    const cancel = desk.getByRole("article", {
      name: "Juniper Requests cancel request",
    });
    await cancel
      .getByRole("textbox", { name: "Decision note (visible to owner)", exact: true })
      .fill("Please call to discuss another visit before cancellation.");
    await cancel
      .getByRole("button", { name: "Decline with explanation" })
      .click();
    await expect(cancel).toHaveCount(0);
    await page.reload();
    await expect(juniperCard).toContainText("Confirmed");
    await expect(
      page.getByText(
        "Clinic decision: Please call to discuss another visit before cancellation.",
      ),
    ).toBeVisible();
    await requestCancellation(
      "Juniper cancellation confirmed with the family.",
    );
    await desk.reload();
    await desk.getByRole("tab", { name: "Owner requests" }).click();
    desk.once("dialog", (d) => d.accept());
    await cancel.getByRole("button", { name: "Approve cancellation" }).click();
    await expect(cancel).toHaveCount(0);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Cancelled upcoming appointments" }),
    ).toBeVisible();
    await expect(mapleCard).toContainText("Confirmed");

    await page.goto(`/portal/pets/${juniper}`);
    await page.getByRole("tab", { name: /^Prescriptions/ }).click();
    await page
      .getByRole("button", { name: "Request refill", exact: true })
      .click();
    const refillForm = page.getByRole("form", {
      name: "Request for Juniper Requests",
    });
    await refillForm
      .getByRole("textbox", { name: "Reason", exact: true })
      .fill("Juniper-only refill review request.");
    page.once("dialog", (d) => d.dismiss());
    await page.getByRole("tab", { name: /^Vaccinations/ }).click();
    await expect(refillForm.getByRole("textbox", { name: "Reason", exact: true })).toHaveValue(
      "Juniper-only refill review request.",
    );
    await refillForm.getByRole("button", { name: "Submit request" }).click();
    await expect(refillForm).toHaveCount(0);
    await desk.reload();
    await desk.getByRole("tab", { name: "Owner requests" }).click();
    const deskRefill = desk.getByRole("article", {
      name: "Juniper Requests refill request",
    });
    await expect(deskRefill).toContainText(
      "Requires veterinarian or administrator review.",
    );
    await expect(deskRefill.getByRole("button")).toHaveCount(0);
    await vet.reload();
    await vet.getByRole("tab", { name: "Owner requests" }).click();
    const vetRefill = vet.getByRole("article", {
      name: "Juniper Requests refill request",
    });
    await vetRefill
      .getByRole("textbox", { name: "Decision note (visible to owner)", exact: true })
      .fill(
        "Reviewed the existing prescription and refill eligibility for Juniper.",
      );
    const dispense = await hold(vet, "records.recordPrescriptionRefill", true);
    vet.once("dialog", (d) => d.accept());
    await vetRefill
      .getByRole("button", { name: "Record reviewed refill" })
      .click();
    await dispense.persisted;
    try {
      await expect(
        vetRefill.getByRole("textbox", { name: "Decision note (visible to owner)", exact: true }),
      ).toBeDisabled();
    } finally {
      dispense.release();
    }
    // A lost response refetches the actual decision. Accepted records leave
    // the pending queue and cannot dispense again through a retry button.
    await expect(vetRefill).toHaveCount(0);
    await dispense.remove();
    await page.reload();
    await page.getByRole("tab", { name: /^Prescriptions/ }).click();
    await expect(
      page.getByText(
        "Clinic decision: Reviewed the existing prescription and refill eligibility for Juniper.",
      ),
    ).toBeVisible();
    const [rx] =
        await db`select refills_remaining from prescriptions where id=${rxJuniper}`,
      [stock] =
        await db`select stock_quantity from products where id=${productJuniper}`,
      [events] =
        await db`select count(*)::int n from prescription_events where prescription_id=${rxJuniper} and event_type='refill_dispensed'`;
    expect(rx.refills_remaining).toBe(1);
    expect(Number(stock.stock_quantity)).toBe(18);
    expect(events.n).toBe(1);
    const [otherRx] =
        await db`select refills_remaining from prescriptions where id=${rxMaple}`,
      [otherStock] =
        await db`select stock_quantity from products where id=${productMaple}`;
    expect(otherRx.refills_remaining).toBe(2);
    expect(Number(otherStock.stock_quantity)).toBe(20);
    // A declined refill records a clinician decision without dispensing.
    await page.goto(`/portal/pets/${maple}`);
    await page.getByRole("tab", { name: /^Prescriptions/ }).click();
    await page.getByRole("button", { name: "Request refill", exact: true }).click();
    const mapleRefill = page.getByRole("form", { name: "Request for Maple Requests" });
    await mapleRefill.getByRole("textbox", { name: "Reason", exact: true }).fill("Please review Maple's separate medication.");
    await mapleRefill.getByRole("button", { name: "Submit request" }).click();
    await expect(mapleRefill).toHaveCount(0);
    await vet.reload(); await vet.getByRole("tab", { name: "Owner requests" }).click();
    const declinedRefill = vet.getByRole("article", { name: "Maple Requests refill request" });
    await declinedRefill.getByRole("textbox", { name: "Decision note (visible to owner)", exact: true }).fill("Arrange a clinical review before another refill.");
    await declinedRefill.getByRole("button", { name: "Decline with explanation" }).click();
    await expect(declinedRefill).toHaveCount(0);
    await page.reload(); await page.getByRole("tab", { name: /^Prescriptions/ }).click();
    await expect(page.getByText("Clinic decision: Arrange a clinical review before another refill.")).toBeVisible();
    const [notDispensed] = await db`select stock_quantity from products where id=${productMaple}`;
    expect(Number(notDispensed.stock_quantity)).toBe(20);
    // Change only this disposable fixture to exercise current eligibility.
    await db`update prescriptions set refills_remaining=0 where id=${rxMaple}`;
    await page.reload(); await page.getByRole("tab", { name: /^Prescriptions/ }).click();
    await expect(page.getByRole("button", { name: "Request refill", exact: true })).toBeDisabled();
    await expect(page.getByText("No remaining refills. Contact the clinic for review.")).toBeVisible();
    await db`update prescriptions set end_date='2020-01-01' where id=${rxMaple}`;
    await page.reload(); await page.getByRole("tab", { name: /^Prescriptions/ }).click();
    await expect(page.getByRole("button", { name: "Request refill", exact: true })).toHaveCount(0);
    // A stale appointment decision stays pending until staff explains it.
    await page.goto("/portal/appointments");
    await mapleCard.getByRole("button", { name: "Request change or cancellation" }).click();
    await form.getByRole("combobox", { name: "Request type", exact: true }).selectOption("cancel");
    await form.getByRole("textbox", { name: "Reason", exact: true }).fill("Please review this later cancellation request.");
    await form.getByRole("button", { name: "Submit request" }).click(); await expect(form).toHaveCount(0);
    await db`update appointments set start_time=start_time+interval '1 hour',end_time=end_time+interval '1 hour',updated_at=now() where id=${mapleVisit}`;
    await desk.goto("/inbox"); await desk.getByRole("tab", { name: "Owner requests" }).click();
    const stale = desk.getByRole("article", { name: "Maple Requests cancel request" });
    desk.once("dialog", d => d.accept()); await stale.getByRole("button", { name: "Approve cancellation" }).click();
    await expect(stale.getByRole("alert")).toContainText(/changed/i);
    await stale.getByRole("textbox", { name: "Decision note (visible to owner)", exact: true }).fill("The visit changed; please review its updated time.");
    await stale.getByRole("button", { name: "Decline with explanation" }).click(); await expect(stale).toHaveCount(0);
    await page.reload(); await expect(mapleCard).toContainText("Confirmed");
    await expect(page.getByText("Clinic decision: The visit changed; please review its updated time.")).toBeVisible();
    await db`update appointments set start_time=now()+interval '1 hour',end_time=now()+interval '90 minutes' where id=${mapleVisit}`;
    await page.reload();
    await expect(mapleCard.getByRole("button", { name: "Request change or cancellation" })).toBeDisabled();
    await expect(mapleCard).toContainText("Online change requests close 24 hours");
    const [outreach] = await db`select count(*)::int n from communications where practice_id=${practice} and channel in ('email','sms')`;
    expect(outreach.n).toBe(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.goto(`/portal/pets/${otherPet}`);
    await expect(
      page.getByText("Private Other Pet", { exact: false }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Request refill" }),
    ).toHaveCount(0);
  } finally {
    await desk.close();
    await vet.close();
    await db.end();
  }
});
