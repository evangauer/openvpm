import { z } from "zod";
import {
  FORM_CONTACT_FIELDS,
  FORM_CONTACT_SECTION,
  FORM_PATIENT_FIELDS,
  FORM_UPLOAD_MAX_FILES,
  FORM_UPLOADS_PER_FIELD,
  FormAddressValueSchema,
  isFormUploadId,
  formFieldChoices,
  type FormAnswers,
  type FormContact,
  type FormField,
  type FormFieldType,
  type FormItem,
  type FormSection,
  type FormSnapshot,
  type FormValue,
} from "./schema";

/*
 * The answer rules a form's page and the server share: how an answer is tidied
 * as it's typed, how it's kept, why it can't be accepted, and how a finished
 * set of answers is recorded. Adapted from OpenAMS hosted forms (AGPL-3.0).
 */

type FormShape = { sections: FormSection[] };

export function formFieldVisible(field: FormField, item: FormItem): boolean {
  return !field.showIf || item[field.showIf.field] === field.showIf.equals;
}

/** The fields of a section an owner is asked for one item, following earlier answers. */
export function formVisibleFields(section: FormSection, item: FormItem): FormField[] {
  const visible: FormField[] = [];
  for (const field of section.fields)
    if (
      !field.showIf ||
      (visible.some((earlier) => earlier.id === field.showIf!.field) &&
        formFieldVisible(field, item))
    )
      visible.push(field);
  return visible;
}

export function formValueEmpty(value: FormValue | undefined): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return !value.trim();
  if (typeof value === "boolean") return false;
  if (Array.isArray(value)) return !value.length;
  return !Object.values(value).some((part) => String(part ?? "").trim());
}

/** How many items of a section the owner is answering: at least the section's minimum. */
export function formItemCount(section: FormSection, answered: number): number {
  if (!section.repeat) return 1;
  return Math.min(section.repeat.max, Math.max(section.repeat.min, answered));
}

const EMAIL = z.string().email().max(254);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/* --------------------------------------------------------------- formatting */

const digitsOf = (value: string) => value.replace(/\D/g, "");
const grouped = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const pad2 = (digits: string) => digits.padStart(2, "0");

/**
 * A phone number as it is typed. Ten digits become (518) 555-0142, with an
 * optional extension after an x; a number that starts with + and another
 * country's code is left as its digits. A leading 1 or +1 is dropped: no area
 * code starts with 1.
 */
