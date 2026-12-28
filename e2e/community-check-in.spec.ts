import { expect, test } from "@playwright/test";

// Run against a local hosted-mode build and a disposable database only.
test.skip(
  process.env.COMMUNITY_CHECKIN_E2E !== "1",
  "Requires a local hosted test instance",
);

for (const consent of [false, true]) {
  test(`optional check-in with map permission ${consent} and removal`, async ({
    page,
    baseURL,
  }) => {
    const origin = new URL(baseURL!);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname))
      throw new Error("Local test instance required");
    const posts: unknown[] = [];
    const unexpected: string[] = [];
    await page
      .context()
      .addCookies([{ url: origin.origin, name: "fixture", value: "omit-me" }]);
    await page.route("**/*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin.origin) {
        unexpected.push(url.hostname);
        return route.abort();
      }
      if (url.pathname === "/api/community/check-in") {
        const headers = await req.allHeaders();
        if (headers.cookie || headers.referer || url.search)
          unexpected.push("request metadata");
        posts.push(req.postDataJSON());
      } else if (
        url.pathname.startsWith("/api/") ||
        url.pathname.startsWith("/_vercel/")
      ) {
        unexpected.push(url.pathname);
      }
      await route.continue();
    });
    await page.setViewportSize(
      consent ? { width: 1280, height: 900 } : { width: 320, height: 700 },
    );
    await page.goto("/community");
    const country = page.getByRole("combobox");
    await expect(country).toHaveValue("");
    await expect(country.locator("option")).toHaveCount(250);
    await expect(page.getByRole("radio")).toHaveCount(4);
    await expect(page.getByRole("checkbox")).not.toBeChecked();
    await expect(page.locator("input:checked")).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await country.selectOption("CR");
    await page.getByRole("radio", { name: "Building or contributing" }).check();
    if (consent) await page.getByRole("checkbox").check();
    expect(posts).toHaveLength(0);
    await page.getByRole("button", { name: "Send check-in" }).click();
    await expect(page.getByRole("status")).toContainText(
      consent ? "review your country" : "response is private",
    );
    const code = await page.locator("code").innerText();
    expect(posts).toEqual([
      {
        action: "submit",
        code,
        country: "CR",
        activity: "building",
        mapConsent: consent,
      },
    ]);

    await page.reload();
    await page
      .getByRole("button", { name: "Remove a previous check-in" })
      .click();
    await page.getByLabel("Removal code").fill(code);
    await page.getByRole("button", { name: "Confirm removal" }).click();
    await expect(page.getByRole("status")).toContainText("Check-in removed");
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual({ action: "withdraw", code });
    expect(unexpected).toEqual([]);
    expect(page.url()).toBe(origin.origin + "/community");
  });
}
