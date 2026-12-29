import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import * as schema from "../../../../packages/db/schema/index";
import { createRouter, type TRPCContext } from "../trpc";
import { disposableClinic } from "./helpers/disposable-clinic";
import type { FormAnswers } from "@/lib/forms";

/**
 * Visit forms against a real database with row-level security and the
 * restricted application role: build, publish, an owner's submission, filing
 * it to new client and patient records, and a booking page asking a form.
 */

const integration = process.env.FORMS_DB_INTEGRATION === "1" ? describe : describe.skip;

// Only the AI read of a paper page and the staff browser session are stubbed;
// storage is the local S3-compatible store (MinIO).
const mocks = vi.hoisted(() => ({
  readPaperForm: vi.fn(),
  activeStaff: vi.fn(),
  /** Each alert the router queued, as the outcome of really sending it. */
  alerts: [] as Promise<string>[],
  sendFormAlertEmail: vi.fn(async (_data: Record<string, unknown>) => ({ success: true, id: "email-1" })),
}));
vi.mock("@/lib/forms/paper", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/forms/paper")>()),
  readPaperForm: mocks.readPaperForm,
}));
vi.mock("@/lib/forms/staff-session", () => ({ activeStaff: mocks.activeStaff }));
// Alerts run for real against the database; only the email provider is stubbed.
vi.mock("@/lib/forms/alerts", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/forms/alerts")>();
  return {
    ...original,
    queueFormAlert: vi.fn((...args: Parameters<typeof original.sendFormAlert>) => {
      mocks.alerts.push(original.sendFormAlert(...args));
    }),
  };
});
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendFormAlertEmail: mocks.sendFormAlertEmail,
}));
vi.mock("@/lib/agent/runner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent/runner")>()),
  isAgentConfigured: () => true,
}));

