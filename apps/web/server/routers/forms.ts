import { z } from "zod";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  bookingPages,
  clients,
  formSubmissions,
  forms,
  patientWeights,
  patients,
  practices,
} from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { createRouter, protectedProcedure, publicProcedure, requireRole } from "../trpc";
import { rateLimit } from "@/lib/rate-limit";
import { billingEnforced, hasHostedFullAccess } from "@/lib/billing/plans";
import { parseBookingPageConfig } from "@/lib/booking/page-config";
import {
  FORM_SPECIES_CHOICES,
  FORM_SEX_CHOICES,
  FormAnswersSchema,
  FormLinkId,
  FormSchema,
  FormSnapshotSchema,
  STARTER_FORMS,
  formContact,
  formIssues,
  formPets,
  formSnapshot,
  publicForm,
  starterForm,
  type Form,
  type FormContact,
} from "@/lib/forms";
import { formSubmissionDigest, newFormLinkId, storedForm } from "@/lib/forms/server";

/** Building and publishing forms is a clinic setting, like the booking page. */
const formBuilderProcedure = protectedProcedure.use(requireRole("admin"));
/** Reviewing and filing what owners send is front-desk work. */
const submissionProcedure = protectedProcedure.use(
  requireRole("admin", "veterinarian", "technician", "front_desk"),
);

const PUBLIC_READ_IP_LIMIT = { limit: 300, windowMs: 15 * 60 * 1000 };
const SUBMIT_IP_LIMIT = { limit: 20, windowMs: 60 * 60 * 1000 };
const SUBMIT_LINK_LIMIT = { limit: 200, windowMs: 60 * 60 * 1000 };
/** A person can't read and answer a form this fast; a script can. */
const MIN_FILL_MS = 3_000;

async function assertRateLimit(key: string, limits: { limit: number; windowMs: number }) {
  try {
    const { success } = await rateLimit({ key, ...limits });
    if (success) return;
  } catch (error) {
    console.error("[forms] rate limit failed:", error);
  }
  throw new TRPCError({
    code: "TOO_MANY_REQUESTS",
    message: "Too many requests. Please try again later or call the clinic.",
  });
}

function formNotFound(): TRPCError {
  return new TRPCError({ code: "NOT_FOUND", message: "This form isn't available." });
}

