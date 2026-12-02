"use client";

import { useParams } from "next/navigation";
import { Printer } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { formFieldChoices, type FormField, type FormSection } from "@/lib/forms";

/*
 * A blank paper copy of a form, for owners who'd rather write. It lays the
 * same questions out with lines and boxes, so a filled-in copy can be
 * photographed and read back into the form (Forms → Add a paper form).
 */

const Line = ({ tall = false }: { tall?: boolean }) => (
  <div className={`border-b border-gray-400 ${tall ? "h-8" : "h-7"}`} aria-hidden="true" />
);

function Boxes({ choices, other = false }: { choices: string[]; other?: boolean }) {
  return (
    <div className="mt-1 flex flex-wrap gap-x-5 gap-y-1.5 text-sm">
      {choices.map((choice) => (
        <span key={choice} className="inline-flex items-center gap-1.5">
          <span className="inline-block h-3.5 w-3.5 border border-gray-600" aria-hidden="true" />
          {choice}
        </span>
      ))}
      {other ? <span className="inline-flex items-center gap-1.5">Other: ____________</span> : null}
    </div>
  );
}

function PaperField({ field }: { field: FormField }) {
  const label = (
    <p className="text-sm font-medium">
      {field.label}
      {field.required ? " *" : ""}
      {field.type === "multiselect" ? <span className="font-normal text-gray-600"> (check all that apply)</span> : null}
    </p>
  );
  let answer: React.ReactNode;
  switch (field.type) {
    case "yesno":
      answer = <Boxes choices={["Yes", "No"]} />;
      break;
    case "select":
    case "multiselect":
      answer = <Boxes choices={field.options} />;
      break;
    case "species":
      answer = <Boxes choices={["Dog", "Cat", "Bird", "Rabbit", "Horse"]} other />;
      break;
    case "sex":
      answer = <Boxes choices={formFieldChoices(field).map((choice) => choice.label)} />;
      break;
    case "longtext":
      answer = (
        <>
          <Line tall />
          <Line tall />
          <Line tall />
        </>
      );
      break;
    case "address":
      answer = (
        <>
          <Line tall />
          <div className="grid grid-cols-[1fr_5rem_7rem] gap-4">
            <Line tall />
            <Line tall />
            <Line tall />
          </div>
          <div className="mt-0.5 grid grid-cols-[1fr_5rem_7rem] gap-4 text-[10px] uppercase tracking-wide text-gray-500">
            <span>City</span>
            <span>State</span>
            <span>ZIP</span>
          </div>
        </>
      );
      break;
    case "date":
      answer = <p className="mt-2 text-sm tracking-[0.4em] text-gray-600">__ __ / __ __ / __ __ __ __</p>;
      break;
    case "weight":
      answer = (
        <div className="flex items-end gap-2">
          <div className="w-28">
            <Line tall />
          </div>
          <span className="text-sm">{field.unit}</span>
        </div>
      );
      break;
    case "file":
      answer = <p className="mt-1 text-sm text-gray-600">Bring a copy to your visit, or attach it on the online form.</p>;
      break;
    default:
      answer = <Line tall />;
  }
  return (
    <div className="break-inside-avoid">
      {label}
      {field.help && field.type !== "file" ? <p className="text-xs text-gray-600">{field.help}</p> : null}
      {answer}
    </div>
  );
}

function PaperSection({ section }: { section: FormSection }) {
  const copies = section.repeat ? Math.min(section.repeat.max, Math.max(2, section.repeat.min)) : 1;
  return (
    <section className="space-y-4">
      <h2 className="border-b-2 border-black pb-1 text-lg font-semibold">{section.title}</h2>
      {section.description ? <p className="text-sm text-gray-700">{section.description}</p> : null}
      {Array.from({ length: copies }, (_unused, index) => (
        <div key={index} className={section.repeat ? "space-y-4 rounded border border-gray-300 p-4" : "space-y-4"}>
          {section.repeat ? (
            <p className="text-sm font-semibold capitalize">
              {section.repeat.noun} {index + 1}
            </p>
          ) : null}
          {section.fields.map((field) => (
            <PaperField key={field.id} field={field} />
          ))}
        </div>
      ))}
      {section.repeat ? (
        <p className="text-xs text-gray-600">More than {copies}? Use the back of this page.</p>
      ) : null}
    </section>
  );
}

export default function PrintFormPage() {
  const id = useParams().id as string;
  const form = trpc.forms.get.useQuery({ id });
  const branding = trpc.settings.getBranding.useQuery();
  if (form.isLoading) return <p className="p-8 text-sm">Loading…</p>;
  if (!form.data) return <p className="p-8 text-sm">This form couldn&apos;t be opened.</p>;
  const definition = form.data.definition;
  const logo =
    definition.branding.logo === "clinic"
      ? branding.data?.logoUrl
      : definition.branding.logo === "none"
        ? null
        : definition.branding.logo;
  const clinicName = definition.branding.clinicName || branding.data?.name || "";

  return (
    <main className="mx-auto max-w-[48rem] px-10 py-10 print:max-w-none print:p-0">
      <style>{`@page { margin: 16mm; }`}</style>
      <div className="mb-6 flex justify-end print:hidden">
        <button
          type="button"
          onClick={() => window.print()}
          className="inline-flex items-center gap-2 rounded-md bg-gray-900 px-4 py-2 text-sm font-medium text-white"
        >
          <Printer className="h-4 w-4" aria-hidden="true" />
          Print
        </button>
      </div>
      <header className="mb-8 flex items-start justify-between gap-6">
        <div>
          <p className="text-sm font-semibold" style={{ color: definition.branding.accent }}>
            {clinicName}
          </p>
          <h1 className="mt-1 text-2xl font-bold">{definition.title}</h1>
          {definition.intro ? <p className="mt-2 text-sm text-gray-700">{definition.intro}</p> : null}
        </div>
        {logo ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={logo} alt="" className="h-16 w-16 object-contain" />
        ) : null}
      </header>
      <div className="space-y-8">
        {definition.sections.map((section) => (
          <PaperSection key={section.id} section={section} />
        ))}
      </div>
      {definition.consent ? <p className="mt-8 text-sm text-gray-700">{definition.consent}</p> : null}
      <div className="mt-8 grid grid-cols-[1fr_12rem] gap-6 break-inside-avoid">
        <div>
          <Line tall />
          <p className="mt-1 text-xs text-gray-600">Signature</p>
        </div>
        <div>
          <Line tall />
          <p className="mt-1 text-xs text-gray-600">Date</p>
        </div>
      </div>
      <p className="mt-10 text-[10px] text-gray-500">
        {definition.name} · version {form.data.revision}
      </p>
    </main>
  );
}
