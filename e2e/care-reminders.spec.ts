import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
test.skip(
  process.env.CARE_REMINDER_UI_E2E !== "1",
  "Requires explicit disposable loopback database/server without outbound credentials",
);
test("two-pet task edit, assignment, snooze and local-only outreach recover across navigation and response loss", async ({
  page,
}, testInfo) => {
  const url = process.env.CARE_REMINDER_UI_DATABASE_URL;
  if (
    !url ||
    !["localhost", "127.0.0.1"].includes(new URL(url).hostname) ||
    !/^\/openvpm_workflow_e2e_[a-z0-9]+$/.test(new URL(url).pathname) ||
    process.env.CARE_REMINDER_CONSOLE_ONLY !== "1"
  )
    throw Error(
      "Explicit disposable DB and verified credential-free server required",
    );
  const db = postgres(url, { max: 1 });
  try {
    const practice = randomUUID(),
      user = randomUUID(),
      desk = randomUUID(),
      client = randomUUID(),
      maple = randomUUID(),
      juniper = randomUUID();
    const email = `reminder-${user}@example.invalid`,
      offset = new Date().getUTCHours() - 12,
      timezone = `Etc/GMT${offset >= 0 ? "+" : ""}${offset}`;
    await db`insert into practices(id,name,timezone) values(${practice},'Fictional Reminder Clinic',${timezone})`;
    await db`insert into users(id,practice_id,name,email,password_hash,role,email_verified_at) select ${user},${practice},'Fictional Reminder Admin',${email},password_hash,'admin',now() from users where email='admin@neighborhoodvet.example.com' and deleted_at is null`;
    await db`insert into users(id,practice_id,name,email,password_hash,role) select ${desk},${practice},'Fictional Desk',${`desk-${desk}@example.invalid`},password_hash,'front_desk' from users where id=${user}`;
    await db`insert into clients(id,practice_id,first_name,last_name) values(${client},${practice},'Casey','Reminder Fictional')`;
    await db`insert into patients(id,practice_id,client_id,name,species) values(${maple},${practice},${client},'Maple Reminder','canine'),(${juniper},${practice},${client},'Juniper Reminder','feline')`;
    await page.addInitScript(() => {
      localStorage.setItem("openvpm.cookie-consent.v1", "essential");
      sessionStorage.setItem("ovpm_verify_email_dismissed", "1");
    });
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("password123");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/");
    await page
      .getByRole("button", { name: "I'll finish later", exact: true })
      .click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await page.goto("/care-reminders");
    async function choosePet(name: string) {
      await page
        .getByPlaceholder("Search active patients or owners")
        .fill(name);
      await page
        .getByRole("button", {
          name: new RegExp(`^${name}.*Casey Reminder Fictional$`),
        })
        .click();
    }
    await page
      .getByRole("button", { name: "Add reminder", exact: true })
      .click();
    await choosePet("Maple Reminder");
    await page.getByLabel("Reminder", { exact: true }).fill("Maple draft only");
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.getByRole("button", { name: "Change", exact: true }).click();
    await expect(page.getByLabel("Reminder", { exact: true })).toHaveValue(
      "Maple draft only",
    );
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Change", exact: true }).click();
    await choosePet("Juniper Reminder");
    await expect(page.getByLabel("Reminder", { exact: true })).toHaveValue("");
    await page
      .getByLabel("Reminder", { exact: true })
      .fill("Discarded Juniper draft");
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page
      .getByRole("button", { name: "Add reminder", exact: true })
      .click();
    await expect(page.getByLabel("Reminder", { exact: true })).toHaveValue("");
    await expect(
      page.getByPlaceholder("Search active patients or owners"),
    ).toHaveValue("");
    await choosePet("Maple Reminder");
    await page.getByLabel("Reminder", { exact: true }).fill("Maple follow-up");
    await page.getByLabel("Due date", { exact: true }).fill("2026-12-02");
    await page
      .getByRole("button", { name: "Save reminder", exact: true })
      .click();
    await expect(
      page.getByText("Care reminder added", { exact: true }),
    ).toBeVisible();
    const [task] =
      await db`select id from care_reminders where patient_id=${maple}`;
    const row = page.locator(`[data-reminder-id="${task.id}"]`);
    await expect(
      row.getByRole("link", { name: "Maple Reminder", exact: true }),
    ).toBeVisible();
    await expect(
      row.getByText("Casey Reminder Fictional", { exact: true }),
    ).toBeVisible();
    await expect(
      row.getByRole("button", { name: "Text", exact: true }),
    ).toBeDisabled();
    await expect(row.getByText(/Add a valid mobile number/)).toBeVisible();
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    await page
      .getByLabel("Reminder", { exact: true })
      .fill("Maple updated task");
    await page.getByLabel("Due date", { exact: true }).fill("2026-12-04");
    await page
      .getByRole("combobox", { name: "Assigned staff", exact: true })
      .selectOption(desk);
    await page.getByLabel("Notes (optional)").fill("Maple clinic-only work");
    await expect(
      page.getByRole("button", { name: "Snoozed", exact: true }),
    ).toBeDisabled();
    page.once("dialog", (dialog) => dialog.dismiss());
    await row
      .getByRole("link", { name: "Maple Reminder", exact: true })
      .click();
    await expect(page.getByLabel("Reminder", { exact: true })).toHaveValue(
      "Maple updated task",
    );
    const listPattern = "**/api/trpc/*careReminders.list*";
    await page.route(listPattern, route => route.abort("failed"));
    await page.clock.setFixedTime(new Date(Date.now() + 360000));
    await page.evaluate(() => { window.dispatchEvent(new Event("offline")); window.dispatchEvent(new Event("online")); });
    await expect(page.getByText("Could not refresh reminders.", { exact: false })).toBeVisible();
    await expect(page.getByLabel("Reminder", { exact: true })).toHaveValue("Maple updated task");
    await expect(page.getByLabel("Notes (optional)")).toHaveValue("Maple clinic-only work");
    await page.unroute(listPattern);
    await page.evaluate(() => { window.dispatchEvent(new Event("offline")); window.dispatchEvent(new Event("online")); });
    await expect(page.getByText("Could not refresh reminders.", { exact: false })).toHaveCount(0);
    await page.clock.setFixedTime(new Date());
    let entered!: () => void, release!: () => void, complete!: () => void;
    const responseReady = new Promise<void>((r) => (entered = r)),
      gate = new Promise<void>((r) => (release = r)),
      finished = new Promise<void>((r) => (complete = r));
    const updatePattern = "**/api/trpc/careReminders.update*";
    await page.route(updatePattern, async (route) => {
      const response = await route.fetch();
      entered();
      await gate;
      await route.fulfill({ response });
      complete();
    });
    await page
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    await responseReady;
    await expect(page.getByLabel("Reminder", { exact: true })).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Cancel", exact: true }),
    ).toBeDisabled();
    release();
    await finished;
    await page.unroute(updatePattern);
    await expect(
      row.getByText("Maple updated task", { exact: true }),
    ).toBeVisible();
    await page.waitForFunction(
      () => !window.history.state?.__openvpmUnsavedGuard,
    );
    await page.reload();
    await expect(
      row.getByText("Assigned: Fictional Desk", { exact: true }),
    ).toBeVisible();
    await expect(
      row.getByText("Maple clinic-only work", { exact: true }),
    ).toBeVisible();
    expect(
      (
        await db`select patient_id,due_date::text as due_date,assigned_to from care_reminders where id=${task.id}`
      )[0],
    ).toMatchObject({
      patient_id: maple,
      due_date: "2026-12-04",
      assigned_to: desk,
    });
    await row.getByRole("button", { name: "Snooze", exact: true }).click();
    await page.getByLabel("Snooze until", { exact: true }).fill("2099-01-01");
    await page
      .getByRole("button", { name: "Snooze reminder", exact: true })
      .click();
    await expect(row).toHaveCount(0);
    await page.getByRole("button", { name: "Snoozed", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Snoozed", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(row.getByText(/Snoozed until Jan 1, 2099/)).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: "Snoozed", exact: true }).click();
    await row.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(row).toHaveCount(0);
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await expect(row).toBeVisible();
    await page
      .getByRole("button", { name: "Add reminder", exact: true })
      .click();
    await choosePet("Juniper Reminder");
    await page
      .getByLabel("Reminder", { exact: true })
      .fill("Juniper independent task");
    await page.getByLabel("Due date", { exact: true }).fill("2026-12-09");
    await page
      .getByRole("button", { name: "Save reminder", exact: true })
      .click();
    await expect(
      page.getByText("Juniper independent task", { exact: true }),
    ).toBeVisible();
    expect(
      Number(
        (
          await db`select count(*)::int n from communications where practice_id=${practice}`
        )[0]!.n,
      ),
    ).toBe(0);
    await db`update clients set phone='+12025551212' where id=${client}`;
    await page.reload();
    await expect(row.getByText(/has not agreed to texts/)).toBeVisible();
    await db`update clients set sms_consent=true where id=${client}`;
    await page.reload();
    await expect(
      row.getByText(/Set up exactly one active clinic texting number/),
    ).toBeVisible();
    if (testInfo.project.name === "mobile390") {
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      const box = await row
        .getByRole("button", { name: "Edit", exact: true })
        .boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }
    // The launcher verifies that this isolated server has no outbound email
    // credentials. This checks the truthful console-only result and HTTP loss.
    await db`update clients set email='casey@fictional-care-check.net' where id=${client}`;
    await page.reload();
    await row
      .getByRole("button", { name: "Contact client", exact: true })
      .click();
    await expect(page.getByLabel("Reminder outreach", { exact: true })).toBeFocused();
    await expect(page.getByRole("heading", { name: "Contact Casey Reminder Fictional" })).toBeInViewport();
    await expect(
      page.getByText("To: casey@fictional-care-check.net", { exact: false }),
    ).toBeVisible();
    if (testInfo.project.name === "mobile390") expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    let drop = true;
    const sendPattern = "**/api/trpc/careReminders.sendOutreach*";
    await page.route(sendPattern, async (route) => {
      const response = await route.fetch();
      if (drop) {
        drop = false;
        await route.abort("failed");
      } else await route.fulfill({ response });
    });
    await page.getByRole("button", { name: "Send email", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Refresh preview", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Refresh preview", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Send email", exact: true }),
    ).toBeEnabled();
    await page.getByRole("button", { name: "Send email", exact: true }).click();
    await expect(
      page.getByText(
        "Care reminder recorded locally. No email was delivered.",
        { exact: true },
      ),
    ).toBeVisible();
    await page.unroute(sendPattern);
    const sends =
      await db`select status,provider_message_id,care_reminder_delivery from communications where practice_id=${practice}`;
    expect(sends).toHaveLength(1);
    expect(sends[0]!.provider_message_id).toMatch(/^dev-console:/);
    expect(sends[0]!.care_reminder_delivery).toMatchObject({
      reminderId: task.id,
      patientId: maple,
    });
    await row.getByRole("button", { name: "Complete", exact: true }).click();
    await page.getByRole("button", { name: "Completed", exact: true }).click();
    await expect(row).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: "Completed", exact: true }).click();
    await expect(
      row.getByRole("link", { name: "Maple Reminder", exact: true }),
    ).toBeVisible();
    expect(
      (
        await db`select status from care_reminders where patient_id=${juniper}`
      )[0]!.status,
    ).toBe("open");
  } finally {
    await db.end();
  }
});
