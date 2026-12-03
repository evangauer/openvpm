import { z } from "zod";

/*
 * Visit forms: questions a clinic asks a pet owner online, without the owner
 * signing in. A form is used in one of two ways:
 *
 * - "link": published at a page of its own (link, QR code, or embedded on the
 *   clinic's website). It opens with a contact section, and may ask about one
 *   or more pets. Staff review each submission and file it to a client.
 * - "booking": attached to a public booking page as its previsit intake. The
 *   booking page already asks who the owner and pet are, so these forms ask
 *   only about the visit.
 *
 * The schema and answer rules are adapted from the hosted forms in OpenAMS
 * (AGPL-3.0), reshaped for veterinary clinics: no insurance lines or
 * exposures, and fixed field ids that map onto client and patient records.
 *
 * This module is pure: no I/O, safe to import in the browser and on the server.
 */

/** Section and field identifiers: stable keys inside one form. */
export const FormKey = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const label = (max: number) => z.string().trim().min(1).max(max);

export const FORM_FIELD_TYPES = [
  "text",
  "longtext",
  "email",
  "phone",
  "number",
  "weight",
  "date",
  "zip",
  "address",
  "select",
  "multiselect",
  "yesno",
  "species",
  "sex",
  "file",
] as const;
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

/**
 * Species and sex choices as owners read them, keyed by the values the
 * patient record stores (packages/db/schema/patients.ts).
 */
export const FORM_SPECIES_CHOICES = [
  { value: "canine", label: "Dog" },
  { value: "feline", label: "Cat" },
  { value: "avian", label: "Bird" },
  { value: "rabbit", label: "Rabbit" },
  { value: "reptile", label: "Reptile" },
  { value: "equine", label: "Horse" },
  { value: "bovine", label: "Cattle" },
  { value: "ovine", label: "Sheep" },
  { value: "caprine", label: "Goat" },
  { value: "porcine", label: "Pig" },
  { value: "poultry", label: "Poultry" },
  { value: "camelid", label: "Alpaca or llama" },
  { value: "other", label: "Other" },
] as const;
export const FORM_SEX_CHOICES = [
  { value: "male", label: "Male" },
  { value: "male_neutered", label: "Male, neutered" },
  { value: "female", label: "Female" },
  { value: "female_spayed", label: "Female, spayed" },
] as const;

/** The choices a question offers, whether the clinic wrote them or they're fixed. */
export function formFieldChoices(
  field: Pick<FormField, "type" | "options">,
): readonly { value: string; label: string }[] {
  if (field.type === "species") return FORM_SPECIES_CHOICES;
  if (field.type === "sex") return FORM_SEX_CHOICES;
  return field.options.map((option) => ({ value: option, label: option }));
}

export const FORM_MAX_ITEMS = 10;

/** What an owner may attach. The server checks the bytes, not just the name. */
export const FORM_UPLOAD_MIME_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"] as const;
/** Stays under hosted request limits, like patient documents. */
export const FORM_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
export const FORM_UPLOADS_PER_FIELD = 5;
export const FORM_UPLOAD_MAX_FILES = 10;
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function isFormUploadId(value: string): boolean {
  return UPLOAD_ID.test(value);
}
export const FORM_MAX_FIELDS = 150;

export const FormFieldSchema = z
  .object({
    id: FormKey,
    label: label(200),
    help: z.string().trim().max(300).default(""),
    type: z.enum(FORM_FIELD_TYPES),
    required: z.boolean().default(false),
    /** Choices for select and multiselect questions. */
    options: z.array(z.string().trim().min(1).max(120)).max(60).default([]),
    /** The unit a weight question asks in. */
    unit: z.enum(["lb", "kg"]).default("lb"),
    /** Ask this only when an earlier question in the same section has this answer. */
    showIf: z
      .object({
        field: FormKey,
        equals: z.union([z.string().max(120), z.boolean()]),
      })
      .strict()
      .nullable()
      .default(null),
  })
  .strict();
export type FormField = z.infer<typeof FormFieldSchema>;
export type FormFieldInput = z.input<typeof FormFieldSchema>;

