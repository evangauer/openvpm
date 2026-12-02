"use client";

import React, { createContext, useContext, useRef, useState } from "react";
import { FileText, Loader2, Paperclip, Plus, X } from "lucide-react";
import {
  FORM_UPLOADS_PER_FIELD,
  formFieldChoices,
  formItemCount,
  formTyped,
  formVisibleFields,
  type FormAddressValue,
  type FormField,
  type FormItem,
  type FormSection,
  type FormValue,
} from "@/lib/forms";

export interface FormUploadedFile {
  id: string;
  name: string;
  bytes: number;
  mimeType: string;
}

/**
 * How a file question attaches files where the form is shown. The owner's
 * page uploads to the form's link; the builder preview and staff entry of a
 * paper copy can't attach anything.
 */
export interface FormUploads {
  upload: ((file: File) => Promise<FormUploadedFile>) | null;
  /** Files attached so far, by id, so a question can show their names. */
  files: ReadonlyMap<string, FormUploadedFile>;
  remember: (file: FormUploadedFile) => void;
}

const FormUploadsContext = createContext<FormUploads>({ upload: null, files: new Map(), remember: () => {} });
export const FormUploadsProvider = FormUploadsContext.Provider;

/** State for FormUploadsProvider: an uploader plus the names of what it has sent. */
export function useFormUploads(upload: FormUploads["upload"]): FormUploads {
  const [files, setFiles] = useState<ReadonlyMap<string, FormUploadedFile>>(new Map());
  return {
    upload,
    files,
    remember: (file) => setFiles((current) => new Map(current).set(file.id, file)),
  };
}

