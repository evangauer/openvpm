import { test, expect } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";

test.skip(
  process.env.CLINIC_REHEARSAL_E2E !== "1",
  "Requires a disposable clinic database",
);
test("a local source check reports totals and clears its results when the source changes", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const db = new URL(process.env.DATABASE_URL!);
  const web = new URL(baseURL!);
  for (const host of [web.hostname, db.hostname])
    expect(["127.0.0.1", "localhost"]).toContain(host);
  expect(db.pathname).toMatch(/^\/openvpm_rehearsal_test_[a-zA-Z0-9_]+$/);
  const pg = createRequire(path.resolve("packages/db/package.json"))(
    "postgres",
  )(db.href, { max: 1 });
  const email = randomUUID() + "@example.invalid";
  const password = randomBytes(24).toString("base64url");
  const id = randomUUID();
  try {
    const [current] = await pg`select current_database() as name`;
    expect(current.name).toBe(db.pathname.slice(1));
    const hash = await createRequire(path.resolve("apps/web/package.json"))(
      "bcryptjs",
    ).hash(password, 10);
    await pg`insert into practices(id,name) values(${id},'Synthetic rehearsal clinic')`;
    await pg`insert into users(practice_id,email,password_hash,name,role,email_verified_at) values(${id},${email},${hash},'Synthetic Staff','admin',now())`;
    await page.addInitScript(() => {
      localStorage.setItem("openvpm.cookie-consent.v1", "essential");
      sessionStorage.setItem("ovpm_verify_email_dismissed", "1");
    });
    await page.goto("/login", { waitUntil: "networkidle" });
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL((url) => url.pathname !== "/login", {
      timeout: 60000,
    });
    await page.goto("/settings?tab=data", { waitUntil: "networkidle" });
    for (const name of [/skip for now/i, /finish later/i, /hide for now/i]) {
      const button = page.getByRole("button", { name }).first();
      if (await button.isVisible()) await button.click();
    }
    await page.getByRole("button", { name: "ezyVet", exact: true }).click();
    await page.getByText("Rehearse a clinic migration").click();
    let submitted = false;
    page.on("request", (req) => {
      if (
        req.postData()?.includes("PrivateMarker") ||
        req.url().includes("PrivateMarker")
      )
        submitted = true;
    });
    const files = [
      ["Owners", "Client ID,First Name,Last Name\nc1,PrivateMarker,Owner"],
      ["Patients", "Patient ID,Client ID,Name,Species\np1,c1,Test,dog"],
      ["Vaccinations", ""],
      ["Visit notes", ""],
      [
        "Active wellness plans",
        "Enrollment ID,Patient ID,Plan,Interval,Amount\ne1,p1,Basic,monthly,10.08",
      ],
      ["Open balances", "Client ID,Balance\nc1,30.00"],
    ] as const;
    for (const [name, csv] of files) {
      if (csv)
        await page
          .getByLabel(name + " CSV", { exact: true })
          .setInputFiles({
            name: "synthetic.csv",
            mimeType: "text/csv",
            buffer: Buffer.from(csv),
          });
      await page
        .getByLabel(name + " source rows", { exact: true })
        .fill(csv ? "1" : "0");
    }
    await page.getByLabel("Monthly charges").fill("10.08");
    await page.getByLabel("Annual charges").fill("0");
    const balance = page.getByLabel("Open balance total");
    await balance.fill("30.00");
    const check = page.getByRole("button", { name: "Check source files" });
    await check.click();
    await expect(page.getByText(/Source checks passed/)).toBeVisible();
    const report = page.getByRole("button", {
      name: "Download report",
      exact: true,
    });
    const download = page.waitForEvent("download");
    await report.click();
    expect((await download).suggestedFilename()).toBe(
      "clinic-source-check.csv",
    );
    await balance.fill("31");
    await expect(report).toHaveCount(0);
    await check.click();
    await expect(page.getByText(/Open balance total must match/)).toBeVisible();
    await page
      .getByRole("button", { name: "Clear files", exact: true })
      .click();
    await expect(report).toHaveCount(0);
    expect(submitted).toBe(false);
    const [count] =
      await pg`select count(*) as n from clients where practice_id=${id}`;
    expect(Number(count.n)).toBe(0);
  } finally {
    await pg.end({ timeout: 2 });
  }
});
