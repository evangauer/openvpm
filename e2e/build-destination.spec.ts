import { test, expect } from "@playwright/test";
import { createHmac, randomUUID } from "node:crypto";
import postgres from "postgres";

test.skip(process.env.BUILD_DESTINATION_UI_E2E !== "1", "Requires an isolated hosted-config server with no provider credentials");
test("saved signup retains its tool through local reload and authenticated resume", async ({ page, browser, baseURL }) => {
  const url = process.env.AUTH_DESTINATION_UI_DATABASE_URL, secret = process.env.EMAIL_PREFERENCE_SIGNING_SECRET;
  if (!url || !["localhost", "127.0.0.1"].includes(new URL(url).hostname) || !/^\/openvpm_workflow_e2e_[a-z0-9]+$/.test(new URL(url).pathname) || !secret) throw Error("Explicit disposable workflow database and local signing secret required");
  const db = postgres(url, { max: 1 });
  const email = `build-destination-${randomUUID()}@example.invalid`, next = "/settings?tab=booking";
  let lead: string | undefined;
  const restored = await browser.newPage({ baseURL, viewport: page.viewportSize()!, timezoneId: "UTC" });
  try {
    await page.addInitScript(() => {
      localStorage.setItem("openvpm.cookie-consent.v1", "essential");
      if (!localStorage.getItem("openvpm_build_v1")) localStorage.setItem("openvpm_build_v1", JSON.stringify({ scene: 3, state: {
        practiceType: "companion", currentSystem: "paper", clinicName: "Fictional Resume Clinic", brandColor: "#0d9488", services: [{ name: "Fictional Exam", price: 65, on: true }],
      } }));
    });
    await page.goto(`/start?next=${encodeURIComponent(next + "&patientId=private")}`);
    await page.getByLabel("Save Fictional Resume Clinic's progress", { exact: true }).fill(email);
    const saved = page.waitForResponse(r => r.url().includes("/api/growth/build-save") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect((await saved).status()).toBe(200);
    await expect(page.getByText(`Fictional Resume Clinic's progress is saved for ${email}.`)).toBeVisible();
    const [row] = await db`select id,build_progress from growth_leads where email=${email}`;
    lead = row.id;
    expect(row.build_progress.state.next).toBe(next);
    expect(JSON.stringify(row.build_progress)).not.toContain("private");
    await page.goto("/start");
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("openvpm_build_v1") || "{}").state?.next)).toBe(next);
    // Use the application's documented signed resume format, with this local
    // server's random synthetic secret. No email is sent or claimed delivered.
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify({ v: 1, practiceId: lead, iat: now, exp: now + 3600 })).toString("base64url");
    const token = `${payload}.${createHmac("sha256", secret).update(`openvpm.build-resume.v1.${payload}`).digest("base64url")}`;
    await restored.goto(`/start?resume=${encodeURIComponent(token)}`);
    await expect.poll(() => restored.evaluate(() => JSON.parse(localStorage.getItem("openvpm_build_v1") || "{}").state?.next)).toBe(next);
    for (let i = 2; i >= 0; i--) {
      await restored.getByRole("button", { name: "Back", exact: true }).click();
      await expect(restored.locator('[role="progressbar"]')).toHaveAttribute("aria-valuenow", String(i + 1));
    }
    await expect(restored.getByRole("link", { name: "Already have an account? Sign in", exact: true })).toHaveAttribute("href", `/login?next=${encodeURIComponent(next)}`);
    // Advance the real restored walkthrough to the checkout form. The only
    // intercepted write is registration, before any account or Checkout exists.
    for (let i = 0; i < 8; i++) {
      await restored.getByRole("button", { name: i === 7 ? "See my clinic" : "Continue", exact: true }).click();
      if (i === 3) await restored.getByRole("button", { name: "Continue anyway", exact: true }).click();
      await expect(restored.locator('[role="progressbar"]')).toHaveAttribute("aria-valuenow", String(i + 2));
    }
    await restored.getByLabel("Work email", { exact: true }).fill(email);
    await restored.getByLabel("Password", { exact: true }).fill("fictional-password123");
    await restored.getByLabel("Clinic country", { exact: true }).selectOption("US");
    let submitted: unknown;
    await restored.route("**/api/trpc/auth.register*", async route => { submitted = route.request().postDataJSON(); await route.abort("failed"); });
    await restored.getByRole("button", { name: "Start free trial", exact: true }).click();
    await expect.poll(() => JSON.stringify(submitted)).toContain('"next":"/settings?tab=booking"');
    const [count] = await db`select count(*)::int n from users where email=${email}`;
    expect(count.n).toBe(0);
  } finally {
    // This synthetic saved lead is not eligible for any later follow-up.
    if (lead) await db`update growth_leads set deleted_at=now() where id=${lead}`;
    await restored.close(); await db.end();
  }
});
