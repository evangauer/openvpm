import { test, expect, type Page } from "@playwright/test";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
test.skip(
  process.env.ESTIMATE_PROPOSAL_UI_E2E !== "1",
  "Requires an explicitly selected disposable synthetic local database/server",
);
async function seed() {
  const url = process.env.ESTIMATE_PROPOSAL_UI_DATABASE_URL;
  if (!url || !["localhost", "127.0.0.1"].includes(new URL(url).hostname))
    throw Error("Disposable loopback database required");
  const db = postgres(url, { max: 1 });
  try {
    const [user] =
      await db`select practice_id from users where email='admin@neighborhoodvet.example.com' and deleted_at is null`;
    if (!user) throw Error("Synthetic local seed required");
    const client = randomUUID(),
      pet = randomUUID(),
      otherPet = randomUUID(),
      token = randomBytes(32).toString("hex"),
      hash = createHash("sha256").update(token).digest("hex");
    await db`insert into clients(id,practice_id,first_name,last_name,access_token,portal_access_token_expires_at) values(${client},${user.practice_id},'Casey','Proposal Fictional',${hash},now()+interval '30 minutes')`;
    await db`insert into patients(id,practice_id,client_id,name,species) values(${pet},${user.practice_id},${client},'Maple Proposal','canine'),(${otherPet},${user.practice_id},${client},'Juniper Proposal','feline')`;
    return { client, pet, otherPet, ownerUrl: "/portal/access/" + token };
  } finally {
    await db.end();
  }
}
async function login(page: Page) {
  await page.addInitScript(() => {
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
  await page.waitForURL(
    (url) => url.pathname === "/" || url.pathname === "/dashboard",
  );
}
async function create(page: Page, pet: string, description: string) {
  await page.goto(`/billing/new?estimate=true&patientId=${pet}`);
  await expect(
    page.getByRole("heading", { name: "New Estimate" }),
  ).toBeVisible();
  await page.getByLabel("Description", { exact: true }).fill(description);
  await page.getByLabel("Quantity", { exact: true }).fill("1");
  await page.getByLabel("Unit price", { exact: true }).fill("10.00");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page
    .getByRole("button", { name: "Create Estimate", exact: true })
    .click();
  await page.waitForURL(/\/billing\/estimates\//);
  const id = new URL(page.url()).pathname.split("/").pop()!;
  await page.getByRole("checkbox").check();
  await page
    .getByRole("button", { name: "Share reviewed proposal in owner portal" })
    .click();
  await expect(
    page.getByText(
      "Shared in the owner portal. Sharing does not send an email or record acceptance.",
    ),
  ).toBeVisible();
  return id;
}
test("saved proposal amendment, whole-version owner decisions and issued invoice survive owner/staff navigation", async ({
  page,
}, info) => {
  const f = await seed();
  await login(page);
  const invoice = await create(page, f.pet, "Synthetic Maple consultation");
  const otherInvoice = await create(
    page,
    f.otherPet,
    "Synthetic Juniper consultation",
  );
  await page.goto(f.ownerUrl);
  await page.getByRole("button", { name: "Continue securely" }).click();
  await page.waitForURL((url) => !url.pathname.includes("/access/"));
  await page.goto("/portal/estimates");
  await page.getByRole("link", { name: /Maple Proposal · Version 1/ }).click();
  await page.waitForURL(/\/portal\/estimates\/[^/]+$/);
  const firstUrl = page.url();
  await expect(
    page.getByRole("button", { name: "Accept whole proposal" }),
  ).toBeDisabled();
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Accept whole proposal" }).click();
  await expect(
    page.getByRole("region", { name: "Recorded proposal response" }),
  ).toContainText("Accepted");
  await page.reload();
  await expect(
    page.getByRole("region", { name: "Recorded proposal response" }),
  ).toContainText("Responded through the owner portal");
  await page.goto("/portal/estimates");
  await page
    .getByRole("link", { name: /Juniper Proposal · Version 1/ })
    .click();
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Decline whole proposal" }).click();
  await expect(
    page.getByRole("region", { name: "Recorded proposal response" }),
  ).toContainText("Declined");
  await page.goto(`/billing/estimates/${invoice}`);
  await page.getByRole("link", { name: "Edit saved estimate" }).click();
  await expect(page.getByLabel("Patient (optional)")).toHaveValue(f.pet);
  await expect(page.getByLabel("Patient (optional)")).toBeDisabled();
  await page
    .getByLabel("Quantity for Synthetic Maple consultation", { exact: true })
    .fill("2");
  await page
    .getByLabel("Unit price for Synthetic Maple consultation", { exact: true })
    .fill("15.00");
  // Ordinary in-app navigation cannot silently discard the amendment.
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    page.getByLabel("Quantity for Synthetic Maple consultation", {
      exact: true,
    }),
  ).toHaveValue("2");
  await page
    .getByLabel("Description", { exact: true })
    .fill("Unadded line must not disappear");
  await expect(
    page.getByRole("button", { name: "Save new proposal version" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Discard unadded line" }).click();
  await page.getByRole("button", { name: "Save new proposal version" }).click();
  await page.waitForURL(`/billing/estimates/${invoice}`);
  await expect(
    page
      .getByRole("region", { name: "Proposal version 2", exact: true })
      .first(),
  ).toContainText("2 × $15.00");
  await expect(
    page.getByRole("button", { name: "Convert accepted version to invoice" }),
  ).toHaveCount(0);
  await page.getByRole("checkbox").check();
  await page
    .getByRole("button", { name: "Share reviewed proposal in owner portal" })
    .click();
  await expect(
    page.getByText(
      "Shared in the owner portal. Sharing does not send an email or record acceptance.",
    ),
  ).toBeVisible();
  await page.goto(firstUrl);
  await expect(page.getByText(/earlier proposal version/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Accept whole proposal" }),
  ).toHaveCount(0);
  await page.goto("/portal/estimates");
  await page.getByRole("link", { name: /Maple Proposal · Version 2/ }).click();
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Accept whole proposal" }).click();
  await expect(
    page.getByRole("region", { name: "Recorded proposal response" }),
  ).toContainText("Accepted");
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download estimate PDF" }).click();
  const download = await downloaded;
  await info.attach("accepted-estimate.pdf", {
    body: await readFile((await download.path())!),
    contentType: "application/pdf",
  });
  await page.goto(`/billing/estimates/${invoice}`);
  await page.getByRole("checkbox").check();
  await page
    .getByRole("button", { name: "Convert accepted version to invoice" })
    .click();
  await expect(
    page.getByText("Converted to an invoice from the accepted version."),
  ).toBeVisible();
  await page.goto(`/billing?expand=${invoice}`);
  await page.getByTitle("Issue to portal", { exact: true }).first().click();
  await expect(page.getByText("Invoice status updated")).toBeVisible();
  await page.getByRole("button", { name: "Record Payment", exact: true }).click();
  await expect(page.getByText(/Record money already received outside OpenVPM/)).toBeVisible();
  await page.getByPlaceholder("0.00", { exact: true }).fill("20.00");
  await page.getByPlaceholder("Reference, check #, etc.").fill("Synthetic cash receipt only");
  await page.getByRole("button", { name: "Record Payment", exact: true }).last().click();
  await expect(page.getByText("Payment recorded", { exact: true })).toBeVisible();
  await expect(page.getByText("Recorded external payment", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Refund", exact: true }).click();
  await expect(page.getByText("Record a refund made outside OpenVPM. This does not transfer money.")).toBeVisible();
  await page.getByLabel(/Refund amount \(maximum/).fill("5.00");
  await page.getByLabel("Reason for refund", { exact: true }).fill("Synthetic cash return only");
  await page.getByRole("button", { name: "Refund payment", exact: true }).click();
  await expect(page.getByText("Payment refunded", { exact: true })).toBeVisible();
  await expect(page.getByText("Refunded $5.00 · no further refund available", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Refund", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Credit / Write Off", exact: true }).click();
  await page.getByPlaceholder("0.00", { exact: true }).fill("2.00");
  await page.getByPlaceholder("Discount, courtesy, bad debt").fill("Synthetic courtesy credit");
  await page.getByRole("button", { name: "Apply Adjustment", exact: true }).click();
  await expect(page.getByText("Invoice adjustment applied", { exact: true })).toBeVisible();
  await page.goto(`/portal/invoices/${invoice}`);
  await expect(
    page.getByText("From accepted proposal version 2"),
  ).toBeVisible();
  await expect(
    page.getByText("Owner: Casey Proposal Fictional · Patient: Maple Proposal"),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByText("Synthetic Maple consultation")).toBeVisible();
  for (const [label, value] of [["Payments less refunds", "$15.00"], ["Credits / write-offs", "$2.00"], ["Balance due", "$15.40"]]) {
    await expect(page.locator("dl > div").filter({ has: page.getByText(label!, { exact: true }) })).toContainText(value!);
  }
  await expect(page.getByRole("heading", { name: "Payments and refunds", exact: true })).toBeVisible();
  const pdf = await page.request.get(`/api/portal/invoices/${invoice}/pdf`);
  expect(pdf.status()).toBe(200);
  await info.attach("issued-invoice.pdf", {
    body: await pdf.body(),
    contentType: "application/pdf",
  });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(await page.evaluate(() => innerWidth));
  const db = postgres(process.env.ESTIMATE_PROPOSAL_UI_DATABASE_URL!, {
    max: 1,
  });
  try {
    const [state] =
      await db`select is_estimate,accepted_estimate_revision_id from invoices where id=${invoice}`;
    expect(state!.is_estimate).toBe(false);
    expect(state!.accepted_estimate_revision_id).toBeTruthy();
    const [ledger] = await db`select paid_amount::text, (select sum(amount)::text from invoice_adjustments where invoice_id=${invoice} and deleted_at is null) adjusted_amount, (total-paid_amount-(select sum(amount) from invoice_adjustments where invoice_id=${invoice} and deleted_at is null))::text balance_due from invoices where id=${invoice}`;
    expect(ledger).toEqual({ paid_amount: "15.00", adjusted_amount: "2.00", balance_due: "15.40" });
    const payments = await db`select amount::text from payments where invoice_id=${invoice} order by amount desc`;
    expect(payments.map(p => p.amount)).toEqual(["20.00", "-5.00"]);
    const [other] =
      await db`select is_estimate from invoices where id=${otherInvoice}`;
    expect(other!.is_estimate).toBe(true);
    const decisions =
      await db`select decision,source from estimate_proposal_decisions where invoice_id=${invoice}`;
    expect(decisions).toHaveLength(2);
    expect(
      decisions.every(
        (d) => d.decision === "accepted" && d.source === "owner_portal",
      ),
    ).toBe(true);
  } finally {
    await db.end();
  }
});

test("staff records an immediate response with the exact default time and attribution", async ({
  page,
}) => {
  const f = await seed();
  await login(page);
  const invoice = await create(page, f.pet, "Immediate synthetic proposal");
  await page
    .getByRole("button", { name: "Record owner response received elsewhere" })
    .click();
  await page.getByLabel("Received through").selectOption("phone");
  await page
    .getByRole("button", { name: "Save staff-recorded response" })
    .click();
  await expect(
    page.getByText(/Recorded by staff: Practice Admin/),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByText(/Recorded by staff: Practice Admin/),
  ).toBeVisible();
  const db = postgres(process.env.ESTIMATE_PROPOSAL_UI_DATABASE_URL!, {
    max: 1,
  });
  try {
    const [d] =
      await db`select d.source,d.channel,d.decided_at>=r.created_at valid_time from estimate_proposal_decisions d join estimate_proposal_revisions r on r.id=d.revision_id where d.invoice_id=${invoice}`;
    expect(d).toMatchObject({
      source: "staff_recorded",
      channel: "phone",
      valid_time: true,
    });
  } finally {
    await db.end();
  }
});
