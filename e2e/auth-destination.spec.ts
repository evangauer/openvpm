import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import postgres from "postgres";

test.skip(process.env.AUTH_DESTINATION_UI_E2E !== "1", "Requires an isolated self-hosted synthetic server with no email provider credentials");
for (const destination of ["/scribe", "/tools/discharge-instructions", "/billing/new", "/settings?tab=booking"]) {
  test(`registration, reload and sign-in retain ${destination}`, async ({ page }) => {
    const url = process.env.AUTH_DESTINATION_UI_DATABASE_URL;
    if (!url || !["localhost", "127.0.0.1"].includes(new URL(url).hostname) || !/^\/openvpm_workflow_e2e_[a-z0-9]+$/.test(new URL(url).pathname)) throw Error("Disposable loopback workflow database required");
    const db = postgres(url, { max: 1 });
    const email = `destination-${randomUUID()}@example.invalid`;
    try {
      // Only this explicitly disposable drill's preauth budgets, with actual
      // enforcement enabled; no dependency on earlier local registration runs.
      await db`delete from rate_limit_buckets where key like 'register:ip:%'`;
      await page.addInitScript(() => { localStorage.setItem("openvpm.cookie-consent.v1", "essential"); sessionStorage.setItem("ovpm_verify_email_dismissed", "1"); });
      await page.goto(`/start?next=${encodeURIComponent(destination + (destination.includes("?") ? "&" : "?") + "patientId=must-not-transfer")}`);
      await expect(page).toHaveURL(`/register?next=${encodeURIComponent(destination)}`);
      await page.getByRole("button", { name: "Show my workflows" }).click();
      await page.getByLabel("Practice name", { exact: true }).fill("Fictional Destination Clinic");
      await page.getByLabel("Work email", { exact: true }).fill(email);
      await page.getByRole("button", { name: "See my first day", exact: true }).click();
      await page.getByRole("button", { name: "Secure my workspace", exact: true }).click();
      await page.getByLabel("Clinic country", { exact: true }).selectOption("OTHER");
      await expect(page.getByRole("link", { name: "explore the immediate demo" })).toHaveAttribute("href", `https://demo.openvpm.com/login?next=${encodeURIComponent(destination)}`);
      await page.getByLabel("Clinic country", { exact: true }).selectOption("US");
      await page.getByLabel("Password", { exact: true }).fill("fictional-password123");
      const submitted = page.waitForRequest(r => r.url().includes("auth.register") && r.method() === "POST");
      await page.getByRole("button", { name: "Create my workspace", exact: true }).click();
      expect(JSON.stringify((await submitted).postDataJSON())).toContain(destination);
      await page.waitForURL(u => u.pathname + u.search === destination);
      expect(page.url()).not.toContain("must-not-transfer");
      await page.reload();
      await expect(page).toHaveURL(destination);
      if (destination !== "/tools/discharge-instructions") await page.getByRole("button", { name: "I'll finish later", exact: true }).click();
      if (destination === "/scribe") {
        // Returning to a tool must not opt a new clinic into its rollout.
        await expect(page.getByText(/^(Scribe is off for this clinic|Scribe is not available)$/)).toBeVisible();
      } else if (destination === "/tools/discharge-instructions") {
        await expect(page.getByRole("heading", { name: /discharge instructions/i }).first()).toBeVisible();
      } else if (destination === "/billing/new") {
        await expect(page.getByRole("heading", { name: /new invoice/i }).first()).toBeVisible();
      } else {
        await expect(page.getByRole("heading", { name: "Online appointment requests", exact: true }).first()).toBeVisible();
      }
      const [created] = await db`select p.id,p.billing_status,p.subscription_tier,p.settings from practices p join users u on u.practice_id=p.id where u.email=${email}`;
      expect(created).toBeTruthy();
      expect(created.settings?.scribe?.enabled).not.toBe(true);
      expect(created.billing_status).not.toBe("trialing");
      expect(created.subscription_tier).not.toBe("cloud");
      await page.context().clearCookies();
      await page.goto(`/login?next=${encodeURIComponent(destination)}`);
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("fictional-password123");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.waitForURL(u => u.pathname + u.search === destination);
      await page.context().clearCookies();
      await page.goto(`/login?checkout=cancelled&next=${encodeURIComponent(destination)}`);
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("fictional-password123");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.waitForURL(u => u.pathname === "/settings" && u.searchParams.get("tab") === "billing");
    } finally { await db.end(); }
  });
}
