"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { downloadCsv } from "@/lib/csv/serialize";
import { IMPORT_CSV_MAX_BYTES } from "@/lib/import/policy";
import {
  controls,
  rehearseClinic,
  reportCsv,
  sheetKeys,
  sheets,
  type Entries,
  type SourceTotals,
} from "@/lib/import/clinic-rehearsal";

export function ClinicRehearsal() {
  const form = useRef<HTMLFormElement>(null);
  const version = useRef(0);
  const [result, setResult] = useState<ReturnType<typeof rehearseClinic>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  function reset() {
    version.current++;
    setBusy(false);
    setResult(undefined);
    setError("");
  }
  async function check() {
    if (!form.current) return;
    const current = ++version.current;
    const data = new FormData(form.current);
    setBusy(true);
    setResult(undefined);
    setError("");
    try {
      const entries: Entries = {};
      const totals: SourceTotals = {};
      for (const key of sheetKeys) {
        const file = data.get(key);
        if (file instanceof File && file.size > IMPORT_CSV_MAX_BYTES) {
          setError(sheets[key][0] + " exceeds 5 MB. Choose a smaller file.");
          return;
        }
        const csv =
          file instanceof File && file.name
            ? new TextDecoder("utf-8", { fatal: true }).decode(
                await file.arrayBuffer(),
              )
            : undefined;
        if (version.current !== current) return;
        entries[key] = { csv, expected: String(data.get(key + "Rows") ?? "") };
      }
      for (const key of Object.keys(controls) as (keyof SourceTotals)[])
        totals[key] = String(data.get("total" + key) ?? "");
      setResult(rehearseClinic(entries, totals));
    } catch {
      if (version.current === current)
        setError("Check that all files are readable UTF-8 CSVs and try again.");
    } finally {
      if (version.current === current) setBusy(false);
    }
  }
  return (
    <details className="my-4 rounded-lg border border-border p-4">
      <summary className="cursor-pointer text-sm font-semibold">
        Rehearse a clinic migration
      </summary>
      <p className="mt-3 text-sm">
        Check a set of exports together before importing. Files stay in this
        tab. No records are saved or compared with the live clinic.
      </p>
      <p className="mt-2 text-sm text-muted-foreground">
        Map ezyVet Contacts to Owners and Animals to Patients using the headings
        below. Keep IDs unchanged. Enter independent counts from the source
        system. For an empty optional category, enter 0 and omit the file. Each
        CSV can have up to 10,000 rows and 5 MB.
      </p>
      <form
        ref={form}
        onChange={reset}
        onReset={reset}
        onSubmit={(e) => {
          e.preventDefault();
          void check();
        }}
        className="mt-4 space-y-4"
      >
        {sheetKeys.map((key) => (
          <fieldset key={key} className="min-w-0 border-t pt-3">
            <legend className="pr-2 text-sm font-medium">
              {sheets[key][0]}
              {key === "clients" || key === "patients" ? " (required)" : ""}
            </legend>
            <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
              <label className="min-w-0 text-xs">
                CSV file
                <Input
                  type="file"
                  accept=".csv,text/csv"
                  name={key}
                  aria-label={sheets[key][0] + " CSV"}
                />
              </label>
              <label className="text-xs">
                Source rows
                <Input
                  name={key + "Rows"}
                  inputMode="numeric"
                  aria-label={sheets[key][0] + " source rows"}
                />
              </label>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <button
                type="button"
                className="text-primary underline"
                onClick={() =>
                  downloadCsv(
                    "openvpm-" + key + ".csv",
                    sheets[key][1] + "\r\n",
                  )
                }
              >
                Get template
              </button>
              <span className="break-words">
                {sheets[key][1].split(",").join(" · ")}
              </span>
            </div>
          </fieldset>
        ))}
        <p className="text-sm text-muted-foreground">
          Use a single currency with two decimal places. Use monthly or annual
          for the plan interval and one balance per owner. Enter zero for unused
          intervals. Plans and balances are checks only. No cards, charges,
          balances or enrollments are transferred.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          {Object.entries(controls).map(([key, label]) => (
            <label key={key} className="text-xs">
              {label}
              <Input
                name={"total" + key}
                inputMode="decimal"
                placeholder="0.00"
              />
            </label>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy}>
            {busy ? "Checking files…" : "Check source files"}
          </Button>
          <Button type="reset" variant="outline">
            Clear files
          </Button>
        </div>
      </form>
      {error && (
        <p className="mt-3 text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {result && (
        <section className="mt-4 space-y-3 rounded-lg bg-muted/40 p-3 text-sm">
          <h4 className="font-semibold" role="status">
            {result.ready
              ? "Source checks passed. Preview each import below."
              : "Resolve source issues before import"}
          </h4>
          {result.summaries.map((s) => (
            <div key={s.sheet}>
              <p>
                {sheets[s.sheet][0]} · {s.matched} of {s.rows} rows matched ·{" "}
                {s.expected ?? "?"} expected
              </p>
              {s.issues.slice(0, 3).map((issue, i) => (
                <p key={i} className="text-xs text-destructive">
                  {issue.row ? `Row ${issue.row} · ` : ""}
                  {issue.reason}
                </p>
              ))}
              {s.issues.length > 3 && (
                <p className="text-xs">
                  See the report for {s.issues.length - 3} more issues.
                </p>
              )}
            </div>
          ))}
          <p>
            Matched amounts ·{" "}
            {Object.entries(result.amounts)
              .map(
                ([key, value]) =>
                  controls[key as keyof SourceTotals] +
                  " " +
                  (value / 100).toFixed(2),
              )
              .join(" · ")}
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              downloadCsv("clinic-source-check.csv", reportCsv(result))
            }
          >
            Download report
          </Button>
          <p className="text-xs">
            The report includes counts, amounts and row numbers. Keep it
            private. Review history with a clinician and confirm balances with
            billing before switching.
          </p>
        </section>
      )}
    </details>
  );
}
