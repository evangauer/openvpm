"use client";

import { Suspense } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { AlertCircle } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { EmptyState } from "@/components/common/empty-state";
import { FormRunner, type FormRunnerResult } from "@/components/forms/form-runner";

export default function PublicFormPage() {
  return (
    <Suspense fallback={null}>
      <PublicFormView />
    </Suspense>
  );
}

function PublicFormView() {
  const params = useParams();
  const linkId = (params.link as string) ?? "";
  const embedded = useSearchParams().get("embed") === "1";
  const form = trpc.forms.publicForm.useQuery({ linkId }, { enabled: Boolean(linkId), retry: false });
  const submit = trpc.forms.submit.useMutation();

  let body: React.ReactNode;
  if (form.isLoading)
    body = (
      <div className="flex items-center justify-center py-24">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-teal-600 border-t-transparent" />
      </div>
    );
  else if (form.error || !form.data)
    body = (
      <EmptyState
        className="py-16"
        icon={AlertCircle}
        title="This form isn't available"
        description="The link may be incorrect, or the clinic may have taken this form down. Please contact the clinic directly."
      />
    );
  else {
    const data = form.data;
    body = (
      <FormRunner
        form={data}
        clinic={data.clinic}
        open={data.open}
        embedded={embedded}
        upload={async (file) => {
          const body = new FormData();
          body.append("file", file);
          const response = await fetch(`/api/forms/${linkId}/files`, { method: "POST", body });
          const result = (await response.json().catch(() => ({}))) as {
            error?: string;
            id?: string;
            name?: string;
            bytes?: number;
            mimeType?: string;
          };
          if (!response.ok || !result.id)
            throw new Error(result.error ?? "That file didn't upload. Try again.");
          return { id: result.id, name: result.name ?? file.name, bytes: result.bytes ?? file.size, mimeType: result.mimeType ?? file.type };
        }}
        onSubmit={async (input): Promise<FormRunnerResult> => {
          try {
            await submit.mutateAsync({ linkId, revision: data.revision, ...input });
            return { ok: true };
          } catch (error) {
            const code = (error as { data?: { code?: string } }).data?.code;
            if (code === "CONFLICT" && /updated this form/.test((error as Error).message)) void form.refetch();
            return {
              ok: false,
              message:
                (error as Error).message ||
                "We couldn't send your answers. Check your connection and try again.",
            };
          }
        }}
      />
    );
  }

  if (embedded) return <main className="bg-transparent p-1">{body}</main>;
  return (
    <div className="min-h-screen bg-gray-50">
      <main className="mx-auto max-w-2xl px-4 py-8">{body}</main>
      <footer className="mt-12 border-t border-gray-100 bg-white">
        <div className="mx-auto max-w-2xl px-4 py-6 text-center text-sm text-gray-400">
          Powered by{" "}
          <a href="https://openvpm.com" className="underline-offset-2 hover:text-gray-600 hover:underline">
            OpenVPM
          </a>
          <span className="mx-2" aria-hidden="true">
            ·
          </span>
          <a href="/legal/privacy" className="underline-offset-2 hover:text-gray-600 hover:underline">
            Privacy
          </a>
        </div>
      </footer>
    </div>
  );
}
