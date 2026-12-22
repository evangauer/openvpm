import { test, expect } from "@playwright/test";

// Local hosted-mode server: NEXT_PUBLIC_DEMO_MODE=true, HOSTED_BILLING_ENABLED=true,
// HOSTED_BUILDER_PERCENT=100, HOSTED_NO_CARD_TRIAL=false. No account or lead writes.
test.describe("Demo and trial entry", () => {
  test.beforeEach(async ({ page, baseURL }) => {
    test.skip(
      process.env.DEMO_ENTRY_E2E !== "1",
      "Requires the local demo configuration",
    );
    if (
      !baseURL ||
      !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname)
    ) {
      throw new Error("Demo entry fixtures must only run on a local server");
    }
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (!["localhost", "127.0.0.1"].includes(url.hostname))
        return route.abort();
      if (url.pathname === "/api/funnel-event")
        return route.fulfill({ json: { ok: true } });
      if (url.pathname === "/api/auth/session")
        return route.fulfill({ json: {} });
      return route.continue();
    });
  });

  test("offers roles without email, recovers from rate limiting, and signs in as the selected role", async ({
    page,
    baseURL,
  }) => {
    const calls: string[] = [];
    await page.route("**/api/demo-access", (route) => {
      calls.push("rejected");
      return route.fulfill({ status: 429, json: { ok: false } });
    });
    await page.goto("/login");
    await expect(
      page.getByRole("heading", { name: "A day in your shoes." }),
    ).toBeVisible();
    await expect(page.getByRole("textbox")).toHaveCount(0);
    for (const role of [
      "Practice Admin",
      "Veterinarian",
      "Technician",
      "Front Desk",
    ]) {
      await expect(page.getByRole("button", { name: new RegExp(`^${role}`) })).toBeVisible();
    }
    await page.getByRole("button", { name: /^Front Desk/ }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Please wait" }),
    ).toBeVisible();
    await page.unroute("**/api/demo-access");
    await page.route("**/api/demo-access", (route) => {
      calls.push("accepted");
      expect(route.request().postDataJSON()).not.toHaveProperty("email");
      return route.fulfill({ json: { ok: true } });
    });
    await page.route("**/api/auth/providers", (route) =>
      route.fulfill({
        json: {
          demo: {
            id: "demo",
            name: "demo",
            type: "credentials",
            signinUrl: `${baseURL}/api/auth/signin/demo`,
            callbackUrl: `${baseURL}/api/auth/callback/demo`,
          },
        },
      }),
    );
    await page.route("**/api/auth/csrf", (route) =>
      route.fulfill({ json: { csrfToken: "local-test-fixture" } }),
    );
    await page.route("**/api/auth/callback/demo", (route) => {
      calls.push("sign-in");
      expect(new URLSearchParams(route.request().postData()!).get("role")).toBe(
        "front_desk",
      );
      return route.fulfill({ json: { url: `${baseURL}/demo-start` } });
    });
    await page.route("**/demo-start*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<html><body><h1>Local signed-in destination fixture</h1></body></html>",
      }),
    );
    await page
      .getByRole("button", { name: /^Front Desk/ })
      .click();
    await expect(page).toHaveURL(/\/demo-start/);
    expect(calls).toEqual(["rejected", "accepted", "sign-in"]);
  });

  test("both signup links open one form with attribution intact", async ({ page }) => {
    for (const path of ["/start", "/register"]) {
      await page.goto(path + "?source=qa&intent=cloud");
      await expect(page).toHaveURL(/\/register\?/);
      for (const id of ["practiceName", "email", "country", "password"]) {
        await expect(page.locator("#" + id)).toBeVisible();
      }
      expect(new URL(page.url()).searchParams.get("source")).toBe("qa");
    }
  });
});
