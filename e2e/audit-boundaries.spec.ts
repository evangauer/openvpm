import { test, expect, type Page } from "@playwright/test";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import postgres from "postgres";
test.skip(
  process.env.AUDIT_BOUNDARY_UI_E2E !== "1",
  "Requires explicit disposable synthetic local database/server",
);
const clinicName =
  "Fictional North Valley Companion Animal Veterinary Hospital and Community Preventive Care Centre With a Long Clinic Name";
async function seed() {
  const url = process.env.AUDIT_BOUNDARY_UI_DATABASE_URL;
  if (
    !url ||
    !["localhost", "127.0.0.1"].includes(new URL(url).hostname) ||
    !/^\/openvpm_workflow_e2e_[a-z0-9]+$/.test(new URL(url).pathname)
  )
    throw Error("Disposable loopback database required");
  const db = postgres(url, { max: 1 }),
    practice = randomUUID(),
    admin = randomUUID(),
    client = randomUUID(),
    maple = randomUUID(),
    juniper = randomUUID(),
    vaccine = randomUUID(),
    token = randomBytes(32).toString("hex"),
    email = `boundary-${admin}@example.invalid`;
  await db`insert into practices(id,name,timezone,country,currency,tax_rate_percent,settings) values(${practice},${clinicName},'UTC','US','usd',0,'{"onboardingCompletedAt":"2026-11-30T00:00:00Z"}')`;
  await db`insert into users(id,practice_id,name,email,password_hash,role,is_veterinarian,email_verified_at) select ${admin},${practice},'Fictional Reviewing Vet',${email},password_hash,'admin',true,now() from users where email='admin@neighborhoodvet.example.com' and deleted_at is null`;
  await db`insert into clients(id,practice_id,first_name,last_name,access_token,portal_access_token_expires_at) values(${client},${practice},'Casey','Boundary Fictional',${createHash("sha256").update(token).digest("hex")},now()+interval '30 minutes')`;
  await db`insert into patients(id,practice_id,client_id,name,species) values(${maple},${practice},${client},'Maple Boundary','canine'),(${juniper},${practice},${client},'Juniper Boundary','feline')`;
  await db`insert into vaccination_records(id,practice_id,patient_id,vaccine_name,manufacturer,lot_number,administered_at,next_due_date) values(${vaccine},${practice},${maple},'Fictional long-name preventive vaccination certificate example','Fictional Manufacturer','SYNTHETIC-LOT',now()-interval '10 days',current_date+365)`;
  return { db, practice, admin, client, maple, juniper, vaccine, email, token };
}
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
  const later = page.getByRole("button", {
    name: "I'll finish later",
    exact: true,
  });
  if (await later.isVisible()) await later.click();
}
async function decision(
  page: Page,
  action: () => Promise<unknown>,
  accept: boolean,
) {
  const dialog = page.waitForEvent("dialog").then(async (d) => {
    if (accept) await d.accept();
    else await d.dismiss();
  });
  await action();
  await dialog;
}
async function hold(page: Page, procedure: string) {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => (release = r)),
    saved = new Promise<void>((r) => (entered = r));
  const pattern = `**/api/trpc/${procedure}*`;
  await page.route(pattern, async (route) => {
    const response = await route.fetch();
    entered();
    await gate;
    await route.fulfill({ response });
  });
  return { release, saved, remove: () => page.unroute(pattern) };
}
async function line(page: Page, text: string) {
  await page.getByLabel("Description", { exact: true }).fill(text);
  await page.getByLabel("Quantity", { exact: true }).fill("2");
  await page.getByLabel("Unit price", { exact: true }).fill("12.00");
  await page.getByRole("button", { name: "Add", exact: true }).click();
}

