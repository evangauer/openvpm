"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ArrowLeft, Check, Copy, ExternalLink, Printer } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { FormSchema, type Form } from "@/lib/forms";
import { formEmbedSnippet, formUrl } from "@/lib/forms/embed";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ActionConfirmationDialog } from "@/components/common/action-confirmation-dialog";
import { FormBuilder } from "@/components/forms/form-builder";

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {
          toast.error("Copy didn't work. Select the text and copy it instead.");
        }
      }}
    >
      {copied ? <Check className="mr-1 h-4 w-4" /> : <Copy className="mr-1 h-4 w-4" />}
      {copied ? "Copied" : label}
    </Button>
  );
}

function PreviewSharePanel({ id }: { id: string }) {
  const [email, setEmail] = useState("");
  const [link, setLink] = useState("");
  const request = useRef("");
  const utils = trpc.useUtils();
  const issue = trpc.forms.issuePreviewLink.useMutation({
    onError: error => toast.error(error.message),
    onSuccess: (result, input) => {
      setLink(formUrl(window.location.origin, result.linkId));
      if (input.email) toast.success("Form link emailed");
      request.current = "";
      void utils.subscription.get.invalidate();
    },
  });
  function issueLink(to?: string) {
    request.current ||= crypto.randomUUID();
    issue.mutate({ id, requestId: request.current, email: to });
  }
  return <section className="space-y-3 rounded-xl border bg-card p-4">
    <h2 className="font-semibold">Share with one owner</h2>
    <p className="text-sm">Each link accepts one submission. Email delivery requires a verified registering administrator and a client address on file.</p>
    <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); issueLink(email.trim()); }}>
      <label className="grid gap-1 text-sm">Client email on file
        <input type="email" required value={email} onChange={e => { setEmail(e.target.value); request.current = ""; }} className="rounded-md border px-3 py-2" />
      </label>
      <Button disabled={issue.isPending} type="submit">Email form link</Button>
      <Button disabled={issue.isPending} type="button" variant="outline" onClick={() => issueLink()}>Create link to copy</Button>
    </form>
    {link && <div className="space-y-1"><p className="break-all text-sm">{link}</p><CopyButton text={link} label="Copy owner link" /></div>}
  </section>;
}

function SharePanel({ linkId, title }: { linkId: string; title: string }) {
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  if (!origin) return null;
  const url = formUrl(origin, linkId);
  const snippet = formEmbedSnippet(origin, linkId, title);
  return (
    <section aria-labelledby="share-heading" className="space-y-4 rounded-xl border bg-card p-4">
      <h2 id="share-heading" className="font-semibold">
        Share
      </h2>
      <div className="flex flex-col gap-4 sm:flex-row">
        <div className="rounded-lg border bg-white p-3">
          <QRCodeSVG value={url} size={128} aria-label="QR code for the form" />
        </div>
        <div className="min-w-0 flex-1 space-y-3">
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">Link</p>
            <p className="break-all rounded-md bg-muted px-3 py-2 font-mono text-sm" data-testid="form-link">
              {url}
            </p>
            <div className="flex flex-wrap gap-2">
              <CopyButton text={url} label="Copy link" />
              <Button asChild variant="outline" size="sm">
                <a href={url} target="_blank" rel="noreferrer">
                  <ExternalLink className="mr-1 h-4 w-4" />
                  Open
                </a>
              </Button>
            </div>
          </div>
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">Embed on your website</p>
            <textarea
              readOnly
              rows={4}
              value={snippet}
              aria-label="Embed code"
              className="block w-full rounded-md border bg-muted px-3 py-2 font-mono text-xs"
            />
            <CopyButton text={snippet} label="Copy embed code" />
          </div>
        </div>
      </div>
    </section>
  );
}

