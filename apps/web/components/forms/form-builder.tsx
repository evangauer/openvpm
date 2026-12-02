"use client";

import React, { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import {
  FORM_CONTACT_FIELDS,
  FORM_PATIENT_FIELDS,
  FormSchema,
  formFieldChoices,
  type Form,
  type FormField,
  type FormFieldType,
  type FormSection,
} from "@/lib/forms";
import { Button } from "@/components/ui/button";
import { FormRunner } from "./form-runner";

const TYPE_LABELS: Record<FormFieldType, string> = {
  text: "Short answer",
  longtext: "Paragraph",
  email: "Email",
  phone: "Phone",
  number: "Number",
  weight: "Weight",
  date: "Date",
  zip: "ZIP code",
  address: "Address",
  select: "One choice",
  multiselect: "Several choices",
  yesno: "Yes or no",
  species: "Species",
  sex: "Sex",
};
const PICKABLE_TYPES: FormFieldType[] = [
  "text",
  "longtext",
  "yesno",
  "select",
  "multiselect",
  "date",
  "number",
  "weight",
  "phone",
  "email",
  "address",
];

/** Questions whose ids map onto client or patient records keep their type. */
const FIXED_IDS = new Set<string>([...Object.values(FORM_CONTACT_FIELDS), ...Object.values(FORM_PATIENT_FIELDS)]);
/** Questions every form of its kind must ask. */
const REQUIRED_IDS = new Set<string>([
  FORM_CONTACT_FIELDS.firstName,
  FORM_CONTACT_FIELDS.lastName,
  FORM_PATIENT_FIELDS.name,
  FORM_PATIENT_FIELDS.species,
]);

const input =
  "block w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function uniqueId(prefix: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  let index = 1;
  while (used.has(`${prefix}_${index}`)) index++;
  return `${prefix}_${index}`;
}

function move<T>(list: T[], from: number, to: number): T[] {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

/** The form's problems in words a clinic can act on: where, and what. */
function problems(definition: Form): string[] {
  const parsed = FormSchema.safeParse(definition);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => {
    const [kind, sectionIndex, , fieldIndex] = issue.path;
    if (kind !== "sections" || typeof sectionIndex !== "number") return issue.message;
    const section = definition.sections[sectionIndex];
    const field = typeof fieldIndex === "number" ? section?.fields[fieldIndex] : undefined;
    return [section?.title, field?.label].filter(Boolean).join(" › ") + `: ${issue.message}`;
  });
}