test("invoice discard and reload decisions preserve lines; pending creates and amendments freeze the submitted snapshot", async ({
  page,
}) => {
  const f = await seed();
  const releases: Array<() => void> = [];
  try {
    await login(page, f.email);
    await page.goto(`/billing/new?patientId=${f.maple}`);
    await line(page, "Fictional saved invoice line");
    for (const button of ["Back to Billing", "Cancel"])
      await decision(
        page,
        () => page.getByRole("button", { name: button, exact: true }).click(),
        false,
      );
    await expect(page).toHaveURL(/\/billing\/new/);
    await expect(
      page.getByLabel("Description for line 1", { exact: true }),
    ).toHaveValue("Fictional saved invoice line");
    const before = page.waitForEvent("dialog").then((d) => d.dismiss());
    await page.evaluate(() => {
      setTimeout(() => location.reload(), 0);
    });
    await before;
    await expect(
      page.getByLabel("Description for line 1", { exact: true }),
    ).toHaveValue("Fictional saved invoice line");
    await decision(page, () => page.evaluate(() => history.back()), false);
    await expect(page).toHaveURL(/\/billing\/new/);
    const created = await hold(page, "billing.createInvoice");
    releases.push(created.release);
    await page
      .getByRole("button", { name: "Create Invoice", exact: true })
      .click();
    await created.saved;
    for (const control of await page
      .locator(
        "fieldset input,fieldset select,fieldset textarea,fieldset button",
      )
      .all())
      await expect(control).toBeDisabled();
    const [saved] =
      await f.db`select id,is_estimate from invoices where practice_id=${f.practice}`;
    expect(saved!.is_estimate).toBe(false);
    created.release();
    await page.waitForURL((u) => u.pathname === "/billing");
    await created.remove();
    await expect(
      page.getByRole("heading", { name: "Billing", exact: true }).first(),
    ).toBeVisible();
    await page.goto(`/billing/new?estimate=true&patientId=${f.juniper}`);
    await line(page, "Fictional saved proposal line");
    await page
      .getByRole("button", { name: "Create Estimate", exact: true })
      .click();
    await page.waitForURL(/\/billing\/estimates\//);
    const id = new URL(page.url()).pathname.split("/").pop()!;
    await page
      .getByRole("link", { name: "Edit saved estimate", exact: true })
      .click();
    await line(page, "Fictional amendment line");
    const updated = await hold(page, "billing.updateEstimate");
    releases.push(updated.release);
    await page
      .getByRole("button", { name: "Save new proposal version", exact: true })
      .click();
    await updated.saved;
    for (const control of await page
      .locator(
        "fieldset input,fieldset select,fieldset textarea,fieldset button",
      )
      .all())
      await expect(control).toBeDisabled();
    updated.release();
    await page.waitForURL(`/billing/estimates/${id}`);
    await updated.remove();
    await page.reload();
    await expect(
      page.getByText("2. Fictional amendment line", { exact: true }).first(),
    ).toBeVisible();
    const rows =
      await f.db`select description,quantity::text,unit_price::text from invoice_items where invoice_id=${id} and deleted_at is null order by description`;
    expect(rows.map((r) => r.description)).toEqual([
      "Fictional amendment line",
      "Fictional saved proposal line",
    ]);
    expect(
      rows.every(
        (r) => Number(r.quantity) === 2 && Number(r.unit_price) === 12,
      ),
    ).toBe(true);
    await page.goto(`/billing/new?patientId=${f.maple}`);
    await page
      .getByLabel("Description", { exact: true })
      .fill("Unadded line must also be protected");
    await decision(
      page,
      () => page.getByRole("button", { name: "Cancel", exact: true }).click(),
      false,
    );
    await expect(page.getByLabel("Description", { exact: true })).toHaveValue(
      "Unadded line must also be protected",
    );
    await decision(
      page,
      () => page.getByRole("button", { name: "Cancel", exact: true }).click(),
      true,
    );
    await page.waitForURL((u) => u.pathname === "/billing");
    await page.reload();
    await expect(page).toHaveURL(/\/billing$/);
  } finally {
    releases.forEach((r) => r());
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await f.db.end();
  }
});

for (const mode of ["create", "amend"] as const) {
  test(`late ${mode} response cannot redirect or clear a new page's unsaved work`, async ({
    page,
  }) => {
    const f = await seed();
    let delayed: Awaited<ReturnType<typeof hold>> | undefined;
    try {
      await login(page, f.email);
      await page.goto("/billing");
      await page
        .getByRole("link", { name: "New Estimate", exact: true })
        .click();
      await page.getByPlaceholder("Search clients...").fill("Casey");
      await page
        .getByRole("button", { name: "Casey Boundary Fictional", exact: true })
        .click();
      await line(page, "Fictional late-response proposal");
      if (mode === "amend") {
        await page
          .getByRole("button", { name: "Create Estimate", exact: true })
          .click();
        await page.waitForURL(/\/billing\/estimates\//);
        await page
          .getByRole("link", { name: "Edit saved estimate", exact: true })
          .click();
        await line(page, "Fictional late-response amendment");
      }
      delayed = await hold(
        page,
        mode === "create" ? "billing.createInvoice" : "billing.updateEstimate",
      );
      await page
        .getByRole("button", {
          name:
            mode === "create" ? "Create Estimate" : "Save new proposal version",
          exact: true,
        })
        .click();
      await delayed.saved;
      await decision(page, () => page.evaluate(() => history.back()), true);
      await expect(page).not.toHaveURL(/\/billing\/new/);
      if (mode === "amend") {
        await page
          .getByRole("link", { name: "Edit saved estimate", exact: true })
          .click();
      } else {
        await page
          .getByRole("link", { name: "New Invoice", exact: true })
          .click();
      }
      await page
        .getByLabel("Description", { exact: true })
        .fill("Separate unsaved draft after leaving");
      const refreshPattern = "**/api/trpc/billing.getInvoice*";
      if (mode === "amend") {
        await page.route(refreshPattern, (route) =>
          route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify([
              {
                error: {
                  json: {
                    message: "Synthetic transient refresh failure",
                    code: -32603,
                    data: {
                      code: "SERVICE_UNAVAILABLE",
                      httpStatus: 503,
                      path: "billing.getInvoice",
                    },
                  },
                },
              },
            ]),
          }),
        );
      }
      const destination = page.url();
      const response = page.waitForResponse((r) =>
        r
          .url()
          .includes(
            mode === "create"
              ? "billing.createInvoice"
              : "billing.updateEstimate",
          ),
      );
      delayed.release();
      await response;
      // Allow the delivered mutation callback and any resulting router work to settle.
      await page.waitForTimeout(700);
      await expect(page).toHaveURL(destination);
      if (mode === "amend") {
        await expect(
          page.getByText("Proposal details could not be refreshed.", {
            exact: false,
          }),
        ).toBeVisible();
        await page.unroute(refreshPattern);
        await page
          .getByRole("button", { name: "Retry refresh", exact: true })
          .click();
        await expect(
          page.getByRole("button", { name: "Retry refresh", exact: true }),
        ).toHaveCount(0);
      }
      await expect(page.getByLabel("Description", { exact: true })).toHaveValue(
        "Separate unsaved draft after leaving",
      );
      await decision(
        page,
        () => page.getByRole("button", { name: "Cancel", exact: true }).click(),
        false,
      );
      await expect(page).toHaveURL(destination);
      const [row] =
        await f.db`select count(*)::int as count from invoices where practice_id=${f.practice}`;
      expect(row!.count).toBe(1);
    } finally {
      delayed?.release();
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await f.db.end();
    }
  });
}

