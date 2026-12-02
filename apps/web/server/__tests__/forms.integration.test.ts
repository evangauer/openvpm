import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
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

integration("Visit forms", () => {
  it("publishes a form, takes an owner's answers once, files them to the chart, and asks booking intake", async () => {
    const fixture = await disposableClinic();
    const originalUrl = process.env.DATABASE_URL;
    // The rate limiter uses the app's own connection.
    process.env.DATABASE_URL = fixture.appUrl;
    try {
      const { formsRouter } = await import("../routers/forms");
      const { bookingRouter } = await import("../routers/booking");
      const db = fixture.ownerDb;
      const [practice, otherPractice] = await db
        .insert(schema.practices)
        .values(
          ["Primary", "Other"].map((name) => ({
            name: `Synthetic ${name}`,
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

      // The inbox, scoped to the clinic.
      const inbox = await staff(frontDesk).forms.submissions({ status: "new" });
      expect(inbox).toHaveLength(1);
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

      // A second owner who is already a client is matched by phone; dismiss and reopen.
      await owner.forms.submit({
        ...send,
        id: randomUUID(),
        answers: { ...answers, contact: [{ ...answers.contact![0], email: "", phone: "518-555-0142" }] },
      });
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
      expect(bookingSubmission).toMatchObject({
        formId: intakeId,
        status: "filed",
        clientId: appointment!.clientId,
        appointmentId: appointment!.id,
        patientIds: [appointment!.patientId],
      });
    } finally {
      process.env.DATABASE_URL = originalUrl;
      await fixture.close();
    }
  }, 180_000);
});