function phoneTyped(input: string): string {
  const text = input.trimStart();
  if (text.startsWith("+") && !/^\+\s*1/.test(text)) {
    const rest = text
      .slice(1)
      .replace(/[^\d ]/g, "")
      .replace(/ {2,}/g, " ")
      .trimStart();
    return `+${rest}`.slice(0, 20);
  }
  const mark = text.search(/x/i);
  const digits = digitsOf(mark === -1 ? text : text.slice(0, mark))
    .replace(/^1+/, "")
    .slice(0, 10);
  if (!digits) return "";
  if (digits.length <= 3) return `(${digits}`;
  if (digits.length <= 6) return `(${digits.slice(0, 3)}) ${digits.slice(3)}`;
  const number = `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  return mark === -1 || digits.length < 10
    ? number
    : `${number} x${digitsOf(text.slice(mark)).slice(0, 6)}`;
}

/** A number as it is typed: digits, one decimal point and, where allowed, a leading minus. */
function numberTyped(
  input: string,
  rules: { decimals: number; groupFrom: number; negative?: boolean },
): string {
  const text = input.replace(/[^\d.-]/g, "");
  const sign = rules.negative && text.startsWith("-") ? "-" : "";
  const [whole = "", ...rest] = text.replace(/-/g, "").split(".");
  const digits = whole.replace(/^0+(?=\d)/, "").slice(0, 12);
  const shown = digits.length >= rules.groupFrom ? grouped(digits) : digits;
  if (!rest.length || !rules.decimals) return sign + shown;
  return `${sign}${shown || "0"}.${rest.join("").slice(0, rules.decimals)}`;
}

/** A date as it is typed, toward MM/DD/YYYY. Slashes are optional: 3/14 and 0314 both work. */
function dateTyped(input: string): string {
  const text = input.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (iso) return `${pad2(iso[2])}/${pad2(iso[3])}/${iso[1]}`;
  const parts = text.split(/[^\d]+/);
  if (parts.length > 1 && parts[0] && parts[0].length <= 2 && parts[1].length <= 2) {
    const month = pad2(parts[0]);
    if (parts.length === 2) return `${month}/${parts[1]}`;
    const day = parts[1] ? pad2(parts[1]) : "";
    return `${month}/${day}/${parts.slice(2).join("").slice(0, 4)}`;
  }
  // A run of digits. A first digit that can only be a whole month or day gets its zero.
  let rest = digitsOf(text);
  const take = (lone: RegExp) => {
    const part = lone.test(rest) ? `0${rest[0]}` : rest.slice(0, 2);
    rest = rest.slice(lone.test(rest) ? 1 : 2);
    return part;
  };
  const month = take(/^[2-9]/);
  if (!rest) return month;
  const day = take(/^[4-9]/);
  return rest ? `${month}/${day}/${rest.slice(0, 4)}` : `${month}/${day}`;
}

/**
 * What an input shows while an owner types: the same answer, tidied as it
 * goes. Applying it to its own result changes nothing, so it is safe on every
 * keystroke.
 */
export function formTyped(type: FormFieldType, input: string): string {
  switch (type) {
    case "phone":
      return phoneTyped(input);
    case "number":
      return numberTyped(input, { decimals: 4, groupFrom: 5, negative: true });
    case "weight":
      return numberTyped(input, { decimals: 2, groupFrom: 99 }).slice(0, 8);
    case "zip": {
      const digits = digitsOf(input).slice(0, 9);
      return digits.length > 5 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : digits;
    }
    case "date":
      return dateTyped(input);
    case "email":
      return input.replace(/\s/g, "");
    default:
      return input;
  }
}

/**
 * An answer as it is kept: one spelling for each value, however it was typed
 * or pasted. 5185550142 and (518) 555-0142 are the same phone number.
 */
export function formStored(type: FormFieldType, input: string): string {
  const text = input.trim();
  switch (type) {
    case "phone":
      return phoneTyped(text).replace(/ x$/, "").trim();
    case "number":
    case "weight": {
      const plain = text.replace(/[,\s]/g, "").replace(/(lbs?|kg)$/i, "").replace(/\.$/, "");
      return plain.startsWith(".") ? `0${plain}` : plain;
    }
    case "date": {
      const typed = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(dateTyped(text));
      return typed ? `${typed[3]}-${typed[1]}-${typed[2]}` : text;
    }
    case "zip":
    case "email":
      return formTyped(type, text);
    default:
      return text;
  }
}

function validDate(value: string) {
  if (!DATE.test(value)) return false;
  const date = new Date(`${value}T12:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value)
    return false;
  const year = Number(value.slice(0, 4));
  return year >= 1900 && year <= 2100;
}

/** Why one answer can't be accepted, or null. Shared by the page and the server. */
export function formFieldError(field: FormField, value: FormValue | undefined): string | null {
  if (field.type === "file") {
    const ids = Array.isArray(value) ? value : [];
    if (value !== undefined && !Array.isArray(value)) return "Attach the file again.";
    if (!ids.length) return field.required ? "Attach a file." : null;
    if (ids.length > FORM_UPLOADS_PER_FIELD) return `Attach up to ${FORM_UPLOADS_PER_FIELD} files here.`;
    if (ids.some((id) => !isFormUploadId(id)) || new Set(ids).size !== ids.length) return "Attach the file again.";
    return null;
  }
  if (field.type === "yesno") {
    if (typeof value === "boolean") return null;
    return field.required || !formValueEmpty(value) ? "Choose yes or no." : null;
  }
  if (field.type === "address") {
    if (formValueEmpty(value)) return field.required ? "Enter the address." : null;
    const parsed = FormAddressValueSchema.safeParse(value);
    if (!parsed.success) return "Enter the address.";
    const { line1, city, state, postalCode } = parsed.data;
    if (!line1 || !city) return "Enter the street and city.";
    if (!/^[A-Za-z]{2}$/.test(state)) return "Choose the state.";
    if (!/^\d{5}(-\d{4})?$/.test(postalCode)) return "Enter a 5-digit ZIP code.";
    return null;
  }
  if (field.type === "multiselect") {
    if (formValueEmpty(value)) return field.required ? "Choose at least one." : null;
    if (
      !Array.isArray(value) ||
      value.some((choice) => !field.options.includes(choice)) ||
      new Set(value).size !== value.length
    )
      return "Choose from the list.";
    return null;
  }
  if (formValueEmpty(value)) return field.required ? "This is required." : null;
  if (typeof value !== "string") return "Enter a value.";
  const text = formStored(field.type, value);
  switch (field.type) {
    case "text":
      return text.length > 200 ? "Keep this under 200 characters." : null;
    case "longtext":
      return text.length > 2000 ? "Keep this under 2,000 characters." : null;
    case "email":
      return EMAIL.safeParse(text).success ? null : "Enter an email address like name@example.com.";
    case "phone": {
      const digits = digitsOf(text.split(" x")[0]).length;
      return (text.startsWith("+") ? digits >= 8 && digits <= 15 : digits === 10)
        ? null
        : "Enter a 10-digit phone number, area code first.";
    }
    case "number":
      return /^-?\d{1,12}(\.\d{1,4})?$/.test(text) ? null : "Enter a number.";
    case "weight":
      return /^\d{1,5}(\.\d{1,2})?$/.test(text) && Number(text) > 0
        ? null
        : `Enter the weight in ${field.unit === "kg" ? "kilograms" : "pounds"}.`;
    case "zip":
      return /^\d{5}(-\d{4})?$/.test(text) ? null : "Enter a 5-digit ZIP code.";
    case "date":
      return validDate(text) ? null : "Enter a date as MM/DD/YYYY.";
    case "select":
    case "species":
    case "sex":
      // Exactly one of the choices: a padded "Yes " must not pass here and then
      // miss the condition of a question that depends on it.
      return formFieldChoices(field).some((choice) => choice.value === value)
        ? null
        : "Choose from the list.";
    default:
      return null;
  }
}