function FieldEditor({
  field,
  index,
  section,
  sectionIndex,
  onChange,
  onMove,
  onRemove,
}: {
  field: FormField;
  index: number;
  section: FormSection;
  sectionIndex: number;
  onChange: (field: FormField) => void;
  onMove: (to: number) => void;
  onRemove: () => void;
}) {
  const id = `field-${sectionIndex}-${index}`;
  const fixed = section.record !== null && FIXED_IDS.has(field.id);
  const required = section.record !== null && REQUIRED_IDS.has(field.id);
  const controllers = section.fields
    .slice(0, index)
    .filter((earlier) => ["yesno", "select", "species", "sex"].includes(earlier.type));
  const controller = controllers.find((earlier) => earlier.id === field.showIf?.field);

  return (
    <div className="space-y-3 rounded-lg border bg-background p-3" data-field-editor={field.id}>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-[12rem] flex-1 space-y-1">
          <label htmlFor={`${id}-label`} className="text-xs font-medium text-muted-foreground">
            Question
          </label>
          <input
            id={`${id}-label`}
            className={input}
            value={field.label}
            onChange={(event) => onChange({ ...field, label: event.target.value })}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${id}-type`} className="text-xs font-medium text-muted-foreground">
            Answer
          </label>
          <select
            id={`${id}-type`}
            className={input}
            value={field.type}
            disabled={fixed}
            onChange={(event) => {
              const type = event.target.value as FormFieldType;
              onChange({
                ...field,
                type,
                options:
                  (type === "select" || type === "multiselect") && !field.options.length
                    ? ["Option 1", "Option 2"]
                    : field.options,
              });
            }}
          >
            {(fixed ? [field.type] : PICKABLE_TYPES).map((type) => (
              <option key={type} value={type}>
                {TYPE_LABELS[type]}
              </option>
            ))}
          </select>
        </div>
        <label className="flex items-center gap-2 pb-2 text-sm">
          <input
            type="checkbox"
            checked={field.required}
            disabled={required}
            onChange={(event) => onChange({ ...field, required: event.target.checked })}
            className="h-4 w-4 accent-primary"
          />
          Required
        </label>
        <div className="flex gap-1 pb-1">
          <Button type="button" size="icon" variant="ghost" aria-label="Move question up" onClick={() => onMove(index - 1)}>
            <ArrowUp className="h-4 w-4" />
          </Button>
          <Button type="button" size="icon" variant="ghost" aria-label="Move question down" onClick={() => onMove(index + 1)}>
            <ArrowDown className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={`Remove question ${field.label}`}
            disabled={required}
            onClick={onRemove}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>
      <div className="space-y-1">
        <label htmlFor={`${id}-help`} className="text-xs font-medium text-muted-foreground">
          Help text (optional)
        </label>
        <input
          id={`${id}-help`}
          className={input}
          value={field.help}
          onChange={(event) => onChange({ ...field, help: event.target.value })}
        />
      </div>
      {field.type === "select" || field.type === "multiselect" ? (
        <div className="space-y-1">
          <label htmlFor={`${id}-options`} className="text-xs font-medium text-muted-foreground">
            Choices, one per line
          </label>
          <textarea
            id={`${id}-options`}
            rows={Math.max(2, field.options.length)}
            className={input}
            value={field.options.join("\n")}
            onChange={(event) =>
              onChange({ ...field, options: event.target.value.split("\n").map((line) => line.replace(/^\s+/, "")) })
            }
            onBlur={() => onChange({ ...field, options: field.options.map((line) => line.trim()).filter(Boolean) })}
          />
        </div>
      ) : null}
      {field.type === "weight" ? (
        <label className="flex items-center gap-2 text-sm">
          Unit
          <select
            className={`${input} w-auto`}
            value={field.unit}
            onChange={(event) => onChange({ ...field, unit: event.target.value as "lb" | "kg" })}
          >
            <option value="lb">Pounds (lb)</option>
            <option value="kg">Kilograms (kg)</option>
          </select>
        </label>
      ) : null}
      {controllers.length && !required ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label htmlFor={`${id}-when`} className="text-muted-foreground">
            Ask
          </label>
          <select
            id={`${id}-when`}
            className={`${input} w-auto`}
            value={field.showIf?.field ?? ""}
            onChange={(event) => {
              const next = controllers.find((earlier) => earlier.id === event.target.value);
              onChange({
                ...field,
                showIf: next
                  ? { field: next.id, equals: next.type === "yesno" ? true : (formFieldChoices(next)[0]?.value ?? "") }
                  : null,
              });
            }}
          >
            <option value="">always</option>
            {controllers.map((earlier) => (
              <option key={earlier.id} value={earlier.id}>
                only when “{earlier.label}” is
              </option>
            ))}
          </select>
          {controller ? (
            <select
              aria-label="Answer that shows this question"
              className={`${input} w-auto`}
              value={String(field.showIf?.equals)}
              onChange={(event) =>
                onChange({
                  ...field,
                  showIf: {
                    field: controller.id,
                    equals: controller.type === "yesno" ? event.target.value === "true" : event.target.value,
                  },
                })
              }
            >
              {controller.type === "yesno"
                ? [
                    <option key="true" value="true">
                      Yes
                    </option>,
                    <option key="false" value="false">
                      No
                    </option>,
                  ]
                : formFieldChoices(controller).map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.label}
                    </option>
                  ))}
            </select>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function FormBuilder({
  definition,
  onChange,
  clinicName,
}: {
  definition: Form;
  onChange: (definition: Form) => void;
  clinicName: string;
}) {
  const [previewKey, setPreviewKey] = useState(0);
  const issues = useMemo(() => problems(definition), [definition]);
  const set = (patch: Partial<Form>) => onChange({ ...definition, ...patch });
  const setSection = (index: number, section: FormSection) =>
    set({ sections: definition.sections.map((item, position) => (position === index ? section : item)) });

  const previewForm = FormSchema.safeParse(definition).success ? definition : null;

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,28rem)]">
      <div className="space-y-6">
        {issues.length ? (
          <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <p className="font-medium">Fix these before saving:</p>
            <ul className="mt-1 list-disc pl-5">
              {issues.slice(0, 5).map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <section className="space-y-3 rounded-xl border bg-card p-4" aria-labelledby="builder-form-heading">
          <h2 id="builder-form-heading" className="font-semibold">
            Form
          </h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor="builder-name" className="text-xs font-medium text-muted-foreground">
                Name (only your team sees this)
              </label>
              <input id="builder-name" className={input} value={definition.name} onChange={(event) => set({ name: event.target.value })} />
            </div>
            <div className="space-y-1">
              <label htmlFor="builder-title" className="text-xs font-medium text-muted-foreground">
                Title owners see
              </label>
              <input id="builder-title" className={input} value={definition.title} onChange={(event) => set({ title: event.target.value })} />
            </div>
          </div>
          <div className="space-y-1">
            <label htmlFor="builder-intro" className="text-xs font-medium text-muted-foreground">
              Welcome message
            </label>
            <textarea id="builder-intro" rows={2} className={input} value={definition.intro} onChange={(event) => set({ intro: event.target.value })} />
          </div>
          <p className="text-sm text-muted-foreground">
            {definition.use === "booking"
              ? "Asked on your booking page. The booking page already asks who the owner and pet are."
              : "Shared by link, QR code, or embedded on your website."}
          </p>
        </section>

        {definition.sections.map((section, sectionIndex) => (
          <section
            key={`${section.id}-${sectionIndex}`}
            className="space-y-3 rounded-xl border bg-card p-4"
            aria-label={`Section ${section.title}`}
          >
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-[12rem] flex-1 space-y-1">
                <label htmlFor={`section-${sectionIndex}-title`} className="text-xs font-medium text-muted-foreground">
                  Section
                </label>
                <input
                  id={`section-${sectionIndex}-title`}
                  className={`${input} font-medium`}
                  value={section.title}
                  onChange={(event) => setSection(sectionIndex, { ...section, title: event.target.value })}
                />
              </div>
              {section.record ? (
                <span className="pb-2 text-xs text-muted-foreground">
                  {section.record === "client" ? "Fills in the client record" : "Each pet becomes a patient"}
                </span>
              ) : (
                <div className="flex gap-1 pb-1">
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="Move section up"
                    disabled={sectionIndex === 0 || definition.sections[sectionIndex - 1]?.record === "client"}
                    onClick={() => set({ sections: move(definition.sections, sectionIndex, sectionIndex - 1) })}
                  >
                    <ArrowUp className="h-4 w-4" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="Move section down"
                    onClick={() => set({ sections: move(definition.sections, sectionIndex, sectionIndex + 1) })}
                  >
                    <ArrowDown className="h-4 w-4" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={`Remove section ${section.title}`}
                    disabled={definition.sections.length === 1}
                    onClick={() => set({ sections: definition.sections.filter((_item, position) => position !== sectionIndex) })}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              )}
            </div>
            {section.fields.map((field, index) => (
              <FieldEditor
                key={`${field.id}-${index}`}
                field={field}
                index={index}
                section={section}
                sectionIndex={sectionIndex}
                onChange={(next) =>
                  setSection(sectionIndex, {
                    ...section,
                    fields: section.fields.map((item, position) => (position === index ? next : item)),
                  })
                }
                onMove={(to) => setSection(sectionIndex, { ...section, fields: move(section.fields, index, to) })}
                onRemove={() =>
                  setSection(sectionIndex, {
                    ...section,
                    fields: section.fields
                      .filter((_item, position) => position !== index)
                      // A question that depended on this one is now always asked.
                      .map((item) => (item.showIf?.field === field.id ? { ...item, showIf: null } : item)),
                  })
                }
              />
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                setSection(sectionIndex, {
                  ...section,
                  fields: [
                    ...section.fields,
                    {
                      id: uniqueId("q", section.fields.map((item) => item.id)),
                      label: "New question",
                      help: "",
                      type: "text",
                      required: false,
                      options: [],
                      unit: "lb",
                      showIf: null,
                    },
                  ],
                })
              }
            >
              <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
              Add question
            </Button>
          </section>
        ))}
        <Button
          type="button"
          variant="outline"
          onClick={() =>
            set({
              sections: [
                ...definition.sections,
                {
                  id: uniqueId("section", definition.sections.map((item) => item.id)),
                  title: "More questions",
                  description: "",
                  repeat: null,
                  record: null,
                  fields: [
                    { id: "q_1", label: "New question", help: "", type: "text", required: false, options: [], unit: "lb", showIf: null },
                  ],
                },
              ],
            })
          }
        >
          <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
          Add section
        </Button>

        <section className="space-y-3 rounded-xl border bg-card p-4" aria-labelledby="builder-look-heading">
          <h2 id="builder-look-heading" className="font-semibold">
            Look and finish
          </h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor="builder-clinic" className="text-xs font-medium text-muted-foreground">
                Clinic name shown
              </label>
              <input
                id="builder-clinic"
                className={input}
                placeholder={clinicName}
                value={definition.branding.clinicName}
                onChange={(event) => set({ branding: { ...definition.branding, clinicName: event.target.value } })}
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="builder-accent" className="text-xs font-medium text-muted-foreground">
                Color
              </label>
              <input
                id="builder-accent"
                type="color"
                className="h-10 w-20 cursor-pointer rounded-md border"
                value={definition.branding.accent}
                onChange={(event) => set({ branding: { ...definition.branding, accent: event.target.value } })}
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="builder-phone" className="text-xs font-medium text-muted-foreground">
                Phone shown (optional)
              </label>
              <input
                id="builder-phone"
                className={input}
                value={definition.branding.phone}
                onChange={(event) => set({ branding: { ...definition.branding, phone: event.target.value } })}
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="builder-email" className="text-xs font-medium text-muted-foreground">
                Email shown (optional)
              </label>
              <input
                id="builder-email"
                className={input}
                value={definition.branding.email}
                onChange={(event) => set({ branding: { ...definition.branding, email: event.target.value } })}
              />
            </div>
          </div>
          {definition.use === "link" ? (
            <>
              <div className="space-y-1">
                <label htmlFor="builder-consent" className="text-xs font-medium text-muted-foreground">
                  Note above the Send button (optional)
                </label>
                <textarea
                  id="builder-consent"
                  rows={2}
                  className={input}
                  value={definition.consent}
                  onChange={(event) => set({ consent: event.target.value })}
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="builder-thanks-title" className="text-xs font-medium text-muted-foreground">
                    Thank-you heading
                  </label>
                  <input
                    id="builder-thanks-title"
                    className={input}
                    value={definition.confirmation.title}
                    onChange={(event) => set({ confirmation: { ...definition.confirmation, title: event.target.value } })}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="builder-thanks-body" className="text-xs font-medium text-muted-foreground">
                    Thank-you message
                  </label>
                  <input
                    id="builder-thanks-body"
                    className={input}
                    value={definition.confirmation.body}
                    onChange={(event) => set({ confirmation: { ...definition.confirmation, body: event.target.value } })}
                  />
                </div>
              </div>
            </>
          ) : null}
        </section>
      </div>

      <aside className="xl:sticky xl:top-4 xl:max-h-[calc(100vh-2rem)] xl:overflow-y-auto" aria-label="Preview">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-muted-foreground">Preview</h2>
          <Button type="button" variant="ghost" size="sm" onClick={() => setPreviewKey((key) => key + 1)}>
            Clear answers
          </Button>
        </div>
        <div className="rounded-xl border bg-gray-50 p-4">
          {previewForm ? (
            <FormRunner
              key={previewKey}
              form={{
                linkId: "preview",
                revision: 1,
                use: previewForm.use,
                title: previewForm.title,
                intro: previewForm.intro,
                sections: previewForm.sections,
                branding: previewForm.branding,
                confirmation: previewForm.confirmation,
                consent: previewForm.consent,
              }}
              clinic={{
                name: previewForm.branding.clinicName || clinicName,
                phone: previewForm.branding.phone,
                email: previewForm.branding.email,
                logoUrl: null,
              }}
              onSubmit={async () => ({ ok: true })}
            />
          ) : (
            <p className="text-sm text-muted-foreground">The preview returns once the form has no problems.</p>
          )}
        </div>
      </aside>
    </div>
  );
}