/** What a section's answers become when a submission is filed. */
export const FORM_SECTION_RECORDS = ["client", "patient"] as const;

export const FormSectionSchema = z
  .object({
    id: FormKey,
    title: label(120),
    description: z.string().trim().max(400).default(""),
    /** Answered once per item, with "Add another". */
    repeat: z
      .object({
        /** What one item is called: "pet". */
        noun: label(40),
        min: z.number().int().min(0).max(FORM_MAX_ITEMS).default(1),
        max: z.number().int().min(1).max(FORM_MAX_ITEMS).default(5),
        /** Fields whose answers name an item: the pet's name. */
        title: z.array(FormKey).max(4).default([]),
      })
      .strict()
      .refine((value) => value.min <= value.max, "The least must not exceed the most.")
      .nullable()
      .default(null),
    /**
     * "client": the contact section. "patient": each item is a pet, and its
     * fixed fields (FORM_PATIENT_FIELDS) can create or update a patient.
     */
    record: z.enum(FORM_SECTION_RECORDS).nullable().default(null),
    fields: z.array(FormFieldSchema).min(1).max(40),
  })
  .strict()
  .superRefine((section, ctx) => {
    const seen = new Map<string, FormField>();
    section.fields.forEach((field, index) => {
      const issue = (message: string) =>
        ctx.addIssue({ code: "custom", path: ["fields", index], message });
      if (seen.has(field.id)) issue("Give each question in a section its own id.");
      if ((field.type === "select" || field.type === "multiselect") && !field.options.length)
        issue("Add at least one choice.");
      if (new Set(field.options).size !== field.options.length) issue("List each choice once.");
      if (field.showIf) {
        const controller = seen.get(field.showIf.field);
        if (!controller || !["yesno", "select", "species", "sex"].includes(controller.type))
          issue("A question can depend only on an earlier yes/no or choice question in the same section.");
        else if (
          controller.type === "yesno"
            ? typeof field.showIf.equals !== "boolean"
            : !formFieldChoices(controller).some(
                (choice) => choice.value === String(field.showIf!.equals),
              )
        )
          issue("The answer this question depends on is not one of the choices.");
      }
      seen.set(field.id, field);
    });
    if (section.repeat?.title.some((id) => !seen.has(id)))
      ctx.addIssue({
        code: "custom",
        path: ["repeat", "title"],
        message: "An item can be named only by questions in its own section.",
      });
  });
export type FormSection = z.infer<typeof FormSectionSchema>;
export type FormSectionInput = z.input<typeof FormSectionSchema>;

/** The section a link form opens with; a submission's contact is read from it. */
export const FORM_CONTACT_SECTION = "contact";
/** Field ids in the contact section with a fixed meaning (the client record). */
export const FORM_CONTACT_FIELDS = {
  firstName: "first_name",
  lastName: "last_name",
  email: "email",
  phone: "phone",
  address: "address",
} as const;
/** Field ids in a patient section with a fixed meaning (the patient record). */
export const FORM_PATIENT_FIELDS = {
  name: "pet_name",
  species: "species",
  breed: "breed",
  sex: "sex",
  dob: "dob",
  weight: "weight",
  color: "color",
  microchip: "microchip",
} as const;
/** The type each fixed patient field must have, so filing can trust it. */
const PATIENT_FIELD_TYPES: Record<string, FormFieldType> = {
  pet_name: "text",
  species: "species",
  breed: "text",
  sex: "sex",
  dob: "date",
  weight: "weight",
  color: "text",
  microchip: "text",
};

export const FORM_USES = ["link", "booking"] as const;
export type FormUse = (typeof FORM_USES)[number];
export const FORM_STATUSES = ["draft", "published", "paused"] as const;
export type FormStatus = (typeof FORM_STATUSES)[number];
export const FORM_DEFAULT_ACCENT = "#0f766e";