export interface FormIssue {
  section: string;
  item: number;
  /** Empty when the problem is with the section as a whole. */
  field: string;
  message: string;
}

export interface FormAnswerInput {
  answers: FormAnswers;
}

/** Everything that stops a submission from being accepted. */
export function formIssues(form: FormShape, input: FormAnswerInput): FormIssue[] {
  const issues: FormIssue[] = [];
  for (const section of form.sections) {
    const answered = input.answers[section.id] ?? [];
    if (section.repeat && answered.length > section.repeat.max)
      issues.push({ section: section.id, item: 0, field: "", message: `Add up to ${section.repeat.max}.` });
    const count = formItemCount(section, answered.length);
    for (let index = 0; index < count; index++) {
      const item = answered[index] ?? {};
      for (const field of formVisibleFields(section, item)) {
        const message = formFieldError(field, item[field.id]);
        if (message) issues.push({ section: section.id, item: index, field: field.id, message });
      }
    }
  }
  const attached = formAttachedUploads(form, input.answers);
  if (attached.length > FORM_UPLOAD_MAX_FILES) {
    const extra = attached[FORM_UPLOAD_MAX_FILES]!;
    issues.push({
      section: extra.section,
      item: extra.item,
      field: extra.field,
      message: `This form takes up to ${FORM_UPLOAD_MAX_FILES} files in all. Remove one.`,
    });
  }
  return issues;
}

/** Every upload the answers attach, where it was attached, in question order. */
export function formAttachedUploads(
  form: FormShape,
  answers: FormAnswers,
): { id: string; section: string; item: number; field: string }[] {
  return form.sections.flatMap((section) => {
    const answered = answers[section.id] ?? [];
    return Array.from({ length: formItemCount(section, answered.length) }, (_unused, index) => {
      const item = answered[index] ?? {};
      return formVisibleFields(section, item)
        .filter((field) => field.type === "file")
        .flatMap((field) => {
          const value = item[field.id];
          return Array.isArray(value)
            ? value.map((id) => ({ id, section: section.id, item: index, field: field.id }))
            : [];
        });
    }).flat();
  });
}

function cleanValue(field: FormField, value: FormValue): FormValue {
  // A choice is kept exactly as listed; everything else typed gets its one spelling.
  if (typeof value === "string")
    return ["select", "species", "sex"].includes(field.type) ? value : formStored(field.type, value);
  if (field.type === "address") return FormAddressValueSchema.parse(value);
  return value;
}

/**
 * The answered questions in the order they were asked, with their labels. Call
 * this only for input that has no issues.
 */
export interface FormUploadInfo {
  name: string;
  mimeType: string;
  bytes: number;
}

export function formSnapshot(
  form: FormShape,
  input: FormAnswerInput,
  /** What each attached upload is called, keyed by its id. */
  uploads: ReadonlyMap<string, FormUploadInfo> = new Map(),
): FormSnapshot {
  return form.sections.flatMap((section) => {
    const answered = input.answers[section.id] ?? [];
    const items = Array.from({ length: formItemCount(section, answered.length) }, (_unused, index) => {
      const item = answered[index] ?? {};
      const answers = formVisibleFields(section, item).flatMap((field) => {
        const value = item[field.id];
        return formValueEmpty(value)
          ? []
          : [
              {
                id: field.id,
                label: field.label,
                type: field.type,
                value: cleanValue(field, value!),
                ...(field.type === "weight" ? { unit: field.unit } : {}),
                ...(field.type === "file" && Array.isArray(value)
                  ? {
                      files: value.flatMap((id) => {
                        const info = uploads.get(id);
                        return info ? [{ id, ...info }] : [];
                      }),
                    }
                  : {}),
              },
            ];
      });
      const title = (section.repeat?.title ?? [])
        .flatMap((id) => answers.filter((answer) => answer.id === id))
        .map((answer) => formValueText(answer.value, answer.type))
        .join(" ")
        .trim()
        .slice(0, 200);
      return { title, answers };
    });
    // Items keep their place; a section with nothing answered at all is left out.
    return items.some((item) => item.answers.length)
      ? [{ id: section.id, title: section.title, noun: section.repeat?.noun ?? "", record: section.record, items }]
      : [];
  });
}

