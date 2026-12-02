"use client";

import React, { useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, ImageIcon, Loader2, Plus, Trash2 } from "lucide-react";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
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
  file: "Photo or PDF",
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
  "file",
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
const fieldLabel = "text-xs font-medium text-muted-foreground";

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

function QuestionEditor({
  field,
  index,
  count,
  section,
  sectionIndex,
  open,
  onToggle,
  onChange,
  onMove,
  onRemove,
}: {
  field: FormField;
  index: number;
  count: number;
  section: FormSection;
  sectionIndex: number;
  open: boolean;
  onToggle: () => void;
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
  const conditionText = controller
    ? `Only if “${controller.label}” is ${
        typeof field.showIf?.equals === "boolean"
          ? field.showIf.equals
            ? "Yes"
            : "No"
          : (formFieldChoices(controller).find((choice) => choice.value === field.showIf?.equals)?.label ??
            String(field.showIf?.equals))
      }`
    : null;

  return (
    <li className={cn("rounded-lg border bg-background", open && "ring-1 ring-primary/30")} data-field-editor={field.id}>
      <div className="flex items-center gap-1 pr-1">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-controls={`${id}-editor`}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-l-lg px-3 py-2.5 text-left hover:bg-muted/50"
        >
          <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{index + 1}</span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{field.label || "Untitled question"}</span>
            <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
              <span>{TYPE_LABELS[field.type]}</span>
              {field.required ? <span>· Required</span> : null}
              {conditionText ? <span className="truncate">· {conditionText}</span> : null}
            </span>
          </span>
          <ChevronDown
            className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")}
            aria-hidden="true"
          />
        </button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          aria-label={`Move ${field.label} up`}
          disabled={index === 0}
          onClick={() => onMove(index - 1)}
        >
          <ArrowUp className="h-4 w-4" />
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          aria-label={`Move ${field.label} down`}
          disabled={index === count - 1}
          onClick={() => onMove(index + 1)}
        >
          <ArrowDown className="h-4 w-4" />
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-8 w-8 text-muted-foreground hover:text-destructive"
          aria-label={`Remove question ${field.label}`}
          disabled={required}
          title={required ? "Every form of this kind asks this" : undefined}
          onClick={onRemove}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>

      {open ? (
        <div id={`${id}-editor`} className="space-y-3 border-t px-3 pb-3 pt-3 sm:pl-11">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
            <div className="space-y-1">
              <label htmlFor={`${id}-label`} className={fieldLabel}>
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
              <label htmlFor={`${id}-type`} className={fieldLabel}>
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
          </div>
          <div className="space-y-1">
            <label htmlFor={`${id}-help`} className={fieldLabel}>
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
              <label htmlFor={`${id}-options`} className={fieldLabel}>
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
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={field.required}
                disabled={required}
                onChange={(event) => onChange({ ...field, required: event.target.checked })}
                className="h-4 w-4 accent-primary"
              />
              Required
            </label>
            {field.type === "weight" ? (
              <label className="flex items-center gap-2">
                Unit
                <select
                  className={`${input} w-auto py-1.5`}
                  value={field.unit}
                  onChange={(event) => onChange({ ...field, unit: event.target.value as "lb" | "kg" })}
                >
                  <option value="lb">Pounds</option>
                  <option value="kg">Kilograms</option>
                </select>
              </label>
            ) : null}
            {controllers.length && !required ? (
              <span className="flex flex-wrap items-center gap-2">
                <label htmlFor={`${id}-when`}>Ask</label>
                <select
                  id={`${id}-when`}
                  className={`${input} w-auto py-1.5`}
                  value={field.showIf?.field ?? ""}
                  onChange={(event) => {
                    const next = controllers.find((earlier) => earlier.id === event.target.value);
                    onChange({
                      ...field,
                      showIf: next
                        ? {
                            field: next.id,
                            equals: next.type === "yesno" ? true : (formFieldChoices(next)[0]?.value ?? ""),
                          }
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
                    className={`${input} w-auto py-1.5`}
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
              </span>
            ) : null}
          </div>
          {fixed ? (
            <p className="text-xs text-muted-foreground">
              {section.record === "client"
                ? "This answer fills in the client record when you file a submission."
                : "This answer fills in the patient record when you file a submission."}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** Upload a logo for this form only, through the practice's public branding files. */
async function uploadFormLogo(file: File): Promise<string> {
  const body = new FormData();
  body.append("file", file);
  body.append("category", "branding");
  body.append("purpose", "form-logo");
  const response = await fetch("/api/upload", {
    method: "POST",
    body,
    headers: { "Idempotency-Key": crypto.randomUUID() },
  });
  const result = (await response.json().catch(() => ({}))) as { url?: string; error?: string };
  if (!response.ok || !result.url) throw new Error(result.error ?? "The logo didn't upload. Try again.");
  return result.url;
}

function LogoPicker({
  value,
  clinicLogoUrl,
  onChange,
}: {
  value: Form["branding"]["logo"];
  clinicLogoUrl: string | null;
  onChange: (logo: Form["branding"]["logo"]) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const custom = value !== "clinic" && value !== "none";
  const shown = value === "clinic" ? clinicLogoUrl : custom ? value : null;

  return (
    <fieldset className="space-y-2">
      <legend className={fieldLabel}>Logo</legend>
      <div className="flex flex-wrap items-center gap-4">
        <div className="grid h-16 w-16 shrink-0 place-items-center overflow-hidden rounded-lg border bg-white">
          {shown ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={shown} alt="" className="h-full w-full object-contain p-1" />
          ) : (
            <ImageIcon className="h-6 w-6 text-muted-foreground" aria-hidden="true" />
          )}
        </div>
        <div className="space-y-1.5 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="form-logo"
              className="accent-primary"
              checked={value === "clinic"}
              onChange={() => onChange("clinic")}
            />
            Clinic logo {clinicLogoUrl ? null : <span className="text-muted-foreground">(add one in Settings)</span>}
          </label>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="form-logo"
                className="accent-primary"
                checked={custom}
                onChange={() => fileRef.current?.click()}
              />
              A logo for this form
            </label>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="sr-only"
              aria-label="Upload a logo for this form"
              onChange={async (event) => {
                const file = event.target.files?.[0];
                if (!file) return;
                setProblem(null);
                setUploading(true);
                try {
                  onChange(await uploadFormLogo(file));
                } catch (error) {
                  setProblem(error instanceof Error ? error.message : "The logo didn't upload.");
                } finally {
                  setUploading(false);
                  event.target.value = "";
                }
              }}
            />
            {uploading ? <Loader2 className="h-4 w-4 animate-spin" aria-label="Uploading" /> : null}
            {custom && !uploading ? (
              <button type="button" className="text-primary hover:underline" onClick={() => fileRef.current?.click()}>
                Replace
              </button>
            ) : null}
          </div>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="form-logo"
              className="accent-primary"
              checked={value === "none"}
              onChange={() => onChange("none")}
            />
            No logo
          </label>
        </div>
      </div>
      {problem ? (
        <p className="text-sm text-destructive" role="alert">
          {problem}
        </p>
      ) : null}
    </fieldset>
  );
}

export function FormBuilder({
  definition,
  onChange,
  clinicName,
  clinicLogoUrl = null,
}: {
  definition: Form;
  onChange: (definition: Form) => void;
  clinicName: string;
  clinicLogoUrl?: string | null;
}) {
  const [previewKey, setPreviewKey] = useState(0);
  const [openField, setOpenField] = useState<string | null>(null);
  const [view, setView] = useState<"edit" | "preview">("edit");
  const issues = useMemo(() => problems(definition), [definition]);
  const set = (patch: Partial<Form>) => onChange({ ...definition, ...patch });
  const setBranding = (patch: Partial<Form["branding"]>) => set({ branding: { ...definition.branding, ...patch } });
  const setSection = (index: number, section: FormSection) =>
    set({ sections: definition.sections.map((item, position) => (position === index ? section : item)) });

  const previewForm = FormSchema.safeParse(definition).success ? definition : null;
  const logoUrl =
    definition.branding.logo === "clinic"
      ? clinicLogoUrl
      : definition.branding.logo === "none"
        ? null
        : definition.branding.logo;

  return (
    <div className="space-y-4">
      <div className="inline-flex rounded-lg border bg-muted/50 p-1 xl:hidden" role="tablist" aria-label="Builder view">
        {(["edit", "preview"] as const).map((item) => (
          <button
            key={item}
            type="button"
            role="tab"
            aria-selected={view === item}
            onClick={() => setView(item)}
            className={cn(
              "rounded-md px-4 py-1.5 text-sm font-medium",
              view === item ? "bg-background shadow-sm" : "text-muted-foreground",
            )}
          >
            {item === "edit" ? "Edit" : "Preview"}
          </button>
        ))}
      </div>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
        <div className={cn("space-y-6", view === "preview" && "hidden xl:block")}>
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
            <div className="flex items-center justify-between gap-2">
              <h2 id="builder-form-heading" className="font-semibold">
                Form
              </h2>
              <Badge variant="secondary">{definition.use === "booking" ? "Booking page intake" : "Shared by link"}</Badge>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="builder-name" className={fieldLabel}>
                  Name (only your team sees this)
                </label>
                <input id="builder-name" className={input} value={definition.name} onChange={(event) => set({ name: event.target.value })} />
              </div>
              <div className="space-y-1">
                <label htmlFor="builder-title" className={fieldLabel}>
                  Title owners see
                </label>
                <input id="builder-title" className={input} value={definition.title} onChange={(event) => set({ title: event.target.value })} />
              </div>
            </div>
            <div className="space-y-1">
              <label htmlFor="builder-intro" className={fieldLabel}>
                Welcome message
              </label>
              <textarea id="builder-intro" rows={2} className={input} value={definition.intro} onChange={(event) => set({ intro: event.target.value })} />
            </div>
          </section>

          {definition.sections.map((section, sectionIndex) => (
            <section
              key={`${section.id}-${sectionIndex}`}
              className="space-y-3 rounded-xl border bg-card p-4"
              aria-label={`Section ${section.title}`}
            >
              <div className="flex items-center gap-2">
                <label htmlFor={`section-${sectionIndex}-title`} className="sr-only">
                  Section title
                </label>
                <input
                  id={`section-${sectionIndex}-title`}
                  className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-2 py-1 text-base font-semibold hover:border-input focus-visible:border-input focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  value={section.title}
                  onChange={(event) => setSection(sectionIndex, { ...section, title: event.target.value })}
                />
                {section.record ? (
                  <Badge variant="secondary" className="shrink-0 font-normal">
                    {section.record === "client" ? "Client record" : section.repeat ? "Patient records" : "Patient record"}
                  </Badge>
                ) : (
                  <div className="flex shrink-0 gap-1">
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8"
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
                      className="h-8 w-8"
                      aria-label="Move section down"
                      disabled={sectionIndex === definition.sections.length - 1}
                      onClick={() => set({ sections: move(definition.sections, sectionIndex, sectionIndex + 1) })}
                    >
                      <ArrowDown className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8 text-muted-foreground hover:text-destructive"
                      aria-label={`Remove section ${section.title}`}
                      disabled={definition.sections.length === 1}
                      onClick={() => set({ sections: definition.sections.filter((_item, position) => position !== sectionIndex) })}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                )}
              </div>
              <ol className="space-y-2">
                {section.fields.map((field, index) => {
                  const key = `${section.id}.${field.id}`;
                  return (
                    <QuestionEditor
                      key={`${field.id}-${index}`}
                      field={field}
                      index={index}
                      count={section.fields.length}
                      section={section}
                      sectionIndex={sectionIndex}
                      open={openField === key}
                      onToggle={() => setOpenField((current) => (current === key ? null : key))}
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
                  );
                })}
              </ol>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-primary"
                onClick={() => {
                  const id = uniqueId("q", section.fields.map((item) => item.id));
                  setSection(sectionIndex, {
                    ...section,
                    fields: [
                      ...section.fields,
                      { id, label: "New question", help: "", type: "text", required: false, options: [], unit: "lb", showIf: null },
                    ],
                  });
                  setOpenField(`${section.id}.${id}`);
                }}
              >
                <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
                Add question
              </Button>
            </section>
          ))}
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              const id = uniqueId("section", definition.sections.map((item) => item.id));
              set({
                sections: [
                  ...definition.sections,
                  {
                    id,
                    title: "More questions",
                    description: "",
                    repeat: null,
                    record: null,
                    fields: [
                      { id: "q_1", label: "New question", help: "", type: "text", required: false, options: [], unit: "lb", showIf: null },
                    ],
                  },
                ],
              });
              setOpenField(`${id}.q_1`);
            }}
          >
            <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
            Add section
          </Button>

          <section className="space-y-4 rounded-xl border bg-card p-4" aria-labelledby="builder-look-heading">
            <h2 id="builder-look-heading" className="font-semibold">
              Look and finish
            </h2>
            <LogoPicker
              value={definition.branding.logo}
              clinicLogoUrl={clinicLogoUrl}
              onChange={(logo) => setBranding({ logo })}
            />
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
              <div className="space-y-1">
                <label htmlFor="builder-clinic" className={fieldLabel}>
                  Clinic name shown
                </label>
                <input
                  id="builder-clinic"
                  className={input}
                  placeholder={clinicName}
                  value={definition.branding.clinicName}
                  onChange={(event) => setBranding({ clinicName: event.target.value })}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="builder-accent" className={fieldLabel}>
                  Color
                </label>
                <input
                  id="builder-accent"
                  type="color"
                  className="h-10 w-20 cursor-pointer rounded-md border"
                  value={definition.branding.accent}
                  onChange={(event) => setBranding({ accent: event.target.value })}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="builder-phone" className={fieldLabel}>
                  Phone shown (optional)
                </label>
                <input
                  id="builder-phone"
                  className={input}
                  value={definition.branding.phone}
                  onChange={(event) => setBranding({ phone: event.target.value })}
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <label htmlFor="builder-email" className={fieldLabel}>
                  Email shown (optional)
                </label>
                <input
                  id="builder-email"
                  className={input}
                  value={definition.branding.email}
                  onChange={(event) => setBranding({ email: event.target.value })}
                />
              </div>
            </div>
            {definition.use === "link" ? (
              <>
                <div className="space-y-1">
                  <label htmlFor="builder-consent" className={fieldLabel}>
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
                    <label htmlFor="builder-thanks-title" className={fieldLabel}>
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
                    <label htmlFor="builder-thanks-body" className={fieldLabel}>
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

        <aside
          className={cn(
            "xl:sticky xl:top-4 xl:block xl:max-h-[calc(100vh-2rem)] xl:overflow-y-auto",
            view === "edit" && "hidden",
          )}
          aria-label="Preview"
        >
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-muted-foreground">What owners see</h2>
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
                  logoUrl,
                }}
                onSubmit={async () => ({ ok: true })}
              />
            ) : (
              <p className="text-sm text-muted-foreground">The preview returns once the form has no problems.</p>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
