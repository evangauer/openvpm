import { randomBytes, randomUUID } from "node:crypto";
import {
  test, expect, login, rpc, internal, serviceStatus,
  publishSyntheticLocation, completeSyntheticCall, configuredLocation,
} from "../scripts/receptionist-browser-fixtures";

// The ordinary suite must never attach these destructive fixture resets to an
// arbitrary development server. Use playwright.receptionist.config.ts.
test.skip(!process.env.RECEPTIONIST_E2E_FIXTURE, "Requires the isolated receptionist acceptance fixture.");

test("a practice saves a draft, reviews a test, publishes and pauses without exposing unapproved edits", async ({ page, clinic }, info) => {
  const location = clinic.practices[0]!.locations[0]!;
  await login(page, clinic);
  await page.goto("/receptionist?tab=settings");
  await expect(page.getByRole("heading", { name: /receptionist/i }).first()).toBeVisible();
  const initial = await rpc(page.request, "getConfig", { locationId: location.id });
  expect(initial.data.config.enabled).toBe(false);
  expect(initial.data.publishedRevision).toBeNull();

  await page.getByRole("button", { name: /Practice information$/ }).click();
  await page.getByLabel(/^Opening greeting/).fill("Thank you for calling Harbor Clinic. I am the AI receptionist.");
  await page.getByLabel(/^Opening hours and after-hours directions/).fill("Monday to Friday, 9 AM to 5 PM UTC.");
  await page.getByLabel("Additional approved information", { exact: true }).fill("Take a message or appointment request. Staff confirm every appointment.");
  await page.getByLabel(/^Urgent and emergency contact instructions/).fill("For urgent concerns, contact your veterinarian or local emergency veterinary hospital.");
  await page.getByRole("button", { name: "Save draft & continue", exact: true }).click();
  await expect.poll(async () => (await rpc(page.request, "getConfig", { locationId: location.id })).data.config.hours).toBe("Monday to Friday, 9 AM to 5 PM UTC.");
  await page.reload();
  await page.getByRole("button", { name: /Practice information$/ }).click();
  await expect(page.getByLabel(/^Opening hours and after-hours directions/)).toHaveValue("Monday to Friday, 9 AM to 5 PM UTC.");
  const draft = await rpc(page.request, "getConfig", { locationId: location.id });
  const blocked = await rpc(page.request, "publish", { locationId: location.id, expectedRevision: draft.data.revision }, true);
  expect(blocked.response.ok()).toBe(false);
  expect(blocked.error?.data?.code).toBe("PRECONDITION_FAILED");
  const unknownCaller = await internal(page.request, clinic, {
    action: "admit", providerCallId: `synthetic-${randomUUID()}`, webhookEventId: `synthetic-${randomUUID()}`,
    workerId: "synthetic-browser-acceptance", admissionToken: randomBytes(32).toString("hex"),
    calledNumber: location.phone, callerNumber: "+12025550188",
  });
  expect(unknownCaller.status).toBe("denied");

  await serviceStatus(page.request, clinic);
  await page.reload();
  await page.getByRole("button", { name: /Make a test call$/ }).click();
  await page.getByLabel("Your test caller number", { exact: true }).fill(clinic.testCallerNumber);
  await page.getByRole("button", { name: "Open test window", exact: true }).click();
  await expect.poll(async () => (await rpc(page.request, "getConfig", { locationId: location.id })).data.testWindow?.callerNumber).toBe(clinic.testCallerNumber);
  const callId = await completeSyntheticCall(page.request, clinic, location);
  await page.reload();
  await page.getByRole("button", { name: /Make a test call$/ }).click();
  await page.getByLabel("Completed test call", { exact: true }).selectOption(callId);
  for (const label of ["The greeting and AI disclosure were clear, and interruptions worked.", "Hours, practice answers, and emergency directions matched our approved information.", "The caller's message and contact details appeared correctly in the inbox.", "The receptionist captured a request without promising a confirmed appointment."]) {
    await page.getByLabel(label, { exact: true }).check();
  }
  await page.getByRole("button", { name: "Approve test call", exact: true }).click();
  await expect.poll(async () => (await rpc(page.request, "getConfig", { locationId: location.id })).data.approvedTest?.callId).toBe(callId);
  await page.getByRole("button", { name: "Activate receptionist", exact: true }).click();
  await expect.poll(async () => (await rpc(page.request, "getConfig", { locationId: location.id })).data.config.enabled).toBe(true);
  await page.screenshot({ path: info.outputPath("receptionist-published.png"), fullPage: true });

  await page.getByRole("button", { name: /Practice information$/ }).click();
  await page.getByLabel(/^Opening greeting/).fill("Unapproved new greeting that must remain a draft.");
  await page.getByRole("button", { name: "Save draft & continue", exact: true }).click();
  await expect.poll(async () => (await rpc(page.request, "getConfig", { locationId: location.id })).data.config.greeting).toBe("Unapproved new greeting that must remain a draft.");
  const latest = await rpc(page.request, "getConfig", { locationId: location.id });
  expect(latest.data.hasUnpublishedChanges).toBe(true);
  const [stored] = await clinic.sql`select enabled, greeting, published_config, published_revision, draft_revision from receptionist_configs where location_id = ${location.id}`;
  expect(stored!.enabled).toBe(true);
  expect(stored!.greeting).toBe("Unapproved new greeting that must remain a draft.");
  expect(stored!.published_config.greeting).toBe("Thank you for calling Harbor Clinic. I am the AI receptionist.");
  expect(stored!.published_revision).toBeLessThan(stored!.draft_revision);
  const liveCallId = await completeSyntheticCall(page.request, clinic, location, { caller: "+12025550187" });
  const [liveCall] = await clinic.sql`select mode, config_snapshot from receptionist_calls where id = ${liveCallId}`;
  expect(liveCall!.mode).toBe("live");
  expect(liveCall!.config_snapshot.greeting).toBe("Thank you for calling Harbor Clinic. I am the AI receptionist.");
  await page.getByRole("button", { name: "Pause receptionist", exact: true }).click();
  await expect.poll(async () => (await rpc(page.request, "getConfig", { locationId: location.id })).data.config.enabled).toBe(false);
});