export const FormSchema = z
  .object({
    /** The clinic's own name for the form. Owners see `title`. */
    name: label(120),
    use: z.enum(FORM_USES).default("link"),
    title: label(120),
    intro: z.string().trim().max(600).default(""),
    sections: z.array(FormSectionSchema).min(1).max(30),
    branding: z
      .object({
        /** Empty: the practice name is shown. */
        clinicName: z.string().trim().max(120).default(""),
        /**
         * "clinic": the practice logo from Settings. "none": no logo. Otherwise
         * a logo uploaded for this form, served from the practice's public
         * branding files.
         */
        logo: z
          .union([
            z.enum(["clinic", "none"]),
            z.string().regex(/^\/api\/files\/[0-9a-f-]{36}\/branding\/[0-9a-f-]{36}$/),
          ])
          .default("clinic"),
        accent: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/)
          .default(FORM_DEFAULT_ACCENT),
        phone: z.string().trim().max(40).default(""),
        email: z.union([z.literal(""), z.string().email().max(254)]).default(""),
      })
      .strict()
      .prefault({}),
    confirmation: z
      .object({
        title: label(120).default("Thank you. We have your answers."),
        body: z
          .string()
          .trim()
          .max(600)
          .default("Our team will review them before your visit."),
      })
      .strict()
      .prefault({}),
    /** Shown above the submit button. */
    consent: z.string().trim().max(1000).default(""),
  })
  .strict()
  .superRefine((form, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    const sectionIds = new Set<string>();
    let fields = 0;
    form.sections.forEach((section, index) => {
      if (sectionIds.has(section.id))
        issue(["sections", index, "id"], "Give each section its own id.");
      sectionIds.add(section.id);
      fields += section.fields.length;
      if (form.use === "booking" && section.record)
        issue(
          ["sections", index, "record"],
          "A booking form asks only about the visit. The booking page already asks who the owner and pet are.",
        );
      if (section.record === "client" && index !== 0)
        issue(["sections", index, "record"], "Only the first section can be the contact section.");
      if (section.record === "patient") {
        section.fields.forEach((field, fieldIndex) => {
          const expected = PATIENT_FIELD_TYPES[field.id];
          if (expected && field.type !== expected)
            issue(
              ["sections", index, "fields", fieldIndex, "type"],
              `The pet's ${field.id.replace("_", " ")} must be a ${expected} question.`,
            );
        });
        const name = section.fields.find((field) => field.id === FORM_PATIENT_FIELDS.name);
        const species = section.fields.find((field) => field.id === FORM_PATIENT_FIELDS.species);
        if (!name?.required || name.showIf || !species?.required || species.showIf)
          issue(["sections", index], "A pet section asks for the pet's name and species.");
      }
    });
    if (fields > FORM_MAX_FIELDS)
      issue(["sections"], `Keep a form to ${FORM_MAX_FIELDS} questions or fewer.`);
    if (form.use === "link") {
      const contact = form.sections[0];
      const field = (id: string) => contact?.fields.find((item) => item.id === id);
      const required = (id: string, type: FormFieldType) => {
        const item = field(id);
        return item?.type === type && item.required && !item.showIf;
      };
      if (
        contact?.id !== FORM_CONTACT_SECTION ||
        contact.record !== "client" ||
        contact.repeat ||
        !required(FORM_CONTACT_FIELDS.firstName, "text") ||
        !required(FORM_CONTACT_FIELDS.lastName, "text") ||
        !(
          required(FORM_CONTACT_FIELDS.phone, "phone") ||
          required(FORM_CONTACT_FIELDS.email, "email")
        )
      )
        issue(
          ["sections", 0],
          "A form starts with a contact section that asks for the owner's name and a phone number or email address.",
        );
    }
  });
export type Form = z.infer<typeof FormSchema>;
export type FormInput = z.input<typeof FormSchema>;

/* ------------------------------------------------------------------ answers */

export const FormAddressValueSchema = z
  .object({
    line1: z.string().trim().max(200).default(""),
    line2: z.string().trim().max(200).default(""),
    city: z.string().trim().max(100).default(""),
    state: z.string().trim().max(2).default(""),
    postalCode: z.string().trim().max(20).default(""),
  })
  .strict();
