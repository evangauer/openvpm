import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import postgres from "postgres";

test.skip(
  process.env.SCRIBE_UI_E2E !== "1",
  "Explicit disposable synthetic server/database required; provider responses are simulated in this UI suite",
);

function wav() {
  // Browser decodes a real short non-silent WAV; the adapter text is explicitly simulated.
  const samples = 16000,
    bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++)
    bytes.writeInt16LE(
      Math.round(7000 * Math.sin((2 * Math.PI * 440 * i) / 16000)),
      44 + i * 2,
    );
  return { name: "fictional-tone.wav", mimeType: "audio/wav", buffer: bytes };
}
async function adapter(page: Page) {
  const draftInputs: any[] = [],
    audioInputs: any[] = [];
  let delayDraft = false,
    delayAudio = false,
    failAudio = false,
    failDraft = false;
  let releaseDraft: (() => void) | undefined,
    releaseAudio: (() => void) | undefined;
  await page.route("**/api/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const names = url.pathname.split("/api/trpc/")[1]!.split(",");
    const procedure = names.find((n) =>
      ["scribe.draftFromTranscript", "scribe.transcribeSegment"].includes(n),
    );
    if (procedure) {
      const body = route.request().postDataJSON();
      const input = body["0"]?.json ?? body.json;
      if (procedure === "scribe.draftFromTranscript") {
        draftInputs.push(input);
        if (failDraft) {
          failDraft = false;
          const error = {
            error: {
              json: {
                message: "Simulated draft outage",
                code: -32603,
                data: {
                  code: "INTERNAL_SERVER_ERROR",
                  httpStatus: 500,
                  path: procedure,
                },
              },
            },
          };
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify(
              url.searchParams.has("batch") ? [error] : error,
            ),
          });
          return;
        }
        if (delayDraft) {
          delayDraft = false;
          await new Promise<void>((r) => {
            releaseDraft = r;
          });
        }
      } else {
        audioInputs.push(input);
        if (delayAudio) {
          delayAudio = false;
          await new Promise<void>((r) => {
            releaseAudio = r;
          });
        }
        if (failAudio) {
          const error = {
            error: {
              json: {
                message: "Simulated transcription outage",
                code: -32603,
                data: {
                  code: "INTERNAL_SERVER_ERROR",
                  httpStatus: 500,
                  path: procedure,
                },
              },
            },
          };
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify(
              url.searchParams.has("batch") ? [error] : error,
            ),
          });
          return;
        }
      }
      const data =
        procedure === "scribe.transcribeSegment"
          ? {
              text: "Simulated audio addition: no diarrhea; confirm the follow-up before sharing.",
            }
          : {
              subjective: `Simulated draft for ${input.patientName || "unnamed pet"}: no vomiting.`,
              objective: "Weight: 4.8 kg.",
              assessment: "[Clinician assessment required]",
              plan: "Confirm follow-up before sharing.",
            };
      const output = { result: { data: { json: data } } };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(url.searchParams.has("batch") ? [output] : output),
      });
      return;
    }
    if (names.includes("scribe.availability")) {
      const response = await route.fetch();
      const body = await response.json();
      const list = Array.isArray(body) ? body : [body];
      const index = names.indexOf("scribe.availability");
      const actual = list[index].result.data.json;
      // Assert the real session/role/rollout/practice opt-in first; replace only unavailable provider capabilities.
      expect(actual.available).toBe(true);
      expect(actual.enabled).toBe(true);
      list[index].result.data.json = {
        ...actual,
        configured: true,
        canRecord: true,
      };
      await route.fulfill({
        response,
        body: JSON.stringify(Array.isArray(body) ? list : list[0]),
      });
      return;
    }
    await route.continue();
  });
  return {
    draftInputs,
    audioInputs,
    failDraft: () => {
      failDraft = true;
    },
    holdDraft: () => {
      delayDraft = true;
    },
    holdAudio: () => {
      delayAudio = true;
    },
    releaseDraft: () => releaseDraft?.(),
    releaseAudio: () => releaseAudio?.(),
    failAudio: (value: boolean) => {
      failAudio = value;
    },
  };
}
async function decision(
  page: Page,
  action: () => Promise<unknown>,
  accept: boolean,
) {
  const seen = page.waitForEvent("dialog").then(async (d) => {
    expect(d.type()).toBe("confirm");
    if (accept) await d.accept();
    else await d.dismiss();
  });
  await action();
  await seen;
}
test("synthetic provider adapter: revision-bound copying, deliberate replacement, audio recovery and discard", async ({
  page,
  context,
}) => {
  const url = process.env.SCRIBE_UI_DATABASE_URL;
  if (
    !url ||
    !["localhost", "127.0.0.1"].includes(new URL(url).hostname) ||
    !/^\/openvpm_workflow_e2e_[a-z0-9]+$/.test(new URL(url).pathname)
  )
    throw Error("Disposable workflow database required");
  const db = postgres(url, { max: 1 });
  const practice = randomUUID(),
    user = randomUUID(),
    email = `scribe-${user}@example.invalid`;
  try {
    await db`insert into practices(id,name,timezone,settings) values(${practice},'Fictional Scribe Review Clinic','UTC',${db.json({ scribe: { enabled: true } })})`;
    await db`insert into users(id,practice_id,name,email,password_hash,role,email_verified_at) select ${user},${practice},'Fictional Reviewing Clinician',${email},password_hash,'veterinarian',now() from users where email='admin@neighborhoodvet.example.com' and deleted_at is null`;
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.addInitScript(() => {
      localStorage.setItem("openvpm.cookie-consent.v1", "essential");
      sessionStorage.setItem("ovpm_verify_email_dismissed", "1");
    });
    await page.goto("/login");
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill("password123");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL((u) => ["/", "/dashboard"].includes(u.pathname));
    const fake = await adapter(page);
    await page.goto("/scribe");
    const transcript = page.getByRole("textbox", { name: "Visit transcript" }),
      name = page.getByRole("textbox", { name: "Patient name" }),
      species = page.getByRole("textbox", { name: "Species" }),
      subjective = page.getByRole("textbox", {
        name: "Subjective",
        exact: true,
      });
    await name.fill("Maple");
    await species.fill("canine");
    await transcript.fill(
      "Maple weighs 4.7 kg. Correction: 4.8 kg. No vomiting. Confirm follow-up before sharing.",
    );
    await page.getByRole("button", { name: "Draft note", exact: true }).click();
    await expect(subjective).toContainText("Maple");
    await page
      .getByRole("button", { name: "Copy full note", exact: true })
      .click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain("Maple");
    await transcript.fill(
      (await transcript.inputValue()) + " Later addition: no diarrhea.",
    );
    await expect(
      page.getByRole("alert").filter({ hasText: "patient details changed" }),
    ).toBeVisible();
    for (const section of ["Subjective", "Objective", "Assessment", "Plan"])
      await expect(
        page.getByRole("button", { name: `Copy ${section}`, exact: true }),
      ).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Copy full note", exact: true }),
    ).toBeDisabled();
    const beforeUnload = page.waitForEvent("dialog").then(async (d) => {
      expect(d.type()).toBe("beforeunload");
      await d.dismiss();
    });
    await page.evaluate(() => {
      setTimeout(() => location.reload(), 0);
    });
    await beforeUnload;
    await expect(transcript).toContainText("Later addition");
    await decision(
      page,
      () =>
        page.getByRole("button", { name: "Start over", exact: true }).click(),
      false,
    );
    await expect(transcript).toContainText("Later addition");
    const openNavigation = page.getByRole("button", {
      name: "Open navigation",
      exact: true,
    });
    if (await openNavigation.isVisible()) await openNavigation.click();
    await decision(
      page,
      () => page.getByRole("link", { name: "Inbox", exact: true }).click(),
      false,
    );
    await expect(page).toHaveURL(/\/scribe$/);
    const closeNavigation = page
      .getByRole("button", { name: "Close navigation", exact: true })
      .last();
    if (await closeNavigation.isVisible()) await closeNavigation.click();
    await expect(transcript).toContainText("Later addition");
    await subjective.fill(
      "Clinician edits must survive a cancelled replacement.",
    );
    await decision(
      page,
      () =>
        page.getByRole("button", { name: "Draft again", exact: true }).click(),
      false,
    );
    expect(fake.draftInputs).toHaveLength(1);
    fake.holdDraft();
    await decision(
      page,
      () =>
        page.getByRole("button", { name: "Draft again", exact: true }).click(),
      true,
    );
    await expect.poll(() => fake.draftInputs.length).toBe(2);
    await expect(subjective).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Start over", exact: true }),
    ).toBeDisabled();
    await name.fill("Juniper");
    await species.fill("feline");
    fake.releaseDraft();
    await expect(subjective).toBeEnabled();
    await expect(subjective).toContainText("Maple");
    await expect(
      page.getByRole("button", { name: "Copy full note", exact: true }),
    ).toBeDisabled();
    await page
      .getByRole("button", { name: "Draft again", exact: true })
      .click();
    await expect(subjective).toContainText("Juniper");
    expect(fake.draftInputs.at(-1)).toMatchObject({
      patientName: "Juniper",
      species: "feline",
    });
    await subjective.fill("Keep this reviewed Juniper draft.");
    fake.failDraft();
    await decision(
      page,
      () =>
        page.getByRole("button", { name: "Draft again", exact: true }).click(),
      true,
    );
    await expect(
      page.getByRole("alert").filter({ hasText: "Simulated draft outage" }),
    ).toBeVisible();
    await expect(subjective).toHaveValue("Keep this reviewed Juniper draft.");
    await expect(subjective).toBeEnabled();
    const upload = page.getByLabel("Audio file of the visit", { exact: true });
    await upload.setInputFiles({
      name: "invalid.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("not audio"),
    });
    await expect(
      page.getByRole("alert").filter({ hasText: "could not be read as audio" }),
    ).toBeVisible();
    await expect(subjective).toHaveValue("Keep this reviewed Juniper draft.");
    expect(fake.draftInputs).toHaveLength(4);
    await decision(page, () => upload.setInputFiles(wav()), false);
    await expect(transcript).toContainText("Simulated audio addition");
    await expect(subjective).toHaveValue("Keep this reviewed Juniper draft.");
    expect(fake.draftInputs).toHaveLength(4);
    expect(fake.audioInputs[0]).toMatchObject({
      patientName: "Juniper",
      species: "feline",
    });
    expect(
      Buffer.from(fake.audioInputs[0].audio, "base64")
        .subarray(0, 4)
        .toString(),
    ).toBe("RIFF");
    // The automatic path can replace the draft only after explicit confirmation.
    fake.holdDraft();
    await decision(page, () => upload.setInputFiles(wav()), true);
    await expect.poll(() => fake.draftInputs.length).toBe(5);
    await expect(subjective).toBeDisabled();
    fake.releaseDraft();
    await expect(subjective).toBeEnabled();
    fake.failAudio(true);
    await upload.setInputFiles(wav());
    await expect(
      page.getByText(
        "Part of the recording could not be transcribed. It is kept on this page.",
      ),
    ).toBeVisible({ timeout: 20000 });
    const afterFailure = fake.audioInputs.length;
    fake.failAudio(false);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect
      .poll(() => fake.audioInputs.length)
      .toBeGreaterThan(afterFailure);
    await expect.poll(() => fake.draftInputs.length).toBe(6);
    fake.failAudio(true);
    await upload.setInputFiles(wav());
    await expect(
      page.getByRole("button", { name: "Skip this part", exact: true }),
    ).toBeVisible({ timeout: 20000 });
    await expect(name).toBeDisabled();
    await expect(species).toBeDisabled();
    await decision(
      page,
      () =>
        page
          .getByRole("button", { name: "Skip this part", exact: true })
          .click(),
      false,
    );
    await expect(
      page.getByRole("button", { name: "Skip this part", exact: true }),
    ).toBeVisible();
    await decision(
      page,
      () =>
        page
          .getByRole("button", { name: "Skip this part", exact: true })
          .click(),
      true,
    );
    await expect(
      page.getByRole("button", { name: "Skip this part", exact: true }),
    ).toHaveCount(0);
    fake.failAudio(false);
    // Reset must invalidate a pending audio result, even if it arrives later.
    await expect(
      page.getByRole("button", { name: "Start over", exact: true }),
    ).toBeEnabled();
    fake.holdAudio();
    const count = fake.audioInputs.length;
    await upload.setInputFiles(wav());
    await expect.poll(() => fake.audioInputs.length).toBe(count + 1);
    await expect(name).toBeDisabled();
    await expect(species).toBeDisabled();
    await decision(
      page,
      () =>
        page.getByRole("button", { name: "Start over", exact: true }).click(),
      true,
    );
    const discardedAudio = page.waitForResponse((r) =>
      r.url().includes("scribe.transcribeSegment"),
    );
    fake.releaseAudio();
    await discardedAudio;
    await expect(transcript).toHaveValue("");
    await expect(name).toHaveValue("");
    await expect(subjective).toHaveCount(0);
    await transcript.fill("Fresh typed visit after discarding the audio.");
    await page.getByRole("button", { name: "Draft note", exact: true }).click();
    await expect(subjective).toBeVisible();
    // SuperJSON represents an undefined optional field as JSON null plus metadata.
    expect(fake.draftInputs.at(-1).recordingKey ?? undefined).toBeUndefined();
    await decision(
      page,
      () =>
        page.getByRole("button", { name: "Start over", exact: true }).click(),
      true,
    );
    await page
      .getByRole("button", { name: "Record the visit", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Everyone agrees, start recording" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(transcript).toHaveValue("");
    await page.reload();
    await expect(transcript).toHaveValue("");
    const [row] =
      await db`select count(*)::int as count from soap_notes where practice_id=${practice}`;
    expect(row!.count).toBe(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await db.end();
  }
});
