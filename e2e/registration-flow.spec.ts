import { test, expect } from "@playwright/test";

test.describe("Registration & First-Time Setup", () => {
  const uniqueEmail = `test-${Date.now()}@openpims.dev`;

  test("can register a new practice and reach hosted checkout or the app", async ({ page }) => {
    test.setTimeout(60_000);
    await page.addInitScript(() => {
      window.localStorage.setItem("openvpm.cookie-consent.v1", "essential");
    });

    await page.goto("/register");

    await page.getByLabel(/practice name/i).fill("Test Animal Hospital");
    await page.getByLabel(/work email/i).fill(uniqueEmail);
    await page.getByLabel("Clinic country", { exact: true }).selectOption("US");
    await page.getByLabel(/password/i).fill("TestPassword123!");

    await page.getByRole("button", { name: /create my workspace|start my free trial|continue to secure checkout|build my workspace/i }).click();

    // Hosted Cloud with Stripe configured sends the practice to card-collected
    // Checkout first. Self-hosted or unconfigured local billing lands directly
    // in the app or on login.
    await expect(page).toHaveURL(
      (url) =>
        url.hostname === "stripe.com" ||
        url.hostname.endsWith(".stripe.com") ||
        url.hostname === "stripe.test" ||
        url.hostname.endsWith(".stripe.test") ||
        url.pathname === "/" ||
        url.pathname.startsWith("/login"),
      { timeout: 45_000 }
    );
  });

  test("keeps answers typed before the page finishes loading", async ({ page }) => {
    let finishLoading = () => {};
    const slowConnection = new Promise<void>((resolve) => { finishLoading = resolve; });
    await page.route("**/_next/static/**/*.js", async (route) => {
      await slowConnection;
      await route.continue();
    });
    const submit = page.getByRole("button", { name: /create my workspace|start my free trial|continue to secure checkout|build my workspace/i });

    await page.goto("/register", { waitUntil: "commit" });
    await page.getByLabel(/practice name/i).fill("Test Animal Hospital");
    await page.getByLabel(/work email/i).fill("slow-connection@example.test");
    await page.getByLabel("Clinic country", { exact: true }).selectOption("US");
    await page.getByLabel(/password/i).fill("TestPassword123!");
    await expect(submit).toBeDisabled();

    finishLoading();
    await expect(submit).toBeEnabled({ timeout: 30_000 });
    await expect(page.getByLabel(/practice name/i)).toHaveValue("Test Animal Hospital");
    await expect(page.getByLabel(/work email/i)).toHaveValue("slow-connection@example.test");
    await expect(page.getByLabel("Clinic country", { exact: true })).toHaveValue("US");
  });

  test("names the missing answer once a password is typed", async ({ page }) => {
    await page.goto("/register");
    const hint = page.getByRole("status");
    await page.getByLabel(/password/i).fill("TestPassword123!");
    await expect(hint).toHaveText("Add your practice name to continue.");
    await page.getByLabel(/practice name/i).fill("Test Animal Hospital");
    await expect(hint).toHaveText("Add a valid work email.");
    await page.getByLabel(/work email/i).fill("owner@example.test");
    await expect(hint).toHaveText("Choose your clinic country.");
    await page.getByLabel("Clinic country", { exact: true }).selectOption("US");
    await expect(hint).toHaveCount(0);
  });
});