test("owner vaccination table and downloaded long-clinic certificate preserve the correct pet", async ({
  page,
}, info) => {
  const f = await seed();
  try {
    await page.goto(`/portal/access/${f.token}`);
    await page.getByRole("button", { name: "Continue securely" }).click();
    await page.waitForURL("/portal");
    await page.getByRole("link", { name: /Maple Boundary/ }).click();
    await expect(
      page.getByRole("tab", { name: /Vaccinations/ }),
    ).toHaveAttribute("aria-selected", "true");
    const table = page.getByRole("table");
    await expect(table).toContainText(
      "Fictional long-name preventive vaccination",
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    const artifact = await download;
    const file = info.outputPath("owner-vaccination.pdf");
    await artifact.saveAs(file);
    await info.attach("owner-vaccination.pdf", {
      path: file,
      contentType: "application/pdf",
    });
    const text = execFileSync("pdftotext", [file, "-"], { encoding: "utf8" });
    expect(text).toContain("Maple Boundary");
    expect(text).not.toContain("Juniper Boundary");
    expect(text.replace(/\s+/g, " ")).toContain(clinicName);
    expect(text).toContain("SYNTHETIC-LOT");
    expect(readFileSync(file).subarray(0, 4).toString()).toBe("%PDF");
    await page.goto(`/portal/pets/${f.juniper}`);
    await expect(page.getByText("No vaccination records yet")).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Download", exact: true }),
    ).toHaveCount(0);
  } finally {
    await f.db.end();
  }
});

test("standalone long discharge print repeats identity and page numbers and retains its terminal instructions", async ({
  page,
}, info) => {
  const f = await seed();
  try {
    await login(page, f.email);
    await page.goto("/tools/discharge-instructions");
    await page
      .getByLabel("Patient name*", { exact: true })
      .fill("Maple Boundary");
    await page
      .getByLabel("Home care*", { exact: true })
      .fill(
        Array.from(
          { length: 55 },
          (_, i) =>
            `Fictional review paragraph ${i + 1}. These are synthetic software test instructions for Maple, retaining a clear line break and complete content on printed pages.`,
        ).join("\n\n"),
      );
    await page
      .getByLabel("Follow-up", { exact: true })
      .fill("TERMINAL FICTIONAL FOLLOWUP: call the clinic to review the plan.");
    await page
      .getByRole("button", { name: "Review handout", exact: true })
      .click();
    await decision(
      page,
      () =>
        page
          .getByRole("link", { name: "Return to your practice", exact: true })
          .click(),
      false,
    );
    await expect(
      page.getByRole("article", { name: "Owner handout" }),
    ).toBeVisible();
    await page.emulateMedia({ media: "print" });
    const path = info.outputPath("long-discharge.pdf");
    await page.pdf({
      path,
      format: "A4",
      printBackground: true,
      preferCSSPageSize: true,
    });
    await info.attach("long-discharge.pdf", {
      path,
      contentType: "application/pdf",
    });
    const pages = execFileSync("pdftotext", ["-layout", path, "-"], {
      encoding: "utf8",
    })
      .split("\f")
      .filter((s) => s.trim());
    expect(pages.length).toBeGreaterThan(2);
    expect(pages.at(-1)).toContain("TERMINAL FICTIONAL FOLLOWUP");
    for (let i = 0; i < pages.length; i++) {
      expect(pages[i]).toContain("Maple Boundary");
      expect(pages[i]).toContain(`Page ${i + 1} of ${pages.length}`);
    }
    await page.emulateMedia({ media: "screen" });
    await decision(
      page,
      () =>
        page
          .getByRole("button", { name: "Start another handout", exact: true })
          .click(),
      true,
    );
    await expect(page.getByLabel("Patient name*", { exact: true })).toHaveValue(
      "",
    );
  } finally {
    await f.db.end();
  }
});