function sizeText(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function FileInput({
  id,
  value,
  onChange,
  invalid,
  describedBy,
}: {
  id: string;
  value: string[];
  onChange: (value: string[]) => void;
  invalid: boolean;
  describedBy?: string;
}) {
  const uploads = useContext(FormUploadsContext);
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const full = value.length + busy >= FORM_UPLOADS_PER_FIELD;

  async function add(list: FileList | null) {
    if (!list || !uploads.upload) return;
    setProblem(null);
    const chosen = Array.from(list).slice(0, FORM_UPLOADS_PER_FIELD - value.length);
    setBusy((count) => count + chosen.length);
    let next = value;
    for (const file of chosen) {
      try {
        const uploaded = await uploads.upload(file);
        uploads.remember(uploaded);
        next = [...next, uploaded.id];
        onChange(next);
      } catch (error) {
        setProblem(error instanceof Error ? error.message : "That file didn't upload. Try again.");
      } finally {
        setBusy((count) => count - 1);
      }
    }
    if (inputRef.current) inputRef.current.value = "";
  }

  return (
    <div className="space-y-2" aria-describedby={describedBy}>
      {value.length ? (
        <ul className="space-y-2">
          {value.map((uploadId) => {
            const file = uploads.files.get(uploadId);
            return (
              <li
                key={uploadId}
                className="flex items-center gap-3 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm"
              >
                <FileText className="h-4 w-4 shrink-0 text-gray-500" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-gray-900">{file?.name ?? "Attached file"}</span>
                {file ? <span className="shrink-0 text-gray-500">{sizeText(file.bytes)}</span> : null}
                <button
                  type="button"
                  onClick={() => onChange(value.filter((item) => item !== uploadId))}
                  className="rounded p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-900"
                  aria-label={`Remove ${file?.name ?? "file"}`}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {uploads.upload ? (
        <>
          <input
            ref={inputRef}
            id={id}
            type="file"
            multiple
            accept="application/pdf,image/jpeg,image/png,image/webp"
            className="sr-only"
            disabled={full}
            aria-invalid={invalid}
            aria-describedby={describedBy}
            onChange={(event) => void add(event.target.files)}
          />
          <label
            htmlFor={id}
            className={`inline-flex cursor-pointer items-center gap-2 rounded-lg border border-dashed px-4 py-2.5 text-sm font-medium ${
              invalid ? "border-red-500 text-red-700" : "border-gray-300 text-gray-700"
            } hover:border-[color:var(--form-accent)] hover:text-gray-900 ${full ? "pointer-events-none opacity-50" : ""}`}
          >
            {busy ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Paperclip className="h-4 w-4" aria-hidden="true" />
            )}
            {busy ? "Uploading…" : value.length ? "Attach another" : "Attach a photo or PDF"}
          </label>
          <p className="text-xs text-gray-500">PDF, JPG or PNG, up to 4 MB each.</p>
        </>
      ) : (
        <p className="rounded-lg border border-dashed border-gray-300 px-4 py-2.5 text-sm text-gray-500">
          Owners attach a photo or PDF here.
        </p>
      )}
      {problem ? (
        <p className="text-sm font-medium text-red-600" role="alert">
          {problem}
        </p>
      ) : null}
    </div>
  );
}

const US_STATES = [
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA",
  "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM",
  "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA",
  "WV", "WI", "WY", "PR", "VI", "GU",
];

const control =
  "block w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-base text-gray-900 shadow-sm placeholder:text-gray-400 focus:border-[color:var(--form-accent)] focus:outline-none focus:ring-2 focus:ring-[color:var(--form-accent-soft)] aria-[invalid=true]:border-red-500 sm:text-sm";

/** Where an error belongs: `section.item.field`, or `section.item` for the item as a whole. */
export function formErrorKey(section: string, item: number, field = ""): string {
  return field ? `${section}.${item}.${field}` : `${section}.${item}`;
}

const INPUT_TYPES: Partial<Record<FormField["type"], { type: string; inputMode?: "numeric" | "decimal" | "tel" | "email"; autoComplete?: string }>> = {
  email: { type: "email", inputMode: "email", autoComplete: "email" },
  phone: { type: "tel", inputMode: "tel", autoComplete: "tel" },
  number: { type: "text", inputMode: "decimal" },
  weight: { type: "text", inputMode: "decimal" },
  date: { type: "text", inputMode: "numeric" },
  zip: { type: "text", inputMode: "numeric", autoComplete: "postal-code" },
};

const AUTOCOMPLETE: Record<string, string> = {
  first_name: "given-name",
  last_name: "family-name",
};

function AddressInput({
  id,
  value,
  onChange,
  invalid,
  describedBy,
}: {
  id: string;
  value: FormAddressValue | undefined;
  onChange: (value: FormAddressValue) => void;
  invalid: boolean;
  describedBy?: string;
}) {
  const current: FormAddressValue = value ?? { line1: "", line2: "", city: "", state: "", postalCode: "" };
  const set = (part: keyof FormAddressValue, next: string) => onChange({ ...current, [part]: next });
  return (
    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_6rem_7rem]" aria-describedby={describedBy}>
      <input
        id={id}
        className={`${control} sm:col-span-3`}
        placeholder="Street address"
        autoComplete="address-line1"
        aria-invalid={invalid}
        value={current.line1}
        onChange={(event) => set("line1", event.target.value)}
      />
      <input
        className={`${control} sm:col-span-3`}
        placeholder="Apartment, unit, farm name (optional)"
        aria-label="Address line 2"
        autoComplete="address-line2"
        value={current.line2}
        onChange={(event) => set("line2", event.target.value)}
      />
      <input
        className={control}
        placeholder="City"
        aria-label="City"
        autoComplete="address-level2"
        aria-invalid={invalid}
        value={current.city}
        onChange={(event) => set("city", event.target.value)}
      />
      <select
        className={control}
        aria-label="State"
        autoComplete="address-level1"
        aria-invalid={invalid}
        value={current.state}
        onChange={(event) => set("state", event.target.value)}
      >
        <option value="">State</option>
        {US_STATES.map((state) => (
          <option key={state} value={state}>
            {state}
          </option>
        ))}
      </select>
      <input
        className={control}
        placeholder="ZIP"
        aria-label="ZIP code"
        inputMode="numeric"
        autoComplete="postal-code"
        aria-invalid={invalid}
        value={current.postalCode}
        onChange={(event) => set("postalCode", formTyped("zip", event.target.value))}
      />
    </div>
  );
}

/** One question, with its label, help and error. */
export function FormFieldInput({
  field,
  value,
  onChange,
  error,
  id,
}: {
  field: FormField;
  value: FormValue | undefined;
  onChange: (value: FormValue) => void;
  error?: string | null;
  id: string;
}) {
  const helpId = field.help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [helpId, errorId].filter(Boolean).join(" ") || undefined;
  const invalid = Boolean(error);
  const label = (
    <>
      {field.label}
      {field.required ? (
        <span className="ml-0.5 text-red-600" aria-hidden="true">
          *
        </span>
      ) : null}
    </>
  );

  let input: React.ReactNode;
  const grouped = field.type === "yesno" || field.type === "multiselect" || field.type === "file";
  if (field.type === "file") {
    input = (
      <FileInput
        id={id}
        value={Array.isArray(value) ? value : []}
        onChange={onChange}
        invalid={invalid}
        describedBy={describedBy}
      />
    );
  } else if (field.type === "yesno") {
    input = (
      <div className="flex gap-2" role="radiogroup" aria-labelledby={`${id}-label`} aria-describedby={describedBy}>
        {[true, false].map((choice) => (
          <label
            key={String(choice)}
            className={`flex cursor-pointer items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium ${
              value === choice
                ? "border-[color:var(--form-accent)] bg-[color:var(--form-accent-soft)] text-gray-900"
                : "border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
            }`}
          >
            <input
              type="radio"
              name={id}
              className="sr-only"
              checked={value === choice}
              onChange={() => onChange(choice)}
              aria-invalid={invalid}
            />
            {choice ? "Yes" : "No"}
          </label>
        ))}
      </div>
    );
  } else if (field.type === "multiselect") {
    const chosen = Array.isArray(value) ? value : [];
    input = (
      <div className="grid gap-2 sm:grid-cols-2" role="group" aria-labelledby={`${id}-label`} aria-describedby={describedBy}>
        {field.options.map((option) => (
          <label key={option} className="flex items-center gap-2 text-sm text-gray-800">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-gray-300 accent-[color:var(--form-accent)]"
              checked={chosen.includes(option)}
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? field.options.filter((item) => item === option || chosen.includes(item))
                    : chosen.filter((item) => item !== option),
                )
              }
            />
            {option}
          </label>
        ))}
      </div>
    );
  } else if (field.type === "select" || field.type === "species" || field.type === "sex") {
    input = (
      <select
        id={id}
        className={control}
        value={typeof value === "string" ? value : ""}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={invalid}
        aria-describedby={describedBy}
      >
        <option value="">Choose…</option>
        {formFieldChoices(field).map((choice) => (
          <option key={choice.value} value={choice.value}>
            {choice.label}
          </option>
        ))}
      </select>
    );
  } else if (field.type === "longtext") {
    input = (
      <textarea
        id={id}
        rows={3}
        className={control}
        value={typeof value === "string" ? value : ""}
        maxLength={2000}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={invalid}
        aria-describedby={describedBy}
      />
    );
  } else if (field.type === "address") {
    input = (
      <AddressInput
        id={id}
        value={value && typeof value === "object" && !Array.isArray(value) ? value : undefined}
        onChange={onChange}
        invalid={invalid}
        describedBy={describedBy}
      />
    );
  } else {
    const kind = INPUT_TYPES[field.type] ?? { type: "text" };
    input = (
      <div className="relative">
        <input
          id={id}
          type={kind.type}
          inputMode={kind.inputMode}
          autoComplete={AUTOCOMPLETE[field.id] ?? kind.autoComplete}
          placeholder={field.type === "date" ? "MM/DD/YYYY" : undefined}
          className={`${control} ${field.type === "weight" ? "pr-12" : ""}`}
          value={typeof value === "string" ? value : ""}
          maxLength={field.type === "text" ? 200 : undefined}
          onChange={(event) => onChange(formTyped(field.type, event.target.value))}
          aria-invalid={invalid}
          aria-describedby={describedBy}
        />
        {field.type === "weight" ? (
          <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-gray-500">
            {field.unit}
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-1.5" data-form-field={id}>
      {grouped ? (
        <p id={`${id}-label`} className="text-sm font-medium text-gray-900">
          {label}
        </p>
      ) : (
        <label id={`${id}-label`} htmlFor={id} className="block text-sm font-medium text-gray-900">
          {label}
        </label>
      )}
      {field.help ? (
        <p id={helpId} className="text-sm text-gray-500">
          {field.help}
        </p>
      ) : null}
      {input}
      {error ? (
        <p id={errorId} className="text-sm font-medium text-red-600">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * A section's questions for every item the owner is answering, following
 * earlier answers. A repeating section adds and removes items ("Add another pet").
 */
export function FormSectionFields({
  section,
  items,
  onChange,
  errors = {},
  idPrefix,
}: {
  section: FormSection;
  items: FormItem[];
  onChange: (items: FormItem[]) => void;
  errors?: Record<string, string>;
  idPrefix: string;
}) {
  const count = formItemCount(section, items.length);
  const list = Array.from({ length: count }, (_unused, index) => items[index] ?? {});
  const setItem = (index: number, next: FormItem) =>
    onChange(list.map((item, position) => (position === index ? next : item)));
  const noun = section.repeat?.noun ?? "";

  return (
    <div className="space-y-6">
      {list.map((item, index) => {
        const title = (section.repeat?.title ?? [])
          .map((id) => item[id])
          .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
          .join(" ");
        return (
          <div
            key={index}
            className={section.repeat ? "space-y-4 rounded-xl border border-gray-200 bg-gray-50/60 p-4" : "space-y-4"}
          >
            {section.repeat ? (
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-gray-900">
                  {title || `${noun.charAt(0).toUpperCase()}${noun.slice(1)} ${index + 1}`}
                </p>
                {count > section.repeat.min ? (
                  <button
                    type="button"
                    onClick={() => onChange(list.filter((_item, position) => position !== index))}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm text-gray-600 hover:bg-gray-100"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                    Remove {noun}
                  </button>
                ) : null}
              </div>
            ) : null}
            {errors[formErrorKey(section.id, index)] ? (
              <p className="text-sm font-medium text-red-600">{errors[formErrorKey(section.id, index)]}</p>
            ) : null}
            {formVisibleFields(section, item).map((field) => (
              <FormFieldInput
                key={field.id}
                id={`${idPrefix}-${section.id}-${index}-${field.id}`}
                field={field}
                value={item[field.id]}
                error={errors[formErrorKey(section.id, index, field.id)]}
                onChange={(value) => setItem(index, { ...item, [field.id]: value })}
              />
            ))}
          </div>
        );
      })}
      {section.repeat && count < section.repeat.max ? (
        <button
          type="button"
          onClick={() => onChange([...list, {}])}
          className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:border-[color:var(--form-accent)] hover:text-gray-900"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          Add another {noun}
        </button>
      ) : null}
    </div>
  );
}
