import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
test.skip(process.env.PORTAL_RECOVERY_UI_E2E !== "1", "Requires an explicitly selected disposable synthetic local database/server");
async function issue(page: Page, client: string) {
  await page.goto(`/clients/${client}`);
  const action = page.getByRole("button", { name: /^(Create Link|Reset Access)$/ });
  const reset = (await action.innerText()) === "Reset Access";
  await action.click();
  if (reset) await page.getByRole("button", { name: "Confirm Reset", exact: true }).click();
  const link = page.getByRole("link", { name: "Open", exact: true });
  await expect(link).toBeVisible();
  return new URL((await link.getAttribute("href"))!, page.url());
}
test("expired, consumed, rotated and malformed links provide clinic-only recovery without opening records", async ({ page }) => {
  const url = process.env.PORTAL_RECOVERY_UI_DATABASE_URL;
  if (!url || !["localhost", "127.0.0.1"].includes(new URL(url).hostname) || !/^\/openvpm_workflow_e2e_[a-z0-9]+$/.test(new URL(url).pathname)) throw Error("Disposable loopback workflow database required");
  const db = postgres(url, { max: 1 });
  try {
    // Each browser project is an independent synthetic drill. Keep real rate
    // enforcement enabled, but start its own local exchange budget afresh.
    await db`delete from rate_limit_buckets where key like 'portal-session:%'`;
    const [staff] = await db`select practice_id from users where email='admin@neighborhoodvet.example.com' and deleted_at is null`;
    const client = randomUUID(), other = randomUUID(), maple = randomUUID(), juniper = randomUUID(), suffix = randomUUID().slice(0, 8);
    await db`insert into clients(id,practice_id,first_name,last_name) values(${client},${staff.practice_id},'Casey',${'Recovery ' + suffix}),(${other},${staff.practice_id},'Other',${'Recovery ' + suffix})`;
    await db`insert into patients(id,practice_id,client_id,name,species) values(${maple},${staff.practice_id},${client},'Maple Recovery','canine'),(${juniper},${staff.practice_id},${client},'Juniper Recovery','feline')`;
    await page.addInitScript(() => { localStorage.setItem("openvpm.cookie-consent.v1", "essential"); sessionStorage.setItem("ovpm_verify_email_dismissed", "1"); });
    await page.goto("/login"); await page.getByLabel("Email").fill("admin@neighborhoodvet.example.com"); await page.getByLabel("Password").fill("password123");
    await page.getByRole("button", { name: "Sign in", exact: true }).click(); await page.waitForURL(url => url.pathname === "/");
    const expired = await issue(page, client);
    expect(expired.searchParams.get("clinic")).toMatch(/^pc1\./);
    await db`update clients set portal_access_token_expires_at=now()-interval '1 minute' where id=${client}`;
    async function recover(link: URL, contact = true) {
      const secret = link.pathname.split("/").pop()!;
      const response = await page.goto(link.toString());
      expect(response!.headers()["referrer-policy"]).toBe("no-referrer");
      expect(response!.headers()["x-robots-tag"]).toContain("noindex");
      expect(response!.headers()["cache-control"]).toContain("no-store");
      await page.getByRole("button", { name: "Continue securely" }).click();
      await page.waitForURL(url => url.pathname === "/portal/help");
      await expect(page.getByRole("heading", { name: "Get a new portal link" })).toBeVisible();
      expect(page.url()).not.toContain(secret);
      const body = await page.locator("body").innerText();
      for (const privateText of [secret, "Maple Recovery", "Juniper Recovery", suffix]) expect(body).not.toContain(privateText);
      if (contact) {
        await expect(page.getByRole("heading", { name: "Neighborhood Veterinary" })).toBeVisible();
        await expect(page.getByRole("link", { name: "(555) 867-5309", exact: true })).toHaveAttribute("href", "tel:5558675309");
      } else await expect(page.getByText("Use the clinic phone number or email on your appointment confirmation, invoice, or the clinic's website.")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => innerWidth));
    }
    await recover(expired);
    const context = expired.searchParams.get("clinic")!;
    const invalidSession = await page.request.post("/api/portal/session", { data: { token: context } });
    expect(invalidSession.status()).toBe(400);
    const [before] = await db`select count(*)::int n from portal_sessions where client_id=${client}`; expect(before.n).toBe(0);
    const consumed = await issue(page, client);
    await page.goto(consumed.toString()); await page.getByRole("button", { name: "Continue securely" }).click(); await page.waitForURL("/portal");
    await expect(page.getByText("Maple Recovery", { exact: true })).toBeVisible(); await expect(page.getByText("Juniper Recovery", { exact: true })).toBeVisible();
    await recover(consumed);
    const [after] = await db`select count(*)::int n from portal_sessions where client_id=${client}`; expect(after.n).toBe(1);
    const rotated = await issue(page, client), current = await issue(page, client);
    await recover(rotated);
    const [live] = await db`select count(*)::int n from portal_sessions where client_id=${client} and revoked_at is null`; expect(live.n).toBe(0);
    const malformed = new URL(current); malformed.pathname = `/portal/access/not-valid-${randomUUID()}`;
    await recover(malformed);
    const forged = new URL(malformed); forged.searchParams.set("clinic", context.replace(staff.practice_id, randomUUID()));
    await recover(forged, false);
    const legacy = new URL(malformed); legacy.search = ""; await recover(legacy, false);
    await page.goto(current.toString()); await page.getByRole("button", { name: "Continue securely" }).click(); await page.waitForURL("/portal");
    await expect(page.getByText("Maple Recovery", { exact: true })).toBeVisible();
    // A fresh household starts without the previous household's issued link.
    await page.goto(`/clients/${other}`);
    await expect(page.getByRole("button", { name: "Create Link", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
  } finally { await db.end(); }
});