const snapshotText = (answers: FormSnapshot[number]["items"][number]["answers"], id: string) => {
  const value = answers.find((answer) => answer.id === id)?.value;
  return typeof value === "string" ? value.trim() : "";
};

/** The owner who sent a link form, read from the contact section of a snapshot. */
export function formContact(sections: FormSnapshot): FormContact {
  const answers =
    sections.find((section) => section.id === FORM_CONTACT_SECTION)?.items[0]?.answers ?? [];
  return {
    firstName: snapshotText(answers, FORM_CONTACT_FIELDS.firstName).slice(0, 128),
    lastName: snapshotText(answers, FORM_CONTACT_FIELDS.lastName).slice(0, 128),
    email: snapshotText(answers, FORM_CONTACT_FIELDS.email).slice(0, 254),
    phone: snapshotText(answers, FORM_CONTACT_FIELDS.phone).slice(0, 32),
  };
}

/** A pet the owner described, read from a patient section of a snapshot. */
export interface FormPet {
  section: string;
  item: number;
  name: string;
  species: string;
  breed: string;
  sex: string;
  dob: string;
  /** The weight in kilograms, or null when not given. */
  weightKg: number | null;
  color: string;
  microchip: string;
}

const KG_PER_LB = 0.45359237;

/** Every pet a link form's answers describe, in the order the owner added them. */
export function formPets(sections: FormSnapshot): FormPet[] {
  return sections
    .filter((section) => section.record === "patient")
    .flatMap((section) =>
      section.items.flatMap((item, index) => {
        const text = (id: string) => snapshotText(item.answers, id);
        const name = text(FORM_PATIENT_FIELDS.name);
        if (!name) return [];
        const weight = text(FORM_PATIENT_FIELDS.weight);
        const unit =
          item.answers.find((answer) => answer.id === FORM_PATIENT_FIELDS.weight)?.unit ?? "lb";
        const kg = weight ? Number(weight) * (unit === "kg" ? 1 : KG_PER_LB) : null;
        return [
          {
            section: section.id,
            item: index,
            name: name.slice(0, 128),
            species: text(FORM_PATIENT_FIELDS.species),
            breed: text(FORM_PATIENT_FIELDS.breed).slice(0, 128),
            sex: text(FORM_PATIENT_FIELDS.sex),
            dob: text(FORM_PATIENT_FIELDS.dob),
            weightKg: kg !== null && Number.isFinite(kg) ? Math.round(kg * 1000) / 1000 : null,
            color: text(FORM_PATIENT_FIELDS.color).slice(0, 64),
            microchip: text(FORM_PATIENT_FIELDS.microchip).slice(0, 64),
          },
        ];
      }),
    );
}

/** An answer as a person reads it. */
export function formValueText(value: FormValue, type?: FormFieldType, unit?: "lb" | "kg", files?: { name: string }[]): string {
  if (type === "file" && files?.length) return files.map((file) => file.name).join(", ");
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) {
    if (type === "file") return value.length === 1 ? "1 file" : `${value.length} files`;
    return value.join(", ");
  }
  if (typeof value === "object")
    return [
      value.line1,
      value.line2,
      [value.city, [value.state, value.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
    ]
      .filter(Boolean)
      .join(", ");
  if (type === "phone") return formStored("phone", value) || value;
  if (type === "number" && /^-?\d+(\.\d+)?$/.test(value)) return formTyped("number", value);
  if (type === "weight" && unit) return `${value} ${unit}`;
  if (type === "species" || type === "sex")
    return formFieldChoices({ type, options: [] }).find((choice) => choice.value === value)?.label ?? value;
  if (type === "date" && DATE.test(value)) {
    const [year, month, day] = value.split("-");
    return `${month}/${day}/${year}`;
  }
  return value;
}

/** The readable start of a link: "New client & pet" becomes "new-client-pet". */
export function formSlug(name: string): string {
  return (
    name
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-/, "")
      .replace(/-$/, "")
      .slice(0, 40)
      .replace(/-$/, "") || "form"
  );
}
