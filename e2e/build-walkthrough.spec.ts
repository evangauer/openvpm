import { test, expect } from "@playwright/test";

// Run with a local hosted-mode server, HOSTED_BUILDER_PERCENT=100, and an
// annual price fixture. These tests only exercise the walkthrough; they do not
// register or start checkout.
test.describe("Hosted build walkthrough regressions", () => {
  test.beforeEach(async ({ page }) => {
    test.skip(process.env.BUILD_WALKTHROUGH_E2E !== "1", "Requires local hosted configuration");
    await page.route("**/api/funnel-event", route => route.fulfill({ status: 200, body: "{}" }));
    await page.addInitScript(() => {
      localStorage.setItem("openvpm.cookie-consent.v1", "essential");
      if (!localStorage.getItem("openvpm_build_v1")) {
        localStorage.setItem("openvpm_build_v1", JSON.stringify({ scene: 8, state: {
          practiceType: "mobile", currentSystem: "paper", clinicName: "Synthetic clinic",
          brandColor: "#0d9488", services: [{ name: "House-Call Exam", price: 135, on: true }, { name: "Trip Fee", price: 45, on: false }],
        } }));
      }
    });
  });

  test("shows a paid first month and the recurring rate before checkout", async ({ page }) => {
    await page.goto("/start?walkthrough=1");
    await expect(page.getByRole("radio", { name: /monthly/i })).toHaveAttribute("aria-checked", "true");
    const schedule = page.locator("form dl");
    await expect(schedule).toContainText("$0.99");
    await expect(schedule).toContainText("$99/month");
    await expect(schedule).not.toContainText("free trial");
    await page.getByRole("radio", { name: /annual/i }).click();
    await expect(schedule).toContainText("$790/year");
    await expect(schedule).not.toContainText("$0.99");
  });

  test("keeps annual billing when navigating back and reloading", async ({ page }) => {
    await page.goto("/start?walkthrough=1");
    const annual = page.getByRole("radio", { name: /annual/i });
    await annual.click();
    await expect(annual).toHaveAttribute("aria-checked", "true");
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await page.getByRole("button", { name: "Choose my plan", exact: true }).click();
    await expect(annual).toHaveAttribute("aria-checked", "true");
    await page.reload();
    await expect(annual).toHaveAttribute("aria-checked", "true");
  });

  test("explains expired resume links and retains the local clinic", async ({ page }) => {
    await page.route("**/api/growth/build-resume?*", route => route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"Link expired"}' }));
    await page.goto("/start?resume=expired-synthetic-token");
    await expect(page.getByRole("alert").filter({ hasText: "saved-progress link" })).toContainText("expired");
    await expect(page.getByText("Synthetic clinic", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("radio", { name: /monthly/i })).toBeVisible();
  });

  test("shows the sample-data notice for clinics outside the US", async ({ page }) => {
    await page.goto("/start?walkthrough=1");
    const country = page.getByLabel("Clinic country", { exact: true });
    const notice = page.getByRole("note").filter({ hasText: "supported design-partner rollout" });
    await expect(notice).toHaveCount(0);
    await country.selectOption("MX");
    await expect(notice).toContainText("Explore with sample data only");
    await country.selectOption("US");
    await expect(notice).toHaveCount(0);
  });

  test("tells clinics in an unlisted country what they can do", async ({ page }) => {
    let registrations = 0;
    await page.route("**/api/trpc/auth.register**", route => { registrations += 1; return route.abort(); });
    await page.goto("/start?walkthrough=1");
    await page.getByLabel("Clinic country", { exact: true }).selectOption({ label: "Another country" });
    const note = page.getByRole("note").filter({ hasText: "not available in your country yet" });
    await expect(note.getByRole("link", { name: /demo/i })).toHaveAttribute("href", "https://demo.openvpm.com");
    await expect(note.getByRole("link", { name: /self-hosted/i })).toBeVisible();
    await page.getByRole("textbox", { name: /email/i }).fill("clinic@example.test");
    await page.locator('input[type="password"]').fill("Synthetic-password-1");
    await page.locator('form button[type="submit"]').click();
    await expect(page.getByRole("alert").filter({ hasText: "not available in your country" })).toBeVisible();
    expect(registrations).toBe(0);
  });
});