async function practiceFormRow(db: Database, practiceId: string, id: string) {
  const [row] = await db
    .select()
    .from(forms)
    .where(and(eq(forms.id, id), eq(forms.practiceId, practiceId), isNull(forms.deletedAt)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Form not found." });
  return row;
}

/** Booking pages of this practice whose intake is the given form. */
async function bookingPagesUsingForm(db: Database, practiceId: string, formId: string) {
  const pages = await db
    .select({ slug: bookingPages.slug, config: bookingPages.config })
    .from(bookingPages)
    .where(and(eq(bookingPages.practiceId, practiceId), isNull(bookingPages.deletedAt)));
  return pages.filter((page) => parseBookingPageConfig(page.config).intakeFormId === formId);
}

/**
 * A live public form and its practice, or 404 for anything else. Paused forms
 * resolve so their page can say the form is closed and how to reach the clinic.
 */
async function livePublicForm(db: Database, linkId: string) {
  const [row] = await db
    .select({
      form: forms,
      practice: {
        id: practices.id,
        name: practices.name,
        phone: practices.phone,
        logoUrl: practices.logoUrl,
        subscriptionTier: practices.subscriptionTier,
        billingStatus: practices.billingStatus,
        trialEndsAt: practices.trialEndsAt,
      },
    })
    .from(forms)
    .innerJoin(
      practices,
      and(eq(practices.id, forms.practiceId), isNull(practices.deletedAt), eq(practices.recoveryHold, false)),
    )
    .where(
      and(
        eq(forms.linkId, linkId),
        eq(forms.use, "link"),
        inArray(forms.status, ["published", "paused"]),
        isNull(forms.deletedAt),
      ),
    )
    .limit(1);
  if (!row) throw formNotFound();
  if (
    billingEnforced() &&
    !hasHostedFullAccess(row.practice.subscriptionTier, row.practice.billingStatus, row.practice.trialEndsAt)
  )
    throw formNotFound();
  const definition = storedForm(row.form.definition);
  if (!definition) throw formNotFound();
  return { row: row.form, practice: row.practice, definition };
}

const definitionInput = z.unknown().transform((value, ctx) => {
  const parsed = FormSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  ctx.addIssue({ code: "custom", message: issue?.message ?? "This form isn't valid.", path: issue?.path });
  return z.NEVER;
});

const contactSchema = z.object({
  firstName: z.string(),
  lastName: z.string(),
  email: z.string(),
  phone: z.string(),
});

function summaryOf(row: typeof formSubmissions.$inferSelect) {
  const contact = row.contact ? contactSchema.safeParse(row.contact) : null;
  return {
    id: row.id,
    formId: row.formId,
    formName: row.formName,
    source: row.source as "link" | "booking",
    status: row.status as "new" | "filed" | "dismissed",
    contact: contact?.success ? (contact.data as FormContact) : null,
    clientId: row.clientId,
    appointmentId: row.appointmentId,
    submittedAt: row.submittedAt,
  };
}

const digitsOf = (value: string) => value.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");

export const formsRouter = createRouter({
  // -------------------------------------------------------------------
  // Building forms (Forms → Forms).
  // -------------------------------------------------------------------

  templates: protectedProcedure.query(() =>
    STARTER_FORMS.map((item) => ({
      key: item.key,
      name: item.form.name,
      summary: item.summary,
      use: item.form.use,
    })),
  ),

  list: protectedProcedure.query(async ({ ctx }) => {
    const practiceId = ctx.session!.user.practiceId;
    const rows = await ctx.db
      .select({
        id: forms.id,
        name: forms.name,
        use: forms.use,
        status: forms.status,
        linkId: forms.linkId,
        revision: forms.revision,
        updatedAt: forms.updatedAt,
      })
      .from(forms)
      .where(and(eq(forms.practiceId, practiceId), isNull(forms.deletedAt)))
      .orderBy(desc(forms.updatedAt));
    const counts = await ctx.db
      .select({ formId: formSubmissions.formId, count: sql<number>`count(*)::int` })
      .from(formSubmissions)
      .where(
        and(
          eq(formSubmissions.practiceId, practiceId),
          eq(formSubmissions.status, "new"),
          isNull(formSubmissions.deletedAt),
        ),
      )
      .groupBy(formSubmissions.formId);
    const newByForm = new Map(counts.map((count) => [count.formId, count.count]));
    return rows.map((row) => ({
      ...row,
      newSubmissions: newByForm.get(row.id) ?? 0,
      use: row.use as "link" | "booking",
      status: row.status as "draft" | "published" | "paused",
    }));
  }),

  get: protectedProcedure.input(z.object({ id: z.string().uuid() })).query(async ({ ctx, input }) => {
    const row = await practiceFormRow(ctx.db, ctx.session!.user.practiceId, input.id);
    const definition = storedForm(row.definition);
    if (!definition) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "This form can't be read." });
    return {
      id: row.id,
      status: row.status as "draft" | "published" | "paused",
      linkId: row.linkId,
      revision: row.revision,
      publishedAt: row.publishedAt,
      definition,
    };
  }),

  create: formBuilderProcedure
    .input(z.object({ templateKey: z.string().max(64) }))
    .mutation(async ({ ctx, input }) => {
      const template = starterForm(input.templateKey);
      if (!template) throw new TRPCError({ code: "NOT_FOUND", message: "Template not found." });
      const [created] = await ctx.db
        .insert(forms)
        .values({
          practiceId: ctx.practiceId,
          name: template.form.name,
          use: template.form.use,
          definition: template.form,
          templateKey: template.key,
          createdBy: ctx.user.id,
        })
        .returning({ id: forms.id });
      return { id: created!.id };
    }),

  save: formBuilderProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        /** The revision the editor started from, so two editors can't overwrite each other. */
        revision: z.number().int().positive(),
        definition: definitionInput,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const row = await practiceFormRow(ctx.db, ctx.practiceId, input.id);
      if (row.revision !== input.revision)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Someone else saved this form. Reload to see their changes.",
        });
      if (row.status !== "draft" && row.use !== input.definition.use)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A published form can't change between a link form and a booking form.",
        });
      const [updated] = await ctx.db
        .update(forms)
        .set({
          name: input.definition.name,
          use: input.definition.use,
          definition: input.definition,
          revision: row.revision + 1,
        })
        .where(and(eq(forms.id, row.id), eq(forms.practiceId, ctx.practiceId), eq(forms.revision, row.revision)))
        .returning({ revision: forms.revision });
      if (!updated)
        throw new TRPCError({ code: "CONFLICT", message: "Someone else saved this form. Reload to see their changes." });
      return { revision: updated.revision };
    }),

  publish: formBuilderProcedure.input(z.object({ id: z.string().uuid() })).mutation(async ({ ctx, input }) => {
    const row = await practiceFormRow(ctx.db, ctx.practiceId, input.id);
    if (!storedForm(row.definition))
      throw new TRPCError({ code: "BAD_REQUEST", message: "Fix the form's problems before publishing it." });
    const linkId = row.linkId ?? newFormLinkId(row.name);
    await ctx.db
      .update(forms)
      .set({ status: "published", linkId, publishedAt: row.publishedAt ?? new Date() })
      .where(and(eq(forms.id, row.id), eq(forms.practiceId, ctx.practiceId)));
    return { linkId };
  }),

  pause: formBuilderProcedure.input(z.object({ id: z.string().uuid() })).mutation(async ({ ctx, input }) => {
    const row = await practiceFormRow(ctx.db, ctx.practiceId, input.id);
    if (row.status === "draft") throw new TRPCError({ code: "BAD_REQUEST", message: "This form isn't published." });
    if (row.use === "booking" && (await bookingPagesUsingForm(ctx.db, ctx.practiceId, row.id)).length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Your booking page asks these questions. Choose other intake questions in Settings → Booking first.",
      });
    await ctx.db
      .update(forms)
      .set({ status: "paused" })
      .where(and(eq(forms.id, row.id), eq(forms.practiceId, ctx.practiceId)));
    return { ok: true as const };
  }),

  remove: formBuilderProcedure.input(z.object({ id: z.string().uuid() })).mutation(async ({ ctx, input }) => {
    const row = await practiceFormRow(ctx.db, ctx.practiceId, input.id);
    if ((await bookingPagesUsingForm(ctx.db, ctx.practiceId, row.id)).length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Your booking page asks these questions. Choose other intake questions in Settings → Booking first.",
      });
    await ctx.db
      .update(forms)
      .set({ deletedAt: new Date(), status: row.status === "draft" ? "draft" : "paused" })
      .where(and(eq(forms.id, row.id), eq(forms.practiceId, ctx.practiceId)));
    return { ok: true as const };
  }),

  /** Published booking forms a booking page can ask as its intake. */
  bookingForms: formBuilderProcedure.query(async ({ ctx }) =>
    ctx.db
      .select({ id: forms.id, name: forms.name })
      .from(forms)
      .where(
        and(
          eq(forms.practiceId, ctx.practiceId),
          eq(forms.use, "booking"),
          eq(forms.status, "published"),
          isNull(forms.deletedAt),
        ),
      )
      .orderBy(forms.name),
  ),

  // -------------------------------------------------------------------
  // Submissions (Forms → Inbox).
  // -------------------------------------------------------------------

  submissions: submissionProcedure
    .input(z.object({ status: z.enum(["new", "filed", "dismissed"]).default("new") }))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select()
        .from(formSubmissions)
        .where(
          and(
            eq(formSubmissions.practiceId, ctx.practiceId),
            eq(formSubmissions.status, input.status),
            isNull(formSubmissions.deletedAt),
          ),
        )
        .orderBy(desc(formSubmissions.submittedAt))
        .limit(200);
      return rows.map(summaryOf);
    }),

  submission: submissionProcedure.input(z.object({ id: z.string().uuid() })).query(async ({ ctx, input }) => {
    const [row] = await ctx.db
      .select()
      .from(formSubmissions)
      .where(
        and(
          eq(formSubmissions.id, input.id),
          eq(formSubmissions.practiceId, ctx.practiceId),
          isNull(formSubmissions.deletedAt),
        ),
      )
      .limit(1);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Submission not found." });
    const sections = FormSnapshotSchema.parse(row.sections);
    const summary = summaryOf(row);
    const pets = formPets(sections);

    // Clients this owner may already be: same email, or same phone number.
    let matches: { id: string; name: string; email: string | null; phone: string | null }[] = [];
    if (summary.contact && summary.status === "new") {
      const email = summary.contact.email.toLowerCase();
      const phone = digitsOf(summary.contact.phone);
      const conditions = [
        email ? sql`lower(${clients.email}) = ${email}` : null,
        phone.length === 10
          ? sql`right(regexp_replace(coalesce(${clients.phone}, ''), '\\D', '', 'g'), 10) = ${phone}`
          : null,
      ].filter((condition): condition is NonNullable<typeof condition> => condition !== null);
      if (conditions.length)
        matches = (
          await ctx.db
            .select({
              id: clients.id,
              firstName: clients.firstName,
              lastName: clients.lastName,
              email: clients.email,
              phone: clients.phone,
            })
            .from(clients)
            .where(
              and(
                eq(clients.practiceId, ctx.practiceId),
                isNull(clients.deletedAt),
                sql`(${sql.join(conditions, sql` or `)})`,
              ),
            )
            .limit(5)
        ).map((client) => ({
          id: client.id,
          name: `${client.firstName} ${client.lastName}`,
          email: client.email,
          phone: client.phone,
        }));
    }
    const filedClient = row.clientId
      ? await ctx.db
          .select({ id: clients.id, firstName: clients.firstName, lastName: clients.lastName })
          .from(clients)
          .where(and(eq(clients.id, row.clientId), eq(clients.practiceId, ctx.practiceId)))
          .limit(1)
          .then(([client]) => (client ? { id: client.id, name: `${client.firstName} ${client.lastName}` } : null))
      : null;
    return {
      ...summary,
      sections,
      pets,
      matches,
      filedClient,
      filedAt: row.filedAt,
      dismissReason: row.dismissReason,
    };
  }),

  /** Existing patients of a client, for matching the pets a submission names. */
  clientPatients: submissionProcedure.input(z.object({ clientId: z.string().uuid() })).query(async ({ ctx, input }) =>
    ctx.db
      .select({ id: patients.id, name: patients.name, species: patients.species })
      .from(patients)
      .where(
        and(
          eq(patients.practiceId, ctx.practiceId),
          eq(patients.clientId, input.clientId),
          isNull(patients.deletedAt),
        ),
      )
      .orderBy(patients.name),
  ),

  /**
   * File a submission to a client: an existing one, or a new one made from the
   * contact answers. Each pet the owner described is matched to an existing
   * patient, added as a new one, or skipped.
   */
  file: submissionProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        clientId: z.string().uuid().nullable(),
        pets: z
          .array(
            z.object({
              item: z.number().int().min(0),
              section: z.string().max(40),
              /** An existing patient, "new" to add the pet, or "skip". */
              patient: z.union([z.string().uuid(), z.literal("new"), z.literal("skip")]),
            }),
          )
          .max(20)
          .default([]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select()
        .from(formSubmissions)
        .where(
          and(
            eq(formSubmissions.id, input.id),
            eq(formSubmissions.practiceId, ctx.practiceId),
            isNull(formSubmissions.deletedAt),
          ),
        )
        .for("update")
        .limit(1);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Submission not found." });
      if (row.status !== "new")
        throw new TRPCError({ code: "CONFLICT", message: "This submission was already filed or dismissed." });
      const sections = FormSnapshotSchema.parse(row.sections);
      const contact = row.contact ? contactSchema.parse(row.contact) : null;

      let clientId = input.clientId;
      if (clientId) {
        const [client] = await ctx.db
          .select({ id: clients.id })
          .from(clients)
          .where(and(eq(clients.id, clientId), eq(clients.practiceId, ctx.practiceId), isNull(clients.deletedAt)))
          .limit(1);
        if (!client) throw new TRPCError({ code: "NOT_FOUND", message: "Client not found." });
      } else {
        if (!contact?.firstName || !contact.lastName)
          throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a client to file this to." });
        const address = sections
          .find((section) => section.record === "client")
          ?.items[0]?.answers.find((answer) => answer.id === "address")?.value;
        const place = address && typeof address === "object" && !Array.isArray(address) ? address : null;
        const [created] = await ctx.db
          .insert(clients)
          .values({
            practiceId: ctx.practiceId,
            firstName: contact.firstName,
            lastName: contact.lastName,
            email: contact.email || null,
            phone: contact.phone || null,
            address: place ? [place.line1, place.line2].filter(Boolean).join(", ") || null : null,
            city: place?.city || null,
            state: place?.state || null,
            zip: place?.postalCode || null,
            preferredContactMethod: contact.phone ? "phone" : "email",
            accessToken: null,
          })
          .returning({ id: clients.id });
        clientId = created!.id;
      }

      const pets = formPets(sections);
      const patientIds: string[] = [];
      const speciesValues = new Set<string>(FORM_SPECIES_CHOICES.map((choice) => choice.value));
      const sexValues = new Set<string>(FORM_SEX_CHOICES.map((choice) => choice.value));
      for (const choice of input.pets) {
        const pet = pets.find((item) => item.section === choice.section && item.item === choice.item);
        if (!pet) throw new TRPCError({ code: "BAD_REQUEST", message: "That pet isn't on this submission." });
        if (choice.patient === "skip") continue;
        let patientId: string;
        if (choice.patient === "new") {
          const [created] = await ctx.db
            .insert(patients)
            .values({
              practiceId: ctx.practiceId,
              clientId,
              name: pet.name,
              species: (speciesValues.has(pet.species) ? pet.species : "other") as typeof patients.$inferInsert.species,
              breed: pet.breed || null,
              sex: sexValues.has(pet.sex) ? (pet.sex as typeof patients.$inferInsert.sex) : null,
              dob: pet.dob || null,
              color: pet.color || null,
              microchipNumber: pet.microchip || null,
            })
            .returning({ id: patients.id });
          patientId = created!.id;
        } else {
          const [existing] = await ctx.db
            .select({ id: patients.id })
            .from(patients)
            .where(
              and(
                eq(patients.id, choice.patient),
                eq(patients.practiceId, ctx.practiceId),
                eq(patients.clientId, clientId),
                isNull(patients.deletedAt),
              ),
            )
            .limit(1);
          if (!existing) throw new TRPCError({ code: "BAD_REQUEST", message: "That patient isn't this client's." });
          patientId = existing.id;
        }
        if (pet.weightKg !== null)
          await ctx.db.insert(patientWeights).values({
            patientId,
            weightKg: String(pet.weightKg),
            recordedBy: ctx.user.id,
          });
        patientIds.push(patientId);
      }

      await ctx.db
        .update(formSubmissions)
        .set({ status: "filed", clientId, patientIds, filedAt: new Date(), filedBy: ctx.user.id })
        .where(and(eq(formSubmissions.id, row.id), eq(formSubmissions.practiceId, ctx.practiceId)));
      return { clientId: clientId!, patientIds };
    }),

  dismiss: submissionProcedure
    .input(z.object({ id: z.string().uuid(), reason: z.string().trim().max(500).default("") }))
    .mutation(async ({ ctx, input }) => {
      const [updated] = await ctx.db
        .update(formSubmissions)
        .set({ status: "dismissed", dismissReason: input.reason || null })
        .where(
          and(
            eq(formSubmissions.id, input.id),
            eq(formSubmissions.practiceId, ctx.practiceId),
            eq(formSubmissions.status, "new"),
            isNull(formSubmissions.deletedAt),
          ),
        )
        .returning({ id: formSubmissions.id });
      if (!updated) throw new TRPCError({ code: "CONFLICT", message: "This submission was already filed or dismissed." });
      return { ok: true as const };
    }),

  reopen: submissionProcedure.input(z.object({ id: z.string().uuid() })).mutation(async ({ ctx, input }) => {
    const [updated] = await ctx.db
      .update(formSubmissions)
      .set({ status: "new", dismissReason: null })
      .where(
        and(
          eq(formSubmissions.id, input.id),
          eq(formSubmissions.practiceId, ctx.practiceId),
          eq(formSubmissions.status, "dismissed"),
          isNull(formSubmissions.deletedAt),
        ),
      )
      .returning({ id: formSubmissions.id });
    if (!updated) throw new TRPCError({ code: "CONFLICT", message: "Only a dismissed submission can be reopened." });
    return { ok: true as const };
  }),

  // -------------------------------------------------------------------
  // Public (no sign-in): the owner's page at /f/<link>.
  // -------------------------------------------------------------------

  publicForm: publicProcedure.input(z.object({ linkId: FormLinkId })).query(async ({ ctx, input }) => {
    await assertRateLimit(`forms-read:ip:${ctx.ip || "unknown"}`, PUBLIC_READ_IP_LIMIT);
    const { row, practice, definition } = await livePublicForm(ctx.db, input.linkId);
    const form = publicForm(definition, row.revision, input.linkId);
    return {
      ...form,
      open: row.status === "published",
      clinic: {
        name: definition.branding.clinicName || practice.name,
        phone: definition.branding.phone || practice.phone || "",
        email: definition.branding.email,
        logoUrl: practice.logoUrl,
      },
    };
  }),

  submit: publicProcedure
    .input(
      z.object({
        linkId: FormLinkId,
        id: z.string().uuid(),
        revision: z.number().int().positive().safe(),
        answers: FormAnswersSchema,
        confirm: z.string().max(200).default(""),
        elapsedMs: z.number().int().min(0).safe().default(0),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Scripts get the same answer as people, so they can't tell they were caught.
      if (input.confirm.trim() || input.elapsedMs < MIN_FILL_MS) return { ok: true as const };
      await assertRateLimit(`forms-submit:ip:${ctx.ip || "unknown"}`, SUBMIT_IP_LIMIT);
      await assertRateLimit(`forms-submit:link:${input.linkId}`, SUBMIT_LINK_LIMIT);
      const { row, definition } = await livePublicForm(ctx.db, input.linkId);
      if (row.status !== "published")
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This form is closed. Please contact the clinic." });
      if (row.revision !== input.revision)
        throw new TRPCError({
          code: "CONFLICT",
          message: "The clinic updated this form while you were filling it in. Check the questions and send again.",
        });
      const issues = formIssues(definition, { answers: input.answers });
      if (issues.length)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: issues[0]!.message,
          cause: { issues },
        });
      const sections = formSnapshot(definition, { answers: input.answers });
      const digest = formSubmissionDigest({ formId: row.id, revision: row.revision, answers: input.answers });
      const inserted = await ctx.db
        .insert(formSubmissions)
        .values({
          practiceId: row.practiceId,
          formId: row.id,
          formName: definition.name,
          formRevision: row.revision,
          source: "link",
          requestId: input.id,
          digest,
          contact: formContact(sections),
          sections,
        })
        .onConflictDoNothing({ target: [formSubmissions.practiceId, formSubmissions.requestId] })
        .returning({ id: formSubmissions.id });
      if (!inserted.length) {
        const [existing] = await ctx.db
          .select({ digest: formSubmissions.digest })
          .from(formSubmissions)
          .where(and(eq(formSubmissions.practiceId, row.practiceId), eq(formSubmissions.requestId, input.id)))
          .limit(1);
        if (existing?.digest !== digest)
          throw new TRPCError({
            code: "CONFLICT",
            message: "We already have your answers from a moment ago. Contact the clinic if something needs to change.",
          });
      }
      return { ok: true as const };
    }),
});

/** For the booking router: a published booking form of this practice, if the page names one. */
export async function bookingIntakeForm(
  db: Pick<Database, "select">,
  practiceId: string,
  formId: string,
): Promise<{ id: string; revision: number; definition: Form } | null> {
  const [row] = await db
    .select({ id: forms.id, revision: forms.revision, definition: forms.definition })
    .from(forms)
    .where(
      and(
        eq(forms.id, formId),
        eq(forms.practiceId, practiceId),
        eq(forms.use, "booking"),
        eq(forms.status, "published"),
        isNull(forms.deletedAt),
      ),
    )
    .limit(1);
  const definition = row ? storedForm(row.definition) : null;
  return row && definition ? { id: row.id, revision: row.revision, definition } : null;
}
