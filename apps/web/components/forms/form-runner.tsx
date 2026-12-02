"use client";

import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { CheckCircle2, Phone, Mail } from "lucide-react";
import {
  formIssues,
  type FormAnswers,
  type FormItem,
  type PublicForm,
} from "@/lib/forms";
import {
  FormSectionFields,
  FormUploadsProvider,
  formErrorKey,
  useFormUploads,
  type FormUploadedFile,
} from "./form-fields";

/** CSS variables the form inputs read for the clinic's color. */
export function formAccentStyle(accent: string): React.CSSProperties {
  return {
    ["--form-accent" as string]: accent,
    ["--form-accent-soft" as string]: `color-mix(in srgb, ${accent} 14%, white)`,
  };
}

export interface FormRunnerClinic {
  name: string;
  phone: string;
  email: string;
  logoUrl: string | null;
}

export type FormRunnerResult =
  | { ok: true }
  | { ok: false; message: string; refresh?: boolean };

/**
 * An owner filling in a form: every section on one page, checked with the
 * same rules the server uses before anything is sent. `onSubmit` sends it;
 * the preview in the builder passes one that sends nothing.
 */
export function FormRunner({
  form,
  clinic,
  open = true,
  embedded = false,
  upload = null,
  initialAnswers,
  submitLabel = "Send",
  showHeader = true,
  confirmOnSend = true,
  onSubmit,
}: {
  form: PublicForm;
  clinic: FormRunnerClinic;
  open?: boolean;
  embedded?: boolean;
  /** Sends one attached file; null where files can't be attached (a preview). */
  upload?: ((file: File) => Promise<FormUploadedFile>) | null;
  /** Answers to start from, such as those read from a paper copy. */
  initialAnswers?: FormAnswers;
  submitLabel?: string;
  showHeader?: boolean;
  /** Show the owner's thank-you once sent. Staff entry moves on instead. */
  confirmOnSend?: boolean;
  onSubmit: (input: { id: string; answers: FormAnswers; elapsedMs: number; confirm: string }) => Promise<FormRunnerResult>;
}) {
  const idPrefix = useId().replace(/:/g, "");
  const [answers, setAnswers] = useState<FormAnswers>(initialAnswers ?? {});
  const uploads = useFormUploads(upload);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [confirm, setConfirm] = useState("");
  const startedAt = useRef(Date.now());
  // One id per send attempt: a retried send is recognized, a changed one is new.
  const requestId = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEmbedHeight(embedded);

  const setSection = (sectionId: string, items: FormItem[]) => {
    requestId.current = null;
    setAnswers((current) => ({ ...current, [sectionId]: items }));
  };

  const issueMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const issue of formIssues(form, { answers }))
      map[formErrorKey(issue.section, issue.item, issue.field)] ??= issue.message;
    return map;
  }, [form, answers]);

  // Once the owner has tried to send, errors follow their edits.
  const shownErrors = Object.keys(errors).length ? issueMap : {};

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (sending) return;
    if (Object.keys(issueMap).length) {
      setErrors(issueMap);
      setMessage("Check the highlighted answers.");
      requestAnimationFrame(() => {
        const first = rootRef.current?.querySelector<HTMLElement>("[aria-invalid='true']");
        first?.focus();
        first?.scrollIntoView({ block: "center", behavior: "smooth" });
        if (embedded && first) notifyParent("openvpm:form-show", first.getBoundingClientRect().top);
      });
      return;
    }
    setErrors({});
    setMessage(null);
    setSending(true);
    requestId.current ??= crypto.randomUUID();
    try {
      const result = await onSubmit({
        id: requestId.current,
        answers,
        elapsedMs: Date.now() - startedAt.current,
        confirm,
      });
      if (result.ok && !confirmOnSend) return;
      if (result.ok) {
        setSent(true);
        window.scrollTo({ top: 0 });
        if (embedded) notifyParent("openvpm:form-show", 0);
      } else setMessage(result.message);
    } finally {
      setSending(false);
    }
  }

  const accent = form.branding.accent;
  const header = !showHeader ? null : (
    <header className="space-y-3">
      <div className="flex items-center gap-3">
        {clinic.logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={clinic.logoUrl} alt="" className="h-10 w-10 rounded-lg object-contain" />
        ) : null}
        <p className="text-sm font-semibold" style={{ color: accent }}>
          {clinic.name}
        </p>
      </div>
      <h1 className="text-2xl font-bold tracking-tight text-gray-900">{form.title}</h1>
      {form.intro ? <p className="whitespace-pre-line text-gray-600">{form.intro}</p> : null}
    </header>
  );

  const contactLine = (
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-gray-600">
      {clinic.phone ? (
        <a href={`tel:${clinic.phone}`} className="inline-flex items-center gap-1.5 hover:text-gray-900">
          <Phone className="h-4 w-4" aria-hidden="true" />
          {clinic.phone}
        </a>
      ) : null}
      {clinic.email ? (
        <a href={`mailto:${clinic.email}`} className="inline-flex items-center gap-1.5 hover:text-gray-900">
          <Mail className="h-4 w-4" aria-hidden="true" />
          {clinic.email}
        </a>
      ) : null}
    </div>
  );

  if (!open)
    return (
      <div ref={rootRef} style={formAccentStyle(accent)} className="space-y-6">
        {header}
        <div className="rounded-2xl border border-gray-200 bg-white p-6">
          <h2 className="text-lg font-semibold text-gray-900">This form is closed</h2>
          <p className="mt-1 text-gray-600">Please contact the clinic directly.</p>
          <div className="mt-4">{contactLine}</div>
        </div>
      </div>
    );

  if (sent)
    return (
      <div ref={rootRef} style={formAccentStyle(accent)} className="space-y-6" role="status">
        <div className="rounded-2xl border border-gray-200 bg-white p-8 text-center">
          <CheckCircle2 className="mx-auto h-12 w-12" style={{ color: accent }} aria-hidden="true" />
          <h1 className="mt-4 text-xl font-semibold text-gray-900">{form.confirmation.title}</h1>
          <p className="mt-2 whitespace-pre-line text-gray-600">{form.confirmation.body}</p>
          <div className="mt-6 flex justify-center">{contactLine}</div>
        </div>
      </div>
    );

  return (
    <FormUploadsProvider value={uploads}>
    <div ref={rootRef} style={formAccentStyle(accent)}>
      <form onSubmit={submit} noValidate className="space-y-6">
        {header}
        {form.sections.map((section) => (
          <section
            key={section.id}
            aria-labelledby={`${idPrefix}-${section.id}-title`}
            className="space-y-4 rounded-2xl border border-gray-200 bg-white p-5 sm:p-6"
          >
            <div>
              <h2 id={`${idPrefix}-${section.id}-title`} className="text-lg font-semibold text-gray-900">
                {section.title}
              </h2>
              {section.description ? <p className="mt-1 text-sm text-gray-600">{section.description}</p> : null}
            </div>
            <FormSectionFields
              section={section}
              items={answers[section.id] ?? []}
              onChange={(items) => setSection(section.id, items)}
              errors={shownErrors}
              idPrefix={idPrefix}
            />
          </section>
        ))}
        {/* People never see this; a script that fills every field does. */}
        <div aria-hidden="true" className="absolute -left-[10000px] h-px w-px overflow-hidden">
          <label>
            Leave this empty
            <input tabIndex={-1} autoComplete="off" value={confirm} onChange={(event) => setConfirm(event.target.value)} />
          </label>
        </div>
        {form.consent ? <p className="whitespace-pre-line text-sm text-gray-600">{form.consent}</p> : null}
        {message ? (
          <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {message}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={sending}
          className="w-full rounded-lg px-4 py-3 text-base font-semibold text-white shadow-sm disabled:opacity-60 sm:w-auto"
          style={{ backgroundColor: accent }}
        >
          {sending ? "Sending…" : submitLabel}
        </button>
      </form>
    </div>
    </FormUploadsProvider>
  );
}

function notifyParent(type: string, value: number) {
  if (window.parent === window) return;
  window.parent.postMessage({ type, value: Math.round(value) }, "*");
}

/** In an embed, tell the clinic's page how tall the form is so it never scrolls inside itself. */
function useEmbedHeight(embedded: boolean) {
  useEffect(() => {
    if (!embedded) return;
    const send = () => notifyParent("openvpm:form-height", document.documentElement.scrollHeight);
    const observer = new ResizeObserver(send);
    observer.observe(document.body);
    send();
    return () => observer.disconnect();
  }, [embedded]);
}
