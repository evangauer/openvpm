"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ArrowLeft, FileText, ScanLine } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { FORM_SPECIES_CHOICES, formValueText } from "@/lib/forms";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

type ClientChoice = { kind: "new" } | { kind: "existing"; id: string; name: string };

function speciesLabel(value: string) {
  return FORM_SPECIES_CHOICES.find((choice) => choice.value === value)?.label ?? value;
}

export default function SubmissionPage() {
  const params = useParams();
  const id = params.id as string;
  const router = useRouter();
  const utils = trpc.useUtils();
  const submission = trpc.forms.submission.useQuery({ id });
  const data = submission.data;

  const [client, setClient] = useState<ClientChoice | null>(null);
  const [search, setSearch] = useState("");
  const [petChoices, setPetChoices] = useState<Record<string, string>>({});
  const [dismissReason, setDismissReason] = useState("");
  const [dismissing, setDismissing] = useState(false);

  // Suggest the one client this owner already is, if there is exactly one.
  useEffect(() => {
    if (!data || client) return;
    const [only, ...others] = data.matches;
    setClient(only && !others.length ? { kind: "existing", id: only.id, name: only.name } : { kind: "new" });
  }, [data, client]);

  const searchResults = trpc.clients.search.useQuery(
    { query: search.trim() },
    { enabled: search.trim().length >= 2 },
  );
  const existingPatients = trpc.forms.clientPatients.useQuery(
    { clientId: client?.kind === "existing" ? client.id : "" },
    { enabled: client?.kind === "existing" },
  );

  // For an existing client, a pet with the same name is probably that patient.
  useEffect(() => {
    if (!data) return;
    const next: Record<string, string> = {};
    for (const pet of data.pets) {
      const key = `${pet.section}.${pet.item}`;
      const same = existingPatients.data?.find((patient) => patient.name.toLowerCase() === pet.name.toLowerCase());
      next[key] = client?.kind === "existing" && same ? same.id : "new";
    }
    setPetChoices(next);
  }, [data, client, existingPatients.data]);

  const onError = (error: { message: string }) => toast.error(error.message);
  // Filing, dismissing or reopening changes the sidebar's count of
  // submissions to review, so it updates straight away.
  const done = async () => {
    await Promise.all([
      utils.forms.submissions.invalidate(),
      utils.forms.list.invalidate(),
      utils.forms.newCount.invalidate(),
      utils.forms.clientSubmissions.invalidate(),
    ]);
  };
  const file = trpc.forms.file.useMutation({
    onError,
    onSuccess: async ({ clientId }) => {
      toast.success("Filed to the client");
      await done();
      router.push(`/clients/${clientId}`);
    },
  });
  const dismiss = trpc.forms.dismiss.useMutation({
    onError,
    onSuccess: async () => {
      toast.success("Dismissed");
      await done();
      router.push("/forms");
    },
  });
  const reopen = trpc.forms.reopen.useMutation({
    onError,
    onSuccess: async () => {
      await done();
      await submission.refetch();
    },
  });

  const contactName = useMemo(
    () => (data?.contact ? `${data.contact.firstName} ${data.contact.lastName}`.trim() : "Owner"),
    [data],
  );

  if (submission.isLoading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (!data) return <p className="text-sm text-destructive">This submission couldn&apos;t be opened.</p>;

  const reviewing = data.status === "new";

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="space-y-6">
        <div className="space-y-1">
          <Link href="/forms" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeft className="h-4 w-4" /> Forms
          </Link>
          <h1 className="flex flex-wrap items-center gap-2 font-heading text-2xl font-semibold">
            {contactName}
            <Badge variant={reviewing ? "default" : "secondary"}>
              {data.status === "new" ? "New" : data.status === "filed" ? "Filed" : "Dismissed"}
            </Badge>
          </h1>
          <p className="text-sm text-muted-foreground">
            {data.formName} ·{" "}
            {data.source === "paper" ? "paper copy added" : data.source === "booking" ? "sent with a booking request" : "sent"}{" "}
            {new Date(data.submittedAt).toLocaleString()}
          </p>
          <p className="text-sm text-muted-foreground">
            Owner-reported answers. Check anything clinical before relying on it.
          </p>
        </div>

        {data.sections.map((section) => (
          <section key={section.id} className="rounded-xl border bg-card p-4" aria-labelledby={`answers-${section.id}`}>
            <h2 id={`answers-${section.id}`} className="font-semibold">
              {section.title}
            </h2>
            {section.items.map((item, index) => (
              <div key={index} className={section.items.length > 1 ? "mt-3 border-t pt-3" : "mt-3"}>
                {section.noun ? (
                  <p className="mb-2 text-sm font-medium">{item.title || `${section.noun} ${index + 1}`}</p>
                ) : null}
                <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
                  {item.answers.map((answer) => (
                    <div key={answer.id} className="contents">
                      <dt className="text-muted-foreground">{answer.label}</dt>
                      <dd className="whitespace-pre-line">{formValueText(answer.value, answer.type, answer.unit, answer.files)}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </section>
        ))}
      </div>

      <aside className="space-y-4">
        {data.attachments.length ? (
          <section aria-labelledby="attachments-heading" className="space-y-2 rounded-xl border bg-card p-4">
            <h2 id="attachments-heading" className="font-semibold">
              Attachments
            </h2>
            <ul className="space-y-1">
              {data.attachments.map((file) => {
                const Icon = file.source === "paper" ? ScanLine : FileText;
                return (
                  <li key={file.id}>
                    <a
                      href={`/api/forms/uploads/${file.id}`}
                      target="_blank"
                      rel="noreferrer"
                      className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted"
                    >
                      <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">
                        {file.source === "paper" ? "Paper copy" : file.name}
                      </span>
                      {file.fileId ? <span className="shrink-0 text-xs text-muted-foreground">On the chart</span> : null}
                    </a>
                  </li>
                );
              })}
            </ul>
            {data.status === "new" ? (
              <p className="text-xs text-muted-foreground">
                Filing adds these to the pet&apos;s documents.
              </p>
            ) : null}
          </section>
        ) : null}
        {data.status === "filed" ? (
          <div className="space-y-2 rounded-xl border bg-card p-4 text-sm">
            <p className="font-semibold">Filed</p>
            {data.filedClient ? (
              <p>
                To{" "}
                <Link href={`/clients/${data.filedClient.id}`} className="font-medium text-primary hover:underline">
                  {data.filedClient.name}
                </Link>
                {data.source === "booking" ? " with their appointment request" : ""}.
              </p>
            ) : null}
          </div>
        ) : null}

        {data.status === "dismissed" ? (
          <div className="space-y-3 rounded-xl border bg-card p-4 text-sm">
            <p className="font-semibold">Dismissed</p>
            {data.dismissReason ? <p className="text-muted-foreground">{data.dismissReason}</p> : null}
            <Button type="button" variant="outline" size="sm" disabled={reopen.isPending} onClick={() => reopen.mutate({ id })}>
              Reopen
            </Button>
          </div>
        ) : null}

        {reviewing ? (
          <form
            className="space-y-4 rounded-xl border bg-card p-4"
            aria-labelledby="file-heading"
            onSubmit={(event) => {
              event.preventDefault();
              if (!client) return;
              file.mutate({
                id,
                clientId: client.kind === "existing" ? client.id : null,
                pets: data.pets.map((pet) => ({
                  section: pet.section,
                  item: pet.item,
                  patient: petChoices[`${pet.section}.${pet.item}`] ?? "new",
                })),
              });
            }}
          >
            <h2 id="file-heading" className="font-semibold">
              File to a client
            </h2>
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">Client</legend>
              {data.matches.length ? (
                <p className="text-xs text-muted-foreground">Already a client? These match the email or phone.</p>
              ) : null}
              {data.matches.map((match) => (
                <label key={match.id} className="flex items-start gap-2 text-sm">
                  <input
                    type="radio"
                    name="client"
                    className="mt-1 accent-primary"
                    checked={client?.kind === "existing" && client.id === match.id}
                    onChange={() => setClient({ kind: "existing", id: match.id, name: match.name })}
                  />
                  <span>
                    {match.name}
                    <span className="block text-xs text-muted-foreground">
                      {[match.email, match.phone].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                </label>
              ))}
              {client?.kind === "existing" && !data.matches.some((match) => match.id === client.id) ? (
                <label className="flex items-center gap-2 text-sm">
                  <input type="radio" name="client" className="accent-primary" checked readOnly />
                  {client.name}
                </label>
              ) : null}
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="client"
                  className="accent-primary"
                  checked={client?.kind === "new"}
                  onChange={() => setClient({ kind: "new" })}
                />
                New client: {contactName}
              </label>
              <div className="space-y-1 pt-1">
                <label htmlFor="client-search" className="text-xs text-muted-foreground">
                  Or find another client
                </label>
                <input
                  id="client-search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Name, email or phone"
                  className="block w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                />
                {searchResults.data?.length ? (
                  <ul className="divide-y rounded-md border text-sm">
                    {searchResults.data.map((result) => (
                      <li key={result.id}>
                        <button
                          type="button"
                          className="w-full px-3 py-2 text-left hover:bg-muted"
                          onClick={() => {
                            setClient({ kind: "existing", id: result.id, name: `${result.firstName} ${result.lastName}` });
                            setSearch("");
                          }}
                        >
                          {result.firstName} {result.lastName}
                          <span className="block text-xs text-muted-foreground">
                            {[result.email, result.phone].filter(Boolean).join(" · ")}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </fieldset>

            {data.pets.length ? (
              <fieldset className="space-y-3">
                <legend className="text-sm font-medium">Pets</legend>
                {data.pets.map((pet) => {
                  const key = `${pet.section}.${pet.item}`;
                  return (
                    <div key={key} className="space-y-1">
                      <label htmlFor={`pet-${key}`} className="text-sm">
                        {pet.name} <span className="text-muted-foreground">({speciesLabel(pet.species)})</span>
                      </label>
                      <select
                        id={`pet-${key}`}
                        value={petChoices[key] ?? "new"}
                        onChange={(event) => setPetChoices((current) => ({ ...current, [key]: event.target.value }))}
                        className="block w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      >
                        <option value="new">Add as a new patient</option>
                        {client?.kind === "existing"
                          ? existingPatients.data?.map((patient) => (
                              <option key={patient.id} value={patient.id}>
                                Same as {patient.name}
                              </option>
                            ))
                          : null}
                        <option value="skip">Don&apos;t add</option>
                      </select>
                    </div>
                  );
                })}
              </fieldset>
            ) : null}

            <Button type="submit" className="w-full" disabled={!client || file.isPending}>
              {file.isPending ? "Filing…" : "File"}
            </Button>
          </form>
        ) : null}

        {reviewing ? (
          <div className="space-y-2 rounded-xl border bg-card p-4">
            {dismissing ? (
              <>
                <label htmlFor="dismiss-reason" className="text-sm font-medium">
                  Why dismiss it? (optional)
                </label>
                <input
                  id="dismiss-reason"
                  value={dismissReason}
                  onChange={(event) => setDismissReason(event.target.value)}
                  placeholder="Duplicate, spam, test…"
                  className="block w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                />
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={dismiss.isPending}
                    onClick={() => dismiss.mutate({ id, reason: dismissReason })}
                  >
                    Dismiss
                  </Button>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setDismissing(false)}>
                    Cancel
                  </Button>
                </div>
              </>
            ) : (
              <Button type="button" variant="ghost" size="sm" onClick={() => setDismissing(true)}>
                Dismiss without filing
              </Button>
            )}
          </div>
        ) : null}
      </aside>
    </div>
  );
}