test("unsaved drafts are protected and saving keeps tab and browser-back navigation usable", async ({ page, clinic }) => {
  const location = clinic.practices[0]!.locations[0]!;
  await login(page, clinic);
  await configuredLocation(page.request, clinic, location);
  await page.goto("/receptionist?tab=settings");
  await page.getByRole("button", { name: /Practice information$/ }).click();
  const greeting = page.getByLabel(/^Opening greeting/);
  await greeting.fill("A synthetic draft with navigation protection.");
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("link", { name: "Calls & messages", exact: true }).click();
  await expect(page).toHaveURL(/tab=settings/);
  await expect(greeting).toHaveValue("A synthetic draft with navigation protection.");
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByLabel("Practice location", { exact: true }).selectOption(clinic.practices[0]!.locations[1]!.id);
  await expect(page.getByLabel("Practice location", { exact: true })).toHaveValue(location.id);
  await expect(greeting).toHaveValue("A synthetic draft with navigation protection.");
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: /Make a test call$/ }).click();
  await expect(greeting).toHaveValue("A synthetic draft with navigation protection.");

  await page.getByRole("button", { name: "Save draft & continue", exact: true }).click();
  await expect(page.getByText("Try a call before going live", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Calls & messages", exact: true }).click();
  await expect(page).toHaveURL(/tab=calls/);
  await expect(page.getByLabel("Search calls", { exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/tab=settings/);
  await page.getByRole("button", { name: /Practice information$/ }).click();
  await expect(greeting).toHaveValue("A synthetic draft with navigation protection.");
  await greeting.fill("Discard this synthetic edit.");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("link", { name: "Calls & messages", exact: true }).click();
  await expect(page).toHaveURL(/tab=calls/);
  const stored = await rpc(page.request, "getConfig", { locationId: location.id });
  expect(stored.data.config.greeting).toBe("A synthetic draft with navigation protection.");
});

test("front desk finds, owns and resolves an appointment request with a durable follow-up history", async ({ page, browser, clinic }, info) => {
  const location = clinic.practices[0]!.locations[0]!;
  const second = clinic.practices[0]!.locations[1]!;
  await login(page, clinic);
  await publishSyntheticLocation(page.request, clinic, location);
  await publishSyntheticLocation(page.request, clinic, second);
  const callId = await completeSyntheticCall(page.request, clinic, location, {
    caller: "+12025550181", callerName: "Synthetic Appointment Caller", appointment: true,
    body: "Please call back about an appointment for Synthetic pet tomorrow afternoon.",
  });
  await completeSyntheticCall(page.request, clinic, second, { caller: "+12025550182", callerName: "Synthetic Westside Caller", body: "Synthetic Westside question." });
  const context = await browser.newContext({ baseURL: clinic.baseURL });
  const frontdesk = await context.newPage();
  try {
    await login(frontdesk, clinic, clinic.accounts[1]);
    await frontdesk.goto("/receptionist?tab=calls");
    await frontdesk.getByLabel("Search calls", { exact: true }).fill("Appointment Caller");
    await frontdesk.getByLabel("Location", { exact: true }).selectOption(location.id);
    const target = frontdesk.getByRole("link", { name: "Open call from Synthetic Appointment Caller", exact: true });
    await expect(target).toBeVisible();
    await expect(frontdesk.getByRole("link", { name: "Open call from Synthetic Westside Caller", exact: true })).toHaveCount(0);
    await target.click();
    await expect(frontdesk).toHaveURL(new RegExp(`call=${callId}`));
    await expect(frontdesk.getByText(/This request does not create an appointment/)).toBeVisible();
    await frontdesk.getByRole("link", { name: "Back to calls", exact: true }).click();
    await expect(frontdesk.getByLabel("Search calls", { exact: true })).toHaveValue("Appointment Caller");
    await expect(frontdesk.getByLabel("Location", { exact: true })).toHaveValue(location.id);
    await target.click();
    await frontdesk.getByLabel("Follow-up owner", { exact: true }).selectOption(clinic.accounts[1]!.id);
    await frontdesk.getByRole("button", { name: "Start follow-up", exact: true }).click();
    await frontdesk.getByLabel("Internal note", { exact: true }).fill("Synthetic follow-up: called back; awaiting the caller's preferred time.");
    await frontdesk.getByRole("button", { name: "Add note", exact: true }).click();
    await expect(frontdesk.getByLabel("Saved internal notes").getByText("Synthetic follow-up: called back; awaiting the caller's preferred time.", { exact: true })).toBeVisible();
    await frontdesk.reload();
    await expect(frontdesk.getByLabel("Follow-up owner", { exact: true })).toHaveValue(clinic.accounts[1]!.id);
    await expect(frontdesk.getByLabel("Saved internal notes").getByText("Synthetic follow-up: called back; awaiting the caller's preferred time.", { exact: true })).toBeVisible();
    await frontdesk.getByRole("button", { name: "Mark done", exact: true }).click();
    await expect(frontdesk.getByRole("button", { name: "Reopen follow-up", exact: true })).toBeVisible();
    const [done] = await clinic.sql`select followup_status, assignee_id, handled_by from receptionist_calls where id = ${callId}`;
    expect(done).toEqual({ followup_status: "done", assignee_id: clinic.accounts[1]!.id, handled_by: clinic.accounts[1]!.id });
    const notes = await clinic.sql`select actor_id, body from receptionist_activity where call_id = ${callId} and action = 'note'`;
    expect(notes).toEqual([{ actor_id: clinic.accounts[1]!.id, body: "Synthetic follow-up: called back; awaiting the caller's preferred time." }]);
    await frontdesk.screenshot({ path: info.outputPath("receptionist-follow-up.png"), fullPage: true });
    await frontdesk.getByRole("button", { name: "Reopen follow-up", exact: true }).click();
    await expect.poll(async () => (await clinic.sql`select followup_status from receptionist_calls where id = ${callId}`)[0]?.followup_status).toBe("open");
    await frontdesk.getByRole("link", { name: "Back to calls", exact: true }).click();
    await expect(target).toBeVisible();
  } finally { await context.close(); }
});

test("another session cannot replace unsaved draft edits or be overwritten by a stale save", async ({ page, browser, clinic }) => {
  const location = clinic.practices[0]!.locations[0]!;
  await login(page, clinic);
  await configuredLocation(page.request, clinic, location);
  await page.goto("/receptionist?tab=settings");
  await page.getByRole("button", { name: /Practice information$/ }).click();
  const greeting = page.getByLabel(/^Opening greeting/);
  await greeting.fill("Keep this unsaved synthetic draft from the first session.");
  const secondContext = await browser.newContext({ baseURL: clinic.baseURL });
  const secondPage = await secondContext.newPage();
  try {
    await login(secondPage, clinic);
    const latest = await rpc(secondPage.request, "getConfig", { locationId: location.id });
    const saved = await rpc(secondPage.request, "saveConfig", { ...latest.data.config, expectedRevision: latest.data.revision, greeting: "Synthetic greeting saved by the other session." }, true);
    expect(saved.response.ok(), JSON.stringify(saved.body)).toBe(true);
    // Wait for the real ten-second configuration refresh. It must surface a
    // conflict without remounting the editor and erasing local input.
    await expect(page.getByText("This draft was changed in another session.", { exact: true })).toBeVisible({ timeout: 25_000 });
    await expect(greeting).toHaveValue("Keep this unsaved synthetic draft from the first session.");
    await page.getByRole("button", { name: "Save draft & continue", exact: true }).click();
    await expect(page.getByText("Settings changed in another session. Reload before saving or publishing.", { exact: true })).toBeVisible();
    await expect(greeting).toHaveValue("Keep this unsaved synthetic draft from the first session.");
    const server = await rpc(page.request, "getConfig", { locationId: location.id });
    expect(server.data.config.greeting).toBe("Synthetic greeting saved by the other session.");
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.getByRole("button", { name: "Load latest draft", exact: true }).click();
    await expect(greeting).toHaveValue("Keep this unsaved synthetic draft from the first session.");
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Load latest draft", exact: true }).click();
    await expect(greeting).toHaveValue("Synthetic greeting saved by the other session.");
  } finally { await secondContext.close(); }
});

test("viewer and another practice cannot read or mutate receptionist records", async ({ page, browser, clinic }) => {
  const location = clinic.practices[0]!.locations[0]!;
  await login(page, clinic);
  const { callId } = await publishSyntheticLocation(page.request, clinic, location);
  for (const account of [clinic.accounts[2]!, clinic.accounts[3]!]) {
    const context = await browser.newContext({ baseURL: clinic.baseURL });
    const isolated = await context.newPage();
    try {
      await login(isolated, clinic, account);
      const call = await rpc(isolated.request, "getCall", { id: callId });
      expect(call.error?.data?.code).toBe(account.role === "viewer" ? "FORBIDDEN" : "NOT_FOUND");
      const config = await rpc(isolated.request, "getConfig", { locationId: location.id });
      expect(config.error?.data?.code).toBe(account.role === "viewer" ? "FORBIDDEN" : "NOT_FOUND");
      const pause = await rpc(isolated.request, "pause", { locationId: location.id }, true);
      expect(pause.error?.data?.code).toBe(account.role === "viewer" ? "FORBIDDEN" : "NOT_FOUND");
      await isolated.goto(`/receptionist?tab=calls&call=${callId}`);
      await expect(isolated.getByText("Synthetic callback request for browser acceptance.", { exact: true })).toHaveCount(0);
      await expect(isolated.getByLabel("Internal note", { exact: true })).toHaveCount(0);
      const result = await rpc(isolated.request, "listCalls", { limit: 25, offset: 0 });
      if (account.role === "viewer") expect(result.error?.data?.code).toBe("FORBIDDEN");
      else expect(result.data.items).toEqual([]);
    } finally { await context.close(); }
  }
  const [stored] = await clinic.sql`select enabled from receptionist_configs where location_id = ${location.id}`;
  expect(stored!.enabled).toBe(true);
});

test("mobile inbox exposes a readable request and follow-up controls without horizontal overflow", async ({ page, clinic }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const location = clinic.practices[0]!.locations[0]!;
  await login(page, clinic);
  await publishSyntheticLocation(page.request, clinic, location);
  await completeSyntheticCall(page.request, clinic, location, {
    caller: "+12025550183", callerName: "Synthetic Mobile Caller", appointment: true,
    body: "Synthetic mobile appointment request. Please call tomorrow morning.",
  });
  await page.goto("/receptionist?tab=calls");
  await page.getByRole("link", { name: "Open call from Synthetic Mobile Caller", exact: true }).click();
  await expect(page.getByLabel("Internal note", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark done", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await page.screenshot({ path: info.outputPath("receptionist-mobile.png"), fullPage: true });
  await page.goto("/receptionist?tab=overview");
  await expect(page.getByRole("heading", { name: "Practice locations", exact: true })).toBeVisible();
  await expect(page.getByText("This month's voice usage", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await page.screenshot({ path: info.outputPath("receptionist-mobile-overview.png"), fullPage: true });
  await page.goto("/receptionist?tab=usage");
  await expect(page.getByRole("heading", { name: "Voice usage", exact: true })).toBeVisible();
  await expect(page.getByText("2 calls this month, including 1 test call.", { exact: true })).toBeVisible();
  const summary = await rpc(page.request, "summary");
  expect(summary.data.usage.usedSeconds).toBe(80);
  await expect(page.getByText("1m 20s", { exact: true }).first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await page.screenshot({ path: info.outputPath("receptionist-mobile-usage.png"), fullPage: true });
});

for (const scenario of [
  { procedure: "getConfig", resource: "location setup", timeout: 25_000 },
  { procedure: "availability", resource: "receptionist status", timeout: 45_000 },
]) {
  test(`unsaved drafts stay mounted when ${scenario.procedure} polling and retry fail`, async ({ page, clinic }) => {
    const location = clinic.practices[0]!.locations[0]!;
    await login(page, clinic);
    await configuredLocation(page.request, clinic, location);
    await page.goto("/receptionist?tab=settings");
    await page.getByRole("button", { name: /Practice information$/ }).click();
    const greeting = page.getByLabel(/^Opening greeting/);
    const originalInput = await greeting.elementHandle();
    const savedGreeting = await greeting.inputValue();
    const draft = `Unsaved synthetic draft during a ${scenario.procedure} connection failure.`;
    await greeting.fill(draft);
    let failures = 0;
    let blockRefresh = true;
    let delayRecovery = false;
    let dialogs = 0;
    page.on("dialog", async (dialog) => { dialogs++; await dialog.dismiss(); });
    // Interrupt only real authenticated responses. No replacement data or
    // client query cache is injected, and mutations still reach the app.
    await page.route("**/api/trpc/**", async (route) => {
      if (route.request().url().includes(`receptionist.${scenario.procedure}`)) {
        if (blockRefresh) { failures++; await route.abort("failed"); return; }
        if (delayRecovery) { delayRecovery = false; await new Promise((resolve) => setTimeout(resolve, 2000)); }
      }
      await route.continue();
    });
    const warning = page.getByText(`We couldn't refresh ${scenario.resource}.`, { exact: true });
    const retry = page.getByRole("button", { name: `Retry ${scenario.resource}`, exact: true });
    await expect(warning).toBeVisible({ timeout: scenario.timeout });
    await expect(greeting).toHaveValue(draft);
    expect(await originalInput!.evaluate((node) => node.isConnected)).toBe(true);
    const beforeRetry = failures;
    await retry.click();
    await expect.poll(() => failures).toBeGreaterThan(beforeRetry);
    await expect(retry).toBeEnabled();
    await expect(greeting).toHaveValue(draft);
    expect(await originalInput!.evaluate((node) => node.isConnected)).toBe(true);
    expect(dialogs).toBe(0);
    const storedBeforeSave = await rpc(page.request, "getConfig", { locationId: location.id });
    expect(storedBeforeSave.data.config.greeting).toBe(savedGreeting);

    blockRefresh = false;
    delayRecovery = true;
    await retry.click();
    await expect(retry).toBeDisabled();
    await expect(greeting).toHaveValue(draft);
    expect(await originalInput!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(warning).toHaveCount(0);
    await expect(greeting).toHaveValue(draft);
    expect(await originalInput!.evaluate((node) => node.isConnected)).toBe(true);

    await page.getByRole("link", { name: "Calls & messages", exact: true }).click();
    await expect(page).toHaveURL(/tab=settings/);
    await expect(greeting).toHaveValue(draft);
    expect(dialogs).toBe(1);
    await page.getByRole("button", { name: "Save draft & continue", exact: true }).click();
    await expect(page.getByText("Try a call before going live", { exact: true })).toBeVisible();
    const storedAfterSave = await rpc(page.request, "getConfig", { locationId: location.id });
    expect(storedAfterSave.data.config.greeting).toBe(draft);
  });
}

test("an unsaved internal note survives failed call detail polling and retry", async ({ page, clinic }) => {
  const location = clinic.practices[0]!.locations[0]!;
  await login(page, clinic);
  const { callId } = await publishSyntheticLocation(page.request, clinic, location);
  await page.goto(`/receptionist?tab=calls&call=${callId}`);
  const note = page.getByLabel("Internal note", { exact: true });
  const draft = "Synthetic unsaved callback note must survive a dropped refresh.";
  await note.fill(draft);
  const originalInput = await note.elementHandle();
  let blockRefresh = true;
  let failures = 0;
  await page.route("**/api/trpc/**", async (route) => {
    if (blockRefresh && route.request().url().includes("receptionist.getCall")) { failures++; await route.abort("failed"); return; }
    await route.continue();
  });
  const warning = page.getByText("We couldn't refresh call details.", { exact: true });
  const retry = page.getByRole("button", { name: "Retry call details", exact: true });
  await expect(warning).toBeVisible({ timeout: 30_000 });
  await expect(note).toHaveValue(draft);
  expect(await originalInput!.evaluate((node) => node.isConnected)).toBe(true);
  const beforeRetry = failures;
  await retry.click();
  await expect.poll(() => failures).toBeGreaterThan(beforeRetry);
  await expect(retry).toBeEnabled();
  await expect(note).toHaveValue(draft);
  expect(await originalInput!.evaluate((node) => node.isConnected)).toBe(true);
  expect(await clinic.sql`select id from receptionist_activity where call_id = ${callId} and action = 'note'`).toHaveLength(0);
  blockRefresh = false;
  await retry.click();
  await expect(warning).toHaveCount(0);
  await expect(note).toHaveValue(draft);
  expect(await originalInput!.evaluate((node) => node.isConnected)).toBe(true);
  await page.getByRole("button", { name: "Add note", exact: true }).click();
  await expect(page.getByLabel("Saved internal notes").getByText(draft, { exact: true })).toBeVisible();
  const saved = await clinic.sql`select body from receptionist_activity where call_id = ${callId} and action = 'note'`;
  expect(saved).toEqual([{ body: draft }]);
});

test("test-call links use a known server record and review checks stay with that call", async ({ page, clinic }) => {
  const location = clinic.practices[0]!.locations[0]!;
  await login(page, clinic);
  await configuredLocation(page.request, clinic, location);
  const config = await rpc(page.request, "getConfig", { locationId: location.id });
  const started = await rpc(page.request, "startTest", { locationId: location.id, callerNumber: clinic.testCallerNumber, expectedRevision: config.data.revision }, true);
  expect(started.response.ok()).toBe(true);
  const originalCallId = await completeSyntheticCall(page.request, clinic, location);
  await page.goto("/receptionist?tab=settings");
  await page.getByRole("button", { name: /Make a test call$/ }).click();
  const selectedCall = page.getByLabel("Completed test call", { exact: true });
  const reviewLink = page.getByRole("link", { name: "Review test call in inbox", exact: true });
  const approve = page.getByRole("button", { name: "Approve test call", exact: true });
  const checks = page.getByRole("group", { name: "I checked this call and confirm:", exact: true }).getByRole("checkbox");
  await expect(selectedCall).toHaveValue(originalCallId);
  for (const checkbox of await checks.all()) await checkbox.check();
  await expect(approve).toBeEnabled();

  // A new completed call may become the default during polling. Attestations
  // about the original call must not silently approve the newly selected one.
  const newerCallId = await completeSyntheticCall(page.request, clinic, location);
  await expect(selectedCall).toHaveValue(newerCallId, { timeout: 25_000 });
  for (const checkbox of await checks.all()) await expect(checkbox).not.toBeChecked();
  await expect(approve).toBeDisabled();

  // Exercise the reported DOM source without injecting any HTML into the app.
  // A forged option must not become a route or an approval identifier.
  await selectedCall.evaluate((element) => {
    const select = element as HTMLSelectElement;
    const option = document.createElement("option");
    option.value = '<strong>unknown</strong>&tab=settings#forged';
    option.textContent = "Unrecognized synthetic selection";
    select.append(option);
    select.value = option.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(selectedCall).toHaveValue("");
  await expect(reviewLink).toHaveCount(0);
  await expect(approve).toBeDisabled();
  await expect(page.getByText("Choose an available completed test call before reviewing it.", { exact: true })).toBeVisible();

  await selectedCall.selectOption(originalCallId);
  const target = new URL((await reviewLink.getAttribute("href"))!, clinic.baseURL);
  expect(target.origin).toBe(clinic.baseURL);
  expect(target.pathname).toBe("/receptionist");
  expect([...target.searchParams.entries()]).toEqual([["tab", "calls"], ["call", originalCallId]]);
  for (const checkbox of await checks.all()) await checkbox.check();
  await approve.click();
  await expect.poll(async () => (await rpc(page.request, "getConfig", { locationId: location.id })).data.approvedTest?.callId).toBe(originalCallId);
});