export default function FormBuilderPage() {
  const params = useParams();
  const id = params.id as string;
  const router = useRouter();
  const utils = trpc.useUtils();
  const form = trpc.forms.get.useQuery({ id }, { refetchOnWindowFocus: false });
  const branding = trpc.settings.getBranding.useQuery();
  const [draft, setDraft] = useState<Form | null>(null);
  const [revision, setRevision] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (form.data && !draft) {
      setDraft(form.data.definition);
      setRevision(form.data.revision);
    }
  }, [form.data, draft]);

  const onError = (error: { message: string }) => toast.error(error.message);
  const save = trpc.forms.save.useMutation({ onError });
  const publish = trpc.forms.publish.useMutation({ onError });
  const pause = trpc.forms.pause.useMutation({ onError });
  const remove = trpc.forms.remove.useMutation({
    onError,
    onSuccess: () => {
      void utils.forms.list.invalidate();
      router.push("/forms");
    },
  });

  if (form.isLoading || !draft) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (form.error || !form.data) return <p className="text-sm text-destructive">This form couldn&apos;t be opened.</p>;

  const dirty = JSON.stringify(draft) !== JSON.stringify(form.data.definition) || revision !== form.data.revision;
  const valid = FormSchema.safeParse(draft).success;
  const status = form.data.status;
  const busy = save.isPending || publish.isPending || pause.isPending;

  async function saveDraft(): Promise<boolean> {
    if (!dirty) return true;
    try {
      const saved = await save.mutateAsync({ id, revision, definition: draft });
      setRevision(saved.revision);
      await form.refetch();
      return true;
    } catch {
      return false;
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <Link href="/forms" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeft className="h-4 w-4" /> Forms
          </Link>
          <h1 className="flex items-center gap-2 font-heading text-2xl font-semibold">
            {draft.name || "Untitled form"}
            <Badge variant={status === "published" ? "default" : "secondary"}>
              {status === "published" ? "Live" : status === "paused" ? "Paused" : "Draft"}
            </Badge>
          </h1>
        </div>
        <div className="flex flex-wrap gap-2">
          {status !== "published" ? (
            <Button
              type="button"
              variant="outline"
              disabled={!dirty || !valid || busy}
              onClick={() => void saveDraft().then((ok) => ok && toast.success("Saved"))}
            >
              {save.isPending ? "Saving…" : dirty ? "Save" : "Saved"}
            </Button>
          ) : null}
          {status === "published" ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={async () => {
                await pause.mutateAsync({ id }).catch(() => null);
                await form.refetch();
              }}
            >
              Pause
            </Button>
          ) : null}
          {status !== "published" || dirty ? (
            <Button
              type="button"
              disabled={!valid || busy}
              onClick={async () => {
                if (!(await saveDraft())) return;
                try {
                  await publish.mutateAsync({ id });
                  toast.success(status === "published" ? "Changes are live" : "Form published");
                  await form.refetch();
                  void utils.forms.list.invalidate();
                } catch {
                  // onError shows the message.
                }
              }}
            >
              {status === "published" ? "Save and update live form" : status === "paused" ? "Reopen" : "Publish"}
            </Button>
          ) : null}
          {form.data.definition.use === "link" ? (
            <Button asChild variant="outline">
              <Link href={`/print/forms/${id}`} target="_blank">
                <Printer className="mr-1 h-4 w-4" aria-hidden="true" />
                Print
              </Link>
            </Button>
          ) : null}
          <Button type="button" variant="ghost" className="text-destructive" onClick={() => setConfirmDelete(true)}>
            Delete
          </Button>
        </div>
      </div>

      {form.data.linkId && form.data.definition.use === "link" && status === "published" ? (
        form.data.previewRequests ? <PreviewSharePanel id={id} /> : <SharePanel linkId={form.data.linkId} title={form.data.definition.title} />
      ) : null}
      {form.data.definition.use === "booking" && status === "published" ? (
        <p className="rounded-lg border bg-muted/40 p-3 text-sm">
          Published. Choose it as your booking page&apos;s intake in{" "}
          <Link href="/settings?tab=booking" className="font-medium text-primary hover:underline">
            Settings → Booking
          </Link>
          .
        </p>
      ) : null}

      <FormBuilder
        definition={draft}
        onChange={setDraft}
        clinicName={branding.data?.name ?? "Your clinic"}
        clinicLogoUrl={branding.data?.logoUrl ?? null}
      />

      <ActionConfirmationDialog
        open={confirmDelete}
        title="Delete this form?"
        description="Its link stops working. Submissions you already have stay in your inbox."
        confirmLabel="Delete form"
        confirmVariant="destructive"
        isPending={remove.isPending}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => remove.mutate({ id })}
      />
    </div>
  );
}
