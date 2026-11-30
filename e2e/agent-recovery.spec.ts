import { test, expect, type Page } from "@playwright/test";
const enabled = process.env.AGENT_UI_E2E === "1";
test.skip(
  !enabled,
  "Opt-in synthetic UI adapter test against an explicitly selected local server",
);
const pet1 = "11111111-1111-4111-8111-111111111111",
  pet2 = "22222222-2222-4222-8222-222222222222";
const refs = [pet1, pet2].map((id) => ({
  id,
  kind: "patient",
  tool: "find_patients",
}));
const entities = refs.map((ref, i) => ({
  ...ref,
  patientId: ref.id,
  label: "Milo",
  species: i ? "feline" : "canine",
  ownerName: i ? "Second fictional household" : "First fictional household",
}));
async function login(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("openvpm.cookie-consent.v1", "essential");
    sessionStorage.setItem("ovpm_verify_email_dismissed", "1");
  });
  await page.goto("/login");
  await page.getByLabel("Email").fill("admin@neighborhoodvet.example.com");
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => url.pathname !== "/login");
}
async function fixture(page: Page) {
  const requests: any[] = [];
  let release: (() => void) | undefined;
  let delay = false;
  await page.route("**/api/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const paths = url.pathname.split("/api/trpc/")[1]!.split(",");
    if (paths.includes("agent.run")) {
      const body = route.request().postDataJSON();
      const input = body["0"]?.json ?? body.json;
      requests.push(input);
      if (delay)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      const output = {
        text: "**Milo**\n- The two fictional patients remain distinct.\n- <img src=https://example.invalid/track onerror=alert(1)>\nUse the named patient buttons.",
        toolCalls: [
          {
            name: "get_patient_summary",
            input: { patientId: pet2 },
            result: {
              patient: { name: "Milo" },
              timezone: "America/New_York",
              latestWeight: {
                source: "weight_history",
                weightKg: "4.000",
                recordedAt: "2026-01-01T14:00:00.000Z",
              },
              latestVitals: null,
            },
          },
        ],
        context: {
          references: refs,
          selectedPatientId:
            input.conversationContext?.selectedPatientId ?? null,
        },
        entities,
        iterations: 1,
        stopReason: "stop",
      };
      const result = { result: { data: { json: output } } };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(url.searchParams.has("batch") ? [result] : result),
      });
      return;
    }
    if (paths.includes("agent.status")) {
      const response = await route.fetch();
      const body = await response.json();
      const values = Array.isArray(body) ? body : [body];
      const index = paths.indexOf("agent.status");
      values[index] = {
        result: {
          data: {
            json: {
              configured: true,
              hosted: false,
              canUseAi: true,
              needsBillingSetup: false,
              accessMessage: null,
              tools: [],
            },
          },
        },
      };
      await route.fulfill({
        response,
        body: JSON.stringify(Array.isArray(body) ? values : values[0]),
      });
      return;
    }
    await route.continue();
  });
  return {
    requests,
    delayNext: () => {
      delay = true;
    },
    release: () => release?.(),
  };
}
test.beforeEach(async ({ page }) => {
  const base = new URL(process.env.PLAYWRIGHT_BASE_URL!);
  if (
    !["localhost", "127.0.0.1"].includes(base.hostname) ||
    !process.env.AGENT_UI_E2E_PRACTICE_ID
  )
    throw new Error("Explicit local fixture practice required");
  await login(page);
  const response = await page.request.get("/api/trpc/auth.me");
  const result = await response.json();
  expect(
    result.result.data.json.practiceId,
    "Server must use the explicitly selected synthetic clinic",
  ).toBe(process.env.AGENT_UI_E2E_PRACTICE_ID);
});
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

test("synthetic adapter: context, safe formatting, navigation/reload, source recovery and one-run permission", async ({
  page,
}) => {
  const fake = await fixture(page);
  let externalRequests = 0;
  page.on("request", (request) => {
    if (request.url().includes("example.invalid")) externalRequests++;
  });
  await page.goto("/agent");
  const composer = page.getByRole("textbox", { name: "Message the Agent" });
  await expect(composer).toBeEnabled();
  await composer.fill("Find both fictional pets named Milo");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByLabel("Chart sources for Milo")).toContainText(
    "Weight history",
  );
  await expect(
    page.locator("strong").filter({ hasText: "Milo" }),
  ).toBeVisible();
  expect(externalRequests).toBe(0);
  const cat = page.getByRole("button", {
    name: /Milo · feline Second fictional household/,
  });
  await cat.click();
  const writes = page.getByRole("checkbox", {
    name: "Allow writes: appointments and patient vitals",
  });
  await writes.check();
  await composer.fill("Record the selected cat's measurement");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(writes).not.toBeChecked();
  expect(fake.requests.at(-1).allowWrites).toBe(true);
  expect(fake.requests.at(-1).conversationContext.selectedPatientId).toBe(pet2);
  await composer.fill("A draft follow-up for the fictional cat");
  await page.goto("/patients");
  await page.goto("/agent");
  await expect(composer).toHaveValue("A draft follow-up for the fictional cat");
  await expect(page.getByLabel("Chart sources for Milo").first()).toContainText(
    "America/New_York",
  );
  await expect(writes).not.toBeChecked();
  await expect(writes).toBeDisabled();
  await expect(cat).toHaveCount(0); // Stale recovered labels are never current write choices.
  await page.reload();
  await expect(composer).toHaveValue("A draft follow-up for the fictional cat");
  await expect(page.getByLabel("Chart sources for Milo").first()).toContainText(
    "4.000 kg",
  );
  const width = await page.evaluate(() => ({
    width: window.innerWidth,
    content: document.documentElement.scrollWidth,
  }));
  expect(width.content).toBeLessThanOrEqual(width.width);
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Clear conversation" }).click();
  await expect(composer).toHaveValue("");
  await expect(page.getByLabel("Chart sources for Milo")).toHaveCount(0);
});
test("synthetic adapter: clearing an in-flight run prevents its late answer from returning", async ({
  page,
}) => {
  const fake = await fixture(page);
  fake.delayNext();
  await page.goto("/agent");
  const composer = page.getByRole("textbox", { name: "Message the Agent" });
  await composer.fill("Delayed fictional request");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => fake.requests.length).toBe(1);
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Clear conversation" }).click();
  fake.release();
  await expect(composer).toBeEnabled();
  await expect(page.getByLabel("Chart sources for Milo")).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel("Chart sources for Milo")).toHaveCount(0);
});
test("a subsequent login cannot restore the prior login's conversation", async ({
  page,
}) => {
  await fixture(page);
  await page.goto("/agent");
  const composer = page.getByRole("textbox", { name: "Message the Agent" });
  await composer.fill("Prior login confidential fictional draft");
  // Exercise the real session endpoint and real login nonce; no provider calls occur.
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  await page.request.post("/api/auth/signout", {
    form: { csrfToken: csrf.csrfToken, callbackUrl: "/login", json: "true" },
  });
  await login(page);
  await page.goto("/agent");
  await expect(composer).toBeEnabled();
  await expect(composer).toHaveValue("");
  await expect(
    page.getByText("Prior login confidential fictional draft"),
  ).toHaveCount(0);
});
