import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";

// Use a disposable local database, hosted billing with preview at 100%,
// and no email or billing credentials. This test creates a fresh clinic.
test.skip(
  process.env.FIRST_VISIT_E2E !== "1",
  "Local first-visit fixture only",
);

test("first booking carries the exact patient through setup and saves its owner", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const origin = new URL(baseURL!);
  const database = new URL(process.env.DATABASE_URL!);
  if (
    ![origin, database].every((url) =>
      ["localhost", "127.0.0.1"].includes(url.hostname),
    ) ||
    !database.pathname.startsWith("/openvpm_workflow_e2e_") ||
    process.env.HOSTED_PREVIEW_PERCENT !== "100"
  )
    throw new Error("Use a disposable local hosted preview clinic");
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin.origin
      ? route.continue()
      : route.abort(),
  );
  const onboarding = async () => {
    const response = await page.request.get(
      "/api/trpc/settings.onboardingStatus",
    );
    expect(response.ok()).toBe(true);
    return (await response.json()).result.data.json;
  };
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await page.goto("/register");
  await page.locator("#practiceName").fill("Synthetic Test Veterinary");
  await page.locator("#email").fill(`audit-${randomUUID()}@example.com`);
  await page.locator("#country").selectOption("US");
  await page.locator("#password").fill(`Test-${randomUUID()}`);
  await button("Build my workspace").click();
  await button("Build my first day").click();
  await page.locator("#ob-owner-role").selectOption("veterinarian");
  await button("Continue").click();
  await page.getByRole("button", { name: /Keep the sample data/ }).click();
  await button("Continue").click();
  await button("Add the first real client").click();
  await page.locator("#firstName").fill("Jamie");
  await page.locator("#lastName").fill("Example");
  await button("Create Client").click();
  // Biscuit is also a seeded pet, with a different owner.
  await page.locator("#name").fill("Biscuit");
  await button("Create Patient").click();
  await expect(page.locator("output#new-appointment-patient")).toContainText(
    "Biscuit",
  );
  await expect(
    page.getByText("Client: Jamie Example", { exact: true }),
  ).toBeVisible();
  const handoff = new URL(page.url());
  expect(handoff.searchParams.has("patient")).toBe(false);
  const id = handoff.searchParams.get("patientId");
  expect(id).toBeTruthy();
  expect(await onboarding()).toMatchObject({
    hasRealAppointment: false,
    nextRealAppointmentId: null,
  });

  await page
    .locator("#new-appointment-type")
    .selectOption({ label: "Wellness Exam (30 min)" });
  await page.locator("#new-appointment-doctor").selectOption({ index: 1 });
  await page.locator("#new-appointment-start").selectOption("16:30");
  const created = page.waitForResponse((r) =>
    r.url().includes("/api/trpc/appointments.create"),
  );
  await button("Save").click();
  const body = await (await created).json();
  const appointment = (Array.isArray(body) ? body[0] : body).result.data.json;
  expect(appointment.patientId).toBe(id);
  expect(appointment.clientId).toBeTruthy();
  expect(await onboarding()).toMatchObject({
    hasRealAppointment: true,
    nextRealAppointmentId: appointment.id,
  });
  await expect(page).toHaveURL(/\/schedule$/);
  await button("New Appointment").click();
  await expect(page.locator("input#new-appointment-patient")).toHaveValue("");
  await expect(button("Save")).toBeEnabled();
  await page.locator("#new-appointment-patient").fill("Biscuit");
  await expect(button("Save")).toBeDisabled();

  await page.goto(handoff.href);
  await button("Clear selected patient Biscuit").click();
  await expect(button("Save")).toBeDisabled();
  handoff.searchParams.set("patientId", randomUUID());
  await page.goto(handoff.href);
  await expect(page.getByText(/Couldn’t load the saved patient/)).toBeVisible();
  await expect(button("Save")).toBeDisabled();
  handoff.searchParams.delete("patientId");
  handoff.searchParams.set("patient", "Biscuit");
  await page.goto(handoff.href);
  await expect(page.locator("input#new-appointment-patient")).toHaveValue(
    "Biscuit",
  );
  await expect(button("Save")).toBeDisabled();
  await page.locator("input#new-appointment-patient").click();
  await page.getByRole("button", { name: /Biscuit.*Owner: Jamie Example/ }).click();
  await expect(
    page.getByText("Client: Jamie Example", { exact: true }),
  ).toBeVisible();
  await expect(button("Save")).toBeEnabled();
});
