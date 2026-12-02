"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import { CalendarCheck, Camera, FilePlus2, Globe, Inbox, Loader2, ScanLine, X } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { EmptyState } from "@/components/common/empty-state";

const STATUS_FILTERS = [
  { value: "new", label: "To review" },
  { value: "filed", label: "Filed" },
  { value: "dismissed", label: "Dismissed" },
] as const;
type Status = (typeof STATUS_FILTERS)[number]["value"];

const FORM_STATUS_LABEL = { draft: "Draft", published: "Live", paused: "Paused" } as const;
const SOURCE = {
  link: { icon: Globe, label: "Online" },
  booking: { icon: CalendarCheck, label: "Booking request" },
  paper: { icon: ScanLine, label: "Paper" },
} as const;

function formatWhen(value: Date | string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function SubmissionsInbox({ status, onStatus }: { status: Status; onStatus: (status: Status) => void }) {
  const submissions = trpc.forms.submissions.useQuery({ status });
  const rows = submissions.data ?? [];

  return (
    <section aria-label="Submissions" className="space-y-4">
      <div className="flex gap-2" role="group" aria-label="Filter submissions">
        {STATUS_FILTERS.map((item) => (
          <Button
            key={item.value}
            size="sm"
            variant={status === item.value ? "default" : "outline"}
            aria-pressed={status === item.value}
            onClick={() => onStatus(item.value)}
          >
            {item.label}
          </Button>
        ))}
      </div>
      {submissions.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Inbox}
          title={status === "new" ? "Nothing to review" : `No ${status} submissions`}
          description={
            status === "new"
              ? "When an owner sends one of your forms, or you add a paper copy, it waits here until someone files it to a client."
              : undefined
          }
        />
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {rows.map((row) => {
            const source = SOURCE[row.source];
            const Icon = source.icon;
            return (
              <li key={row.id}>
                <Link
                  href={`/forms/submissions/${row.id}`}
                  className="flex items-center gap-4 px-4 py-3 hover:bg-muted/50"
                >
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-muted" title={source.label}>
                    <Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">
                      {row.contact ? `${row.contact.firstName} ${row.contact.lastName}`.trim() || "Owner" : "Owner"}
                    </span>
                    <span className="block truncate text-sm text-muted-foreground">
                      {row.formName} · {source.label}
                    </span>
                  </span>
                  <span className="hidden shrink-0 text-sm text-muted-foreground sm:block">{formatWhen(row.submittedAt)}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function FormAlertsSetting() {
  const utils = trpc.useUtils();
  const alerts = trpc.forms.alerts.useQuery();
  const update = trpc.forms.setAlerts.useMutation({
    onSuccess: (saved) => {
      utils.forms.alerts.setData(undefined, (current) => (current ? { ...current, ...saved } : current));
      toast.success(saved.enabled ? "Form emails turned on" : "Form emails turned off");
    },
    onError: (error) => toast.error(error.message),
  });
  if (!alerts.data) return null;
  const { enabled, email } = alerts.data;
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-xl border bg-card p-4">
      <Checkbox
        className="mt-0.5"
        checked={enabled}
        disabled={update.isPending}
        onChange={(event) => update.mutate({ enabled: event.currentTarget.checked })}
        aria-describedby="form-alerts-description"
      />
      <span>
        <span className="block text-sm font-medium">Email the clinic when a form arrives</span>
        <span id="form-alerts-description" className="mt-1 block text-sm text-muted-foreground">
          {email ? (
            <>
              When an owner sends a form online, we email <span className="font-medium text-foreground">{email}</span>{" "}
              with a link to it. Answers aren&apos;t included.
            </>
          ) : (
            <>
              Add your practice email in{" "}
              <Link href="/settings?tab=practice" className="font-medium text-primary hover:underline">
                Settings → Practice Info
              </Link>{" "}
              to get these emails.
            </>
          )}
        </span>
      </span>
    </label>
  );
}

function FormsList() {
  const forms = trpc.forms.list.useQuery();
  if (forms.isLoading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (!forms.data?.length)
    return (
      <EmptyState
        icon={FilePlus2}
        title="No forms yet"
        description="Start from a ready-made form, such as new client and pet or a refill request, and make it yours."
      />
    );
  return (
    <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {forms.data.map((form) => (
        <li key={form.id}>
          <Link
            href={`/forms/${form.id}`}
            className="flex h-full flex-col gap-3 rounded-xl border bg-card p-4 hover:border-primary/50 hover:bg-muted/30"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="font-medium">{form.name}</span>
              <Badge variant={form.status === "published" ? "default" : "secondary"} className="shrink-0">
                {FORM_STATUS_LABEL[form.status]}
              </Badge>
            </div>
            <span className="mt-auto text-sm text-muted-foreground">
              {form.use === "booking" ? "Asked on your booking page" : "Shared by link, QR code or website"}
              {form.newSubmissions ? (
                <span className="font-medium text-foreground"> · {form.newSubmissions} to review</span>
              ) : null}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function NewFormPanel({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const templates = trpc.forms.templates.useQuery();
  const create = trpc.forms.create.useMutation({
    onSuccess: ({ id }) => router.push(`/forms/${id}`),
    onError: (error) => toast.error(error.message),
  });
  return (
    <section aria-labelledby="new-form-heading" className="space-y-3 rounded-xl border bg-card p-4">
      <div className="flex items-center justify-between">
        <h2 id="new-form-heading" className="font-semibold">
          Start from a ready-made form
        </h2>
        <Button type="button" size="icon" variant="ghost" aria-label="Close" onClick={onClose}>
          <X className="h-4 w-4" />
        </Button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {(templates.data ?? []).map((template) => (
          <button
            key={template.key}
            type="button"
            disabled={create.isPending}
            onClick={() => create.mutate({ templateKey: template.key })}
            className="flex flex-col items-start gap-1 rounded-lg border p-3 text-left hover:border-primary/60 hover:bg-muted/40 disabled:opacity-60"
          >
            <span className="font-medium">{template.name}</span>
            <span className="text-sm text-muted-foreground">{template.summary}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

function PaperFormPanel({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const options = trpc.forms.paperForms.useQuery();
  const [formId, setFormId] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const chosenForm = formId || options.data?.forms[0]?.id || "";

  async function start(event: React.FormEvent) {
    event.preventDefault();
    if (!file || !chosenForm) return;
    setSending(true);
    setProblem(null);
    try {
      const body = new FormData();
      body.append("formId", chosenForm);
      body.append("file", file);
      const response = await fetch("/api/forms/paper", { method: "POST", body });
      const result = (await response.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!response.ok || !result.id) throw new Error(result.error ?? "The scan didn't upload. Try again.");
      router.push(`/forms/paper/${result.id}`);
    } catch (error) {
      setProblem((error as Error).message);
      setSending(false);
    }
  }

  return (
    <form onSubmit={start} aria-labelledby="paper-form-heading" className="space-y-4 rounded-xl border bg-card p-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 id="paper-form-heading" className="font-semibold">
            Add a paper form
          </h2>
          <p className="text-sm text-muted-foreground">
            {options.data?.canRead === false
              ? "Take a photo of a filled-in copy, then type its answers in beside it."
              : "Take a photo of a filled-in copy. AI reads it into the form, and you check every answer before it's saved."}
          </p>
        </div>
        <Button type="button" size="icon" variant="ghost" aria-label="Close" onClick={onClose}>
          <X className="h-4 w-4" />
        </Button>
      </div>
      {options.data && !options.data.forms.length ? (
        <p className="text-sm text-muted-foreground">Create a form first. Its printed copy is what owners fill in.</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor="paper-form" className="text-xs font-medium text-muted-foreground">
              Which form is it?
            </label>
            <select
              id="paper-form"
              value={chosenForm}
              onChange={(event) => setFormId(event.target.value)}
              className="block w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            >
              {options.data?.forms.map((form) => (
                <option key={form.id} value={form.id}>
                  {form.name}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <span className="text-xs font-medium text-muted-foreground">Photo or scan</span>
            <label className="flex cursor-pointer items-center gap-2 rounded-md border border-dashed border-input px-3 py-2 text-sm hover:border-primary">
              <Camera className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">{file ? file.name : "Take a photo or choose a file"}</span>
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                capture="environment"
                className="sr-only"
                aria-label="Photo or scan of the paper form"
                onChange={(event) => setFile(event.target.files?.[0] ?? null)}
              />
            </label>
          </div>
        </div>
      )}
      {problem ? (
        <p className="text-sm text-destructive" role="alert">
          {problem}
        </p>
      ) : null}
      <Button type="submit" disabled={!file || !chosenForm || sending}>
        {sending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : null}
        {options.data?.canRead === false ? "Continue" : "Read the page"}
      </Button>
    </form>
  );
}

function FormsView() {
  const params = useSearchParams();
  const router = useRouter();
  const { data: session } = useSession();
  const isAdmin = session?.user?.role === "admin";
  const tab = params.get("tab") === "forms" && isAdmin ? "forms" : "inbox";
  const status = (STATUS_FILTERS.find((item) => item.value === params.get("status"))?.value ?? "new") as Status;
  const [panel, setPanel] = useState<"new" | "paper" | null>(null);
  const newCount = trpc.forms.newCount.useQuery();
  const go = (next: { tab?: string; status?: string }) => {
    const query = new URLSearchParams();
    if (next.tab && next.tab !== "inbox") query.set("tab", next.tab);
    if (next.status && next.status !== "new") query.set("status", next.status);
    router.replace(query.size ? `/forms?${query}` : "/forms");
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="font-heading text-2xl font-semibold">Forms</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Questions owners answer before a visit, online or on paper.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => setPanel(panel === "paper" ? null : "paper")}>
            <ScanLine className="mr-2 h-4 w-4" aria-hidden="true" />
            Add a paper form
          </Button>
          {isAdmin ? (
            <Button type="button" onClick={() => setPanel(panel === "new" ? null : "new")}>
              <FilePlus2 className="mr-2 h-4 w-4" aria-hidden="true" />
              New form
            </Button>
          ) : null}
        </div>
      </div>

      {panel === "new" ? <NewFormPanel onClose={() => setPanel(null)} /> : null}
      {panel === "paper" ? <PaperFormPanel onClose={() => setPanel(null)} /> : null}

      {isAdmin ? (
        <div className="flex gap-6 border-b" role="tablist" aria-label="Forms">
          {(
            [
              ["inbox", "Inbox"],
              ["forms", "Your forms"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              onClick={() => go({ tab: value })}
              className={cn(
                "-mb-px flex items-center gap-2 border-b-2 pb-2 text-sm font-medium",
                tab === value
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
              {value === "inbox" && newCount.data ? (
                <span className="rounded-full bg-primary px-1.5 text-xs font-semibold text-primary-foreground">
                  {newCount.data}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}

      {tab === "forms" ? (
        <div className="space-y-4">
          <FormsList />
          <FormAlertsSetting />
        </div>
      ) : (
        <SubmissionsInbox status={status} onStatus={(next) => go({ tab: "inbox", status: next })} />
      )}
    </div>
  );
}

export default function FormsPage() {
  return (
    <Suspense fallback={null}>
      <FormsView />
    </Suspense>
  );
}