/** A real 1×1 PNG, so the byte check passes. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function multipart(url: string, file: { name: string; type: string; bytes: Buffer }, fields: Record<string, string> = {}) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.append(key, value);
  body.append("file", new File([new Uint8Array(file.bytes)], file.name, { type: file.type }));
  return new NextRequest(url, { method: "POST", body, headers: { "x-forwarded-for": "198.51.100.7" } });
}

integration("Visit forms", () => {
  it("publishes a form, takes an owner's answers once, files them to the chart, and asks booking intake", async () => {
    const fixture = await disposableClinic();
    const originalUrl = process.env.DATABASE_URL;
    // The rate limiter uses the app's own connection.
    process.env.DATABASE_URL = fixture.appUrl;
    vi.stubEnv("FILE_STORAGE_PROVIDER", "s3");
    vi.stubEnv("S3_ENDPOINT", process.env.S3_ENDPOINT ?? "http://localhost:9000");
    vi.stubEnv("S3_ACCESS_KEY", process.env.S3_ACCESS_KEY ?? "openpims");
    vi.stubEnv("S3_SECRET_KEY", process.env.S3_SECRET_KEY ?? "openpims123");
    vi.stubEnv("S3_BUCKET", process.env.S3_BUCKET ?? "openpims");
    vi.stubEnv("S3_REGION", process.env.S3_REGION ?? "us-east-1");
    try {
      const { formsRouter } = await import("../routers/forms");
      const { bookingRouter } = await import("../routers/booking");
      const db = fixture.ownerDb;
      const [practice, otherPractice] = await db
        .insert(schema.practices)
        .values(
          ["Primary", "Other"].map((name) => ({
            name: `Synthetic ${name}`,
            email: `${name.toLowerCase()}@clinic.example.invalid`,
            country: "US",
            currency: "usd",
            taxRatePercent: "0.00",
            timezone: "UTC",
          })),
        )
        .returning();
      const people = await db
        .insert(schema.users)
        .values(
          [
            { practiceId: practice!.id, role: "admin" as const },
            { practiceId: practice!.id, role: "front_desk" as const },
            { practiceId: otherPractice!.id, role: "admin" as const },
          ].map((person) => ({
            ...person,
            name: "Synthetic staff",
            email: `${randomUUID()}@example.invalid`,
            passwordHash: "synthetic",
          })),
        )
        .returning();
      const [admin, frontDesk, outsider] = people;
      const router = createRouter({ forms: formsRouter, booking: bookingRouter });
      const staff = (actor = admin!) =>
        router.createCaller({
          db: fixture.db,
          ip: "203.0.113.20",
          session: {
            expires: "2099-01-01",
            user: {
              id: actor.id,
              practiceId: actor.practiceId,
              name: actor.name,
              email: actor.email,
              role: actor.role,
            },
          },
        } as TRPCContext);
      const owner = router.createCaller({ db: fixture.db, ip: "198.51.100.7" } as TRPCContext);

      // Build from a starter form, edit, publish.
      await expect(staff(frontDesk).forms.create({ templateKey: "new-client" })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      const { id: formId } = await staff().forms.create({ templateKey: "new-client" });
      const draft = await staff().forms.get({ id: formId });
      expect(draft.status).toBe("draft");
      const edited = structuredClone(draft.definition);
      edited.title = "Welcome to Synthetic Primary";
      const { revision } = await staff().forms.save({ id: formId, revision: draft.revision, definition: edited });
      expect(revision).toBe(2);
      await expect(
        staff().forms.save({ id: formId, revision: draft.revision, definition: edited }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        staff().forms.save({
          id: formId,
          revision,
          definition: { ...edited, sections: edited.sections.slice(1) },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const { linkId } = await staff().forms.publish({ id: formId });
      expect(linkId).toMatch(/^new-client-and-pet-[a-z0-9]{10}$/);
      await expect(staff(outsider).forms.get({ id: formId })).rejects.toMatchObject({ code: "NOT_FOUND" });

      // The owner's page.
      const page = await owner.forms.publicForm({ linkId });
      expect(page).toMatchObject({ open: true, title: "Welcome to Synthetic Primary", revision: 2 });
      expect(page.clinic.name).toBe("Synthetic Primary");
      await expect(owner.forms.publicForm({ linkId: "new-client-and-pet-zzzzzzzzzz" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });

      const answers: FormAnswers = {
        contact: [
          {
            first_name: "Dana",
            last_name: "Rivera",
            phone: "(518) 555-0142",
            email: "dana@example.invalid",
            address: { line1: "10 Farm Road", line2: "", city: "Albany", state: "NY", postalCode: "12207" },
          },
        ],
        pets: [
          { pet_name: "Biscuit", species: "canine", sex: "male_neutered", weight: "44", dob: "06/01/2019" },
          { pet_name: "Miso", species: "feline" },
        ],
        visit: [{ reason: "Annual exam" }],
      };
      const send = { linkId, id: randomUUID(), revision: 2, answers, elapsedMs: 30_000 };
      await expect(
        owner.forms.submit({ ...send, id: randomUUID(), answers: { ...answers, contact: [{ first_name: "Dana" }] } }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(owner.forms.submit({ ...send, revision: 1 })).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await owner.forms.submit(send)).toEqual({ ok: true });
      // The clinic is emailed once, with no answers or owner details.
      expect(mocks.alerts).toHaveLength(1);
      expect(await Promise.all(mocks.alerts)).toEqual(["sent"]);
      expect(mocks.sendFormAlertEmail).toHaveBeenCalledTimes(1);
      const alert = mocks.sendFormAlertEmail.mock.calls[0]![0];
      expect(alert).toMatchObject({
        to: "primary@clinic.example.invalid",
        content: { subject: "New form: New client and pet" },
      });
      for (const detail of ["Dana", "Rivera", "555-0142", "Biscuit", "Annual exam"])
        expect(JSON.stringify(alert)).not.toContain(detail);
      // A retry of the same send is the same submission; a changed retry is refused.
      expect(await owner.forms.submit(send)).toEqual({ ok: true });
      await expect(
        owner.forms.submit({ ...send, answers: { ...answers, visit: [{ reason: "Changed" }] } }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      // Scripts are answered like people, and nothing is saved.
      expect(await owner.forms.submit({ ...send, id: randomUUID(), elapsedMs: 500 })).toEqual({ ok: true });
      expect(await owner.forms.submit({ ...send, id: randomUUID(), confirm: "https://spam.example" })).toEqual({
        ok: true,
      });
      // None of those queued another alert.
      expect(mocks.alerts).toHaveLength(1);

      // The inbox, scoped to the clinic.
      const inbox = await staff(frontDesk).forms.submissions({ status: "new" });
      expect(inbox).toHaveLength(1);
      expect(alert).toMatchObject({ content: { url: expect.stringMatching(new RegExp(`/forms/submissions/${inbox[0]!.id}$`)) } });
      expect(inbox[0]!.contact).toMatchObject({ firstName: "Dana", lastName: "Rivera" });
      expect(await staff(outsider).forms.submissions({ status: "new" })).toEqual([]);
      const list = await staff().forms.list();
      expect(list.find((form) => form.id === formId)?.newSubmissions).toBe(1);

      const detail = await staff(frontDesk).forms.submission({ id: inbox[0]!.id });
      expect(detail.pets.map((pet) => pet.name)).toEqual(["Biscuit", "Miso"]);
      expect(detail.matches).toEqual([]);

      // File it to a new client with both pets.
      const filed = await staff(frontDesk).forms.file({
        id: detail.id,
        clientId: null,
        pets: detail.pets.map((pet) => ({ section: pet.section, item: pet.item, patient: "new" as const })),
      });
      const [client] = await db.select().from(schema.clients).where(eq(schema.clients.id, filed.clientId));
      expect(client).toMatchObject({
        practiceId: practice!.id,
        firstName: "Dana",
        lastName: "Rivera",
        email: "dana@example.invalid",
        phone: "(518) 555-0142",
        address: "10 Farm Road",
        city: "Albany",
        state: "NY",
        zip: "12207",
      });
      const pets = await db
        .select()
        .from(schema.patients)
        .where(eq(schema.patients.clientId, filed.clientId))
        .orderBy(schema.patients.name);
      expect(pets.map((pet) => [pet.name, pet.species, pet.sex, pet.dob])).toEqual([
        ["Biscuit", "canine", "male_neutered", "2019-06-01"],
        ["Miso", "feline", null, null],
      ]);
      const [weight] = await db
        .select()
        .from(schema.patientWeights)
        .where(eq(schema.patientWeights.patientId, pets[0]!.id));
      expect(Number(weight!.weightKg)).toBeCloseTo(19.958, 3);
      await expect(
        staff(frontDesk).forms.file({ id: detail.id, clientId: filed.clientId, pets: [] }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // Administrators can turn the alert off; a send then emails nobody.
      expect(await staff().forms.alerts()).toEqual({ enabled: true, email: "primary@clinic.example.invalid" });
      await expect(staff(frontDesk).forms.setAlerts({ enabled: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await staff().forms.setAlerts({ enabled: false });
      expect(await staff().forms.alerts()).toMatchObject({ enabled: false });

      // A second owner who is already a client is matched by phone; dismiss and reopen.
      await owner.forms.submit({
        ...send,
        id: randomUUID(),
        answers: { ...answers, contact: [{ ...answers.contact![0], email: "", phone: "518-555-0142" }] },
      });
      expect(await Promise.all(mocks.alerts)).toEqual(["sent", "turned_off"]);
      expect(mocks.sendFormAlertEmail).toHaveBeenCalledTimes(1);
      await staff().forms.setAlerts({ enabled: true });
      const [second] = await staff(frontDesk).forms.submissions({ status: "new" });
      const secondDetail = await staff(frontDesk).forms.submission({ id: second!.id });
      expect(secondDetail.matches.map((match) => match.id)).toEqual([filed.clientId]);
      await staff(frontDesk).forms.dismiss({ id: second!.id, reason: "Duplicate" });
      expect(await staff(frontDesk).forms.submissions({ status: "dismissed" })).toHaveLength(1);
      await staff(frontDesk).forms.reopen({ id: second!.id });
      const existingPets = await staff(frontDesk).forms.clientPatients({ clientId: filed.clientId });
      await staff(frontDesk).forms.file({
        id: second!.id,
        clientId: filed.clientId,
        pets: [
          { section: "pets", item: 0, patient: existingPets.find((pet) => pet.name === "Biscuit")!.id },
          { section: "pets", item: 1, patient: "skip" },
        ],
      });
      expect(
        await db.select().from(schema.patients).where(eq(schema.patients.clientId, filed.clientId)),
      ).toHaveLength(2);

      // Paused forms say so instead of taking answers.
      await staff().forms.pause({ id: formId });
      expect((await owner.forms.publicForm({ linkId })).open).toBe(false);
      await expect(owner.forms.submit({ ...send, id: randomUUID() })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });

      // A booking page asks a published booking form as its intake.
      const [type] = await db
        .insert(schema.appointmentTypes)
        .values({ practiceId: practice!.id, name: "Exam", durationMinutes: 30 })
        .returning();
      await db.insert(schema.locations).values({ practiceId: practice!.id, name: "Main", isPrimary: true });
      const { id: intakeId } = await staff().forms.create({ templateKey: "previsit-history" });
      const intake = await staff().forms.get({ id: intakeId });
      const intakeDefinition = structuredClone(intake.definition);
      intakeDefinition.sections[0]!.fields.push({
        id: "fasted",
        label: "Fasted since midnight?",
        help: "",
        type: "yesno",
        required: true,
        options: [],
        unit: "lb",
        showIf: null,
      });
      await staff().forms.save({ id: intakeId, revision: intake.revision, definition: intakeDefinition });
      const allOpen = Array(7).fill({ open: "00:00", close: "23:59" }) as never;
      const config = { hours: allOpen, bookableTypeIds: [type!.id], leadTimeMinutes: 0, intakeFormId: intakeId };
      await expect(
        staff().booking.savePage({ slug: "synthetic-primary", published: true, config }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await staff().forms.publish({ id: intakeId });
      expect(await staff().forms.bookingForms()).toEqual([{ id: intakeId, name: "Previsit intake" }]);
      await staff().booking.savePage({ slug: "synthetic-primary", published: true, config });
      await expect(staff().forms.pause({ id: intakeId })).rejects.toMatchObject({ code: "BAD_REQUEST" });

      const bookingPage = await owner.booking.getPage({ slug: "synthetic-primary" });
      expect(bookingPage.intakeForm?.revision).toBe(2);
      const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const request = {
        slug: "synthetic-primary",
        typeId: type!.id,
        date: tomorrow,
        time: "12:00",
        contact: { firstName: "Lee", lastName: "Park", email: "lee@example.invalid" },
        pet: { name: "Pepper", species: "feline" as const },
        reason: "Dental check",
        intakeRevision: 2,
      };
      await expect(owner.booking.book({ ...request, intakeAnswers: {} })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Choose yes or no.",
      });
      await owner.booking.book({
        ...request,
        intakeAnswers: { previsit: [{ symptoms: "Bad breath", fasted: true }] },
      });
      const [appointment] = await db
        .select()
        .from(schema.appointments)
        .where(eq(schema.appointments.practiceId, practice!.id));
      expect(appointment!.notes).toContain("Current signs: Bad breath");
      expect(appointment!.notes).toContain("Fasted since midnight?: Yes");
      const [bookingSubmission] = await db
        .select()
        .from(schema.formSubmissions)
        .where(
          and(eq(schema.formSubmissions.practiceId, practice!.id), eq(schema.formSubmissions.source, "booking")),
        );
      // A booking request reaches the communications inbox instead of an alert.
      expect(mocks.alerts).toHaveLength(2);
      expect(bookingSubmission).toMatchObject({
        formId: intakeId,
        status: "filed",
        clientId: appointment!.clientId,
        appointmentId: appointment!.id,
        patientIds: [appointment!.patientId],
      });

      // ---------------------------------------------------------------
      // Files: an owner attaches vaccine records; filing puts them on the chart.
      // ---------------------------------------------------------------
      const uploadRoute = await import("@/app/api/forms/[link]/files/route");
      const viewRoute = await import("@/app/api/forms/uploads/[id]/route");
      const { id: boardingId } = await staff().forms.create({ templateKey: "boarding-grooming" });
      const { linkId: boardingLink } = await staff().forms.publish({ id: boardingId });
      const post = (file: { name: string; type: string; bytes: Buffer }, link = boardingLink) =>
        uploadRoute.POST(multipart(`http://localhost/api/forms/${link}/files`, file), {
          params: Promise.resolve({ link }),
        });
      const rejected = await post({ name: "notes.png", type: "image/png", bytes: Buffer.from("not an image") });
      expect(rejected.status).toBe(400);
      expect(await (await post({ name: "x.png", type: "image/png", bytes: PNG }, linkId)).status).toBe(404);
      const accepted = await post({ name: "rabies.png", type: "image/png", bytes: PNG });
      expect(accepted.status).toBe(201);
      const uploaded = (await accepted.json()) as { id: string; name: string };
      expect(uploaded.name).toBe("rabies.png");

      // Staff can't open an upload no submission has claimed.
      mocks.activeStaff.mockResolvedValue({ userId: frontDesk!.id, practiceId: practice!.id, role: "front_desk" });
      const view = (uploadId: string) =>
        viewRoute.GET(new NextRequest(`http://localhost/api/forms/uploads/${uploadId}`), {
          params: Promise.resolve({ id: uploadId }),
        });
      expect((await view(uploaded.id)).status).toBe(404);

      const boardingAnswers: FormAnswers = {
        contact: [{ first_name: "Ari", last_name: `Stone`, phone: "5185550188" }],
        emergency: [{ emergency_contact: "Jo Stone", emergency_phone: "5185550189" }],
        pets: [{ pet_name: "Juniper", species: "canine", vaccines: [uploaded.id] }],
      };
      const boardingSend = { linkId: boardingLink, id: randomUUID(), revision: 1, answers: boardingAnswers, elapsedMs: 30_000 };
      expect(await owner.forms.submit(boardingSend)).toEqual({ ok: true });
      // One upload can't be sent twice.
      await expect(owner.forms.submit({ ...boardingSend, id: randomUUID() })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      const boardingSubmissions = (await staff(frontDesk).forms.submissions({ status: "new" })).filter(
        (row) => row.formId === boardingId,
      );
      // The refused send left nothing behind.
      expect(boardingSubmissions).toHaveLength(1);
      const [boardingSubmission] = boardingSubmissions;
      const boardingDetail = await staff(frontDesk).forms.submission({ id: boardingSubmission!.id });
      expect(boardingDetail.attachments).toMatchObject([{ id: uploaded.id, name: "rabies.png", fileId: null }]);
      const opened = await view(uploaded.id);
      expect(opened.status).toBe(200);
      expect(Buffer.from(await opened.arrayBuffer()).equals(PNG)).toBe(true);
      // Another clinic's staff can't open it.
      mocks.activeStaff.mockResolvedValue({ userId: outsider!.id, practiceId: otherPractice!.id, role: "admin" });
      expect((await view(uploaded.id)).status).toBe(404);

      const boardingFiled = await staff(frontDesk).forms.file({
        id: boardingDetail.id,
        clientId: null,
        pets: [{ section: "pets", item: 0, patient: "new" }],
      });
      const [juniper] = boardingFiled.patientIds;
      const [document] = await db
        .select()
        .from(schema.files)
        .where(and(eq(schema.files.patientId, juniper!), eq(schema.files.category, "documents")));
      expect(document).toMatchObject({
        fileName: "rabies.png",
        storageStatus: "available",
        source: "owner_form",
        uploadedBy: frontDesk!.id,
        checksumSha256: (await import("@/lib/file-replication")).checksumSha256Hex(PNG),
      });
      const [promoted] = await db.select().from(schema.formUploads).where(eq(schema.formUploads.id, uploaded.id));
      expect(promoted!.fileId).toBe(document!.id);

      // ---------------------------------------------------------------
      // Paper: a photo of a filled-in copy, read into the form, checked, filed.
      // ---------------------------------------------------------------
      const paperRoute = await import("@/app/api/forms/paper/route");
      mocks.activeStaff.mockResolvedValue({ userId: frontDesk!.id, practiceId: practice!.id, role: "front_desk" });
      const scanResponse = await paperRoute.POST(
        multipart("http://localhost/api/forms/paper", { name: "IMG_0412.png", type: "image/png", bytes: PNG }, { formId }),
      );
      expect(scanResponse.status).toBe(201);
      const scan = (await scanResponse.json()) as { id: string };
      expect((await view(scan.id)).status).toBe(200);
      mocks.readPaperForm.mockResolvedValue({
        contact: [{ first_name: "Pat", last_name: "Lee", phone: "(518) 555-0177" }],
        pets: [{ pet_name: "Olive", species: "feline" }],
      });
      const read = await staff(frontDesk).forms.readPaper({ uploadId: scan.id });
      expect(read).toMatchObject({ read: true, scan: { name: "IMG_0412.png" } });
      expect(read.answers.pets).toEqual([{ pet_name: "Olive", species: "feline" }]);
      const saved = await staff(frontDesk).forms.savePaper({ uploadId: scan.id, answers: read.answers });
      // Saving the same scan again keeps one submission.
      expect(await staff(frontDesk).forms.savePaper({ uploadId: scan.id, answers: read.answers })).toEqual(saved);
      const paperDetail = await staff(frontDesk).forms.submission({ id: saved.id });
      expect(paperDetail).toMatchObject({ source: "paper", status: "new", contact: { firstName: "Pat" } });
      expect(paperDetail.attachments.map((file) => file.source)).toEqual(["paper"]);
      const paperFiled = await staff(frontDesk).forms.file({
        id: saved.id,
        clientId: null,
        pets: [{ section: "pets", item: 0, patient: "new" }],
      });
      const [scanDocument] = await db
        .select()
        .from(schema.files)
        .where(eq(schema.files.patientId, paperFiled.patientIds[0]!));
      expect(scanDocument).toMatchObject({ source: "paper_form", fileName: "IMG_0412.png", storageStatus: "available" });
      expect(await staff(frontDesk).forms.clientSubmissions({ clientId: paperFiled.clientId })).toMatchObject([
        { id: saved.id, source: "paper" },
      ]);
      expect(await staff(frontDesk).forms.newCount()).toBe(0);
      // Staff add paper forms themselves, so they never alert; the boarding form sent online did.
      expect(await Promise.all(mocks.alerts)).toEqual(["sent", "turned_off", "sent"]);

      // A file attached to a form nobody sent is deleted after two days.
      const abandoned = (await (await post({ name: "left.png", type: "image/png", bytes: PNG })).json()) as { id: string };
      const uploadsLib = await import("@/lib/forms/uploads");
      const { withSystem } = await import("@/lib/tenant-db");
      expect(await withSystem(fixture.db, (tx) => uploadsLib.purgeAbandonedFormUploads(tx))).toEqual({
        deleted: 0,
        more: false,
      });
      await db
        .update(schema.formUploads)
        .set({ createdAt: new Date(Date.now() - 3 * 86_400_000) })
        .where(eq(schema.formUploads.id, abandoned.id));
      expect(await withSystem(fixture.db, (tx) => uploadsLib.purgeAbandonedFormUploads(tx))).toEqual({
        deleted: 1,
        more: false,
      });
      expect(await db.select().from(schema.formUploads).where(eq(schema.formUploads.id, abandoned.id))).toEqual([]);
      expect(await uploadsLib.readFormUpload(`${practice!.id}/form-uploads/${abandoned.id}`)).toBeNull();
      // Filed uploads are kept.
      expect(await uploadsLib.readFormUpload(`${practice!.id}/form-uploads/${uploaded.id}`)).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
      process.env.DATABASE_URL = originalUrl;
      await fixture.close();
    }
  }, 180_000);
});
