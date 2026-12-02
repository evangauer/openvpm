"use client";

import { Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import { ClipboardCheck, FilePlus2, Inbox } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/common/empty-state";

const STATUS_FILTERS = [
  { value: "new", label: "New" },
  { value: "filed", label: "Filed" },
  { value: "dismissed", label: "Dismissed" },
] as const;

const FORM_STATUS_LABEL = { draft: "Draft", published: "Live", paused: "Paused" } as const;

function formatWhen(value: Date | string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function SubmissionsInbox() {
  const params = useSearchParams();
  const router = useRouter();
  const status = (STATUS_FILTERS.find((item) => item.value === params.get("status"))?.value ?? "new") as
    | "new"
    | "filed"
    | "dismissed";
  const submissions = trpc.forms.submissions.useQuery({ status });
  const rows = submissions.data ?? [];

  return (
    <section aria-labelledby="forms-inbox-heading" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="forms-inbox-heading" className="text-lg font-semibold">
          Submissions
        </h2>
        <div className="flex gap-2" role="group" aria-label="Filter submissions">
          {STATUS_FILTERS.map((item) => (
            <Button
              key={item.value}
              size="sm"
              variant={status === item.value ? "default" : "outline"}
              onClick={() => router.replace(item.value === "new" ? "/forms" : `/forms?status=${item.value}`)}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </div>
      {submissions.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Inbox}
          title={status === "new" ? "Nothing to review" : `No ${status} submissions`}
          description={
            status === "new"
              ? "When an owner sends one of your forms, it waits here until someone files it to a client."
              : undefined
          }
        />
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {rows.map((row) => (
            <li key={row.id}>
              <Link
                href={`/forms/submissions/${row.id}`}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-muted/50"
              >
                <div className="min-w-0">
                  <p className="font-medium">
                    {row.contact ? `${row.contact.firstName} ${row.contact.lastName}` : "Owner"}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {row.formName}
                    {row.source === "booking" ? " · with an appointment request" : ""}
                  </p>
                </div>
                <span className="text-sm text-muted-foreground">{formatWhen(row.submittedAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function FormsList() {
  const router = useRouter();
  const forms = trpc.forms.list.useQuery();
  const templates = trpc.forms.templates.useQuery();
  const create = trpc.forms.create.useMutation({
    onSuccess: ({ id }) => router.push(`/forms/${id}`),
    onError: (error) => toast.error(error.message),
  });

  return (
    <section aria-labelledby="forms-list-heading" className="space-y-4">
      <h2 id="forms-list-heading" className="text-lg font-semibold">
        Your forms
      </h2>
      {forms.data?.length ? (
        <ul className="divide-y rounded-xl border bg-card">
          {forms.data.map((form) => (
            <li key={form.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <Link href={`/forms/${form.id}`} className="font-medium hover:underline">
                  {form.name}
                </Link>
                <p className="text-sm text-muted-foreground">
                  {form.use === "booking" ? "Booking page intake" : "Shared by link"}
                  {form.newSubmissions ? ` · ${form.newSubmissions} new` : ""}
                </p>
              </div>
              <Badge variant={form.status === "published" ? "default" : "secondary"}>
                {FORM_STATUS_LABEL[form.status]}
              </Badge>
            </li>
          ))}
        </ul>
      ) : forms.isLoading ? null : (
        <p className="text-sm text-muted-foreground">No forms yet. Start from one below.</p>
      )}

      <div className="space-y-3">
        <h3 className="text-sm font-semibold">Start a new form</h3>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {(templates.data ?? []).map((template) => (
            <button
              key={template.key}
              type="button"
              disabled={create.isPending}
              onClick={() => create.mutate({ templateKey: template.key })}
              className="flex flex-col items-start gap-1 rounded-xl border bg-card p-4 text-left hover:border-primary/60 hover:bg-muted/40 disabled:opacity-60"
            >
              <span className="flex items-center gap-2 font-medium">
                <FilePlus2 className="h-4 w-4 text-primary" aria-hidden="true" />
                {template.name}
              </span>
              <span className="text-sm text-muted-foreground">{template.summary}</span>
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

export default function FormsPage() {
  const { data: session } = useSession();
  const isAdmin = session?.user?.role === "admin";

  return (
    <div className="space-y-8">
      <div>
        <h1 className="flex items-center gap-2 font-heading text-2xl font-semibold">
          <ClipboardCheck className="h-6 w-6 text-primary" aria-hidden="true" />
          Forms
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Questions owners answer online before a visit. Share a form by link or QR code, embed it on your website,
          or ask it on your booking page.
        </p>
      </div>
      <Suspense fallback={null}>
        <SubmissionsInbox />
      </Suspense>
      {isAdmin ? <FormsList /> : null}
    </div>
  );
}