export type FormAddressValue = z.infer<typeof FormAddressValueSchema>;
export const FormValueSchema = z.union([
  z.string().max(4000),
  z.boolean(),
  z.array(z.string().max(120)).max(60),
  FormAddressValueSchema,
]);
export type FormValue = z.infer<typeof FormValueSchema>;
/** One item's answers, by field id. */
export type FormItem = Record<string, FormValue>;
/** Answers by section id. A section that doesn't repeat has one item. */
export const FormAnswersSchema = z.record(
  FormKey,
  z.array(z.record(FormKey, FormValueSchema)).max(FORM_MAX_ITEMS),
);
export type FormAnswers = z.infer<typeof FormAnswersSchema>;

/** What the public page sends when the owner submits. */
export const FormSubmitSchema = z
  .object({
    /** Chosen by the page, so a retried submit is never saved twice. */
    id: z.string().uuid(),
    /** The form revision the owner answered. */
    revision: z.number().int().positive().safe(),
    answers: FormAnswersSchema,
    /** A field people never see. Anything in it means a script filled the form. */
    confirm: z.string().max(200).default(""),
    /** How long the page was open, in milliseconds. */
    elapsedMs: z.number().int().min(0).safe().default(0),
  })
  .strict();
export type FormSubmit = z.infer<typeof FormSubmitSchema>;

/* -------------------------------------------------------------- submissions */

export const FORM_SUBMISSION_STATUSES = ["new", "filed", "dismissed"] as const;
export type FormSubmissionStatus = (typeof FORM_SUBMISSION_STATUSES)[number];

/** One answered question, with its label as asked. */
export const FormAnswerSnapshotSchema = z
  .object({
    id: FormKey,
    label: label(200),
    type: z.enum(FORM_FIELD_TYPES),
    value: FormValueSchema,
    /** The unit a weight was given in, as asked. */
    unit: z.enum(["lb", "kg"]).optional(),
    /** For a file question: what each attached upload was called. */
    files: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            name: z.string().max(255),
            mimeType: z.string().max(128),
            bytes: z.number().int().positive(),
          })
          .strict(),
      )
      .max(FORM_UPLOADS_PER_FIELD)
      .optional(),
  })
  .strict();
export type FormAnswerSnapshot = z.infer<typeof FormAnswerSnapshotSchema>;

/**
 * The questions as they were asked beside the answers, so a submission reads
 * the same after the form is edited or retired.
 */
export const FormSnapshotSchema = z
  .array(
    z
      .object({
        id: FormKey,
        title: label(120),
        /** The repeat noun, or empty for a section answered once. */
        noun: z.string().trim().max(40).default(""),
        record: z.enum(FORM_SECTION_RECORDS).nullable().default(null),
        items: z
          .array(
            z
              .object({
                /** What the owner's answers call this item: the pet's name. */
                title: z.string().trim().max(200).default(""),
                answers: z.array(FormAnswerSnapshotSchema).max(40),
              })
              .strict(),
          )
          .max(FORM_MAX_ITEMS),
      })
      .strict(),
  )
  .max(30);
export type FormSnapshot = z.infer<typeof FormSnapshotSchema>;

/** The owner who sent a link form, read from its contact section. */
export interface FormContact {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
}

/* ------------------------------------------------------- the public version */

/** What an unauthenticated visitor receives: the questions and the look, nothing else. */
export interface PublicForm {
  linkId: string;
  revision: number;
  use: FormUse;
  title: string;
  intro: string;
  sections: FormSection[];
  branding: Form["branding"];
  confirmation: Form["confirmation"];
  consent: string;
}

export function publicForm(form: Form, revision: number, linkId: string): PublicForm {
  return {
    linkId,
    revision,
    use: form.use,
    title: form.title,
    intro: form.intro,
    sections: form.sections,
    branding: form.branding,
    confirmation: form.confirmation,
    consent: form.consent,
  };
}

/** `<form name>-<random>`: readable, and never guessable from another form's link. */
export const FormLinkId = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{4,62})[a-z0-9](?:\.[a-f0-9]{32})?$/);
