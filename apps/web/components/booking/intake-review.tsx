"use client";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

export function IntakeReview({ appointmentId, patientId, canReview }: { appointmentId: string; patientId: string; canReview: boolean }) {
  const query = trpc.appointments.getIntake.useQuery({ appointmentId, patientId });
  const review = trpc.appointments.reviewIntake.useMutation({ onSuccess: () => { void query.refetch(); }, onError: (error) => toast.error(error.message) });
  if (query.isLoading) return <p className="text-sm text-muted-foreground">Loading previsit intake…</p>;
  if (query.error) return <p role="alert">Could not load intake. <button onClick={() => void query.refetch()}>Retry</button></p>;
  const row = query.data;
  return <section className="space-y-3 rounded-lg border border-border p-4" aria-label="Previsit intake">
    <h2 className="font-semibold">Previsit intake</h2>
    {!row ? <p className="text-sm text-muted-foreground">No structured submission for this visit. Older owner statements may be in the appointment notes or Inbox.</p> : <>
      <p className="text-sm text-muted-foreground">Owner-reported via {row.submission.channel === "portal" ? "authenticated portal" : "public booking form"} · {new Date(row.submission.submittedAt).toLocaleString()}</p>
      <p className="text-sm">{row.submission.reviewedAt ? `Reviewed by ${row.reviewerName ?? "clinic staff"} on ${new Date(row.submission.reviewedAt).toLocaleString()}` : "Not yet reviewed by a clinician"}</p>
      <div><h3 className="text-sm font-medium">Owner's visit reason</h3><p className="whitespace-pre-wrap text-sm">{row.reason || "Not recorded"}</p></div>
      <dl className="space-y-2">{row.submission.answers.map((answer) => <div key={answer.key}><dt className="text-sm font-medium">{answer.label}</dt><dd className="whitespace-pre-wrap text-sm">{answer.answer ?? "Not answered"}</dd></div>)}</dl>
      {row.submission.answers.length === 0 ? <p className="text-sm">No intake questions were enabled when this request was submitted.</p> : null}
      {canReview && !row.submission.reviewedAt ? <Button disabled={review.isPending} onClick={() => review.mutate({ appointmentId, patientId, submissionId: row.submission.id })}>Mark intake reviewed</Button> : null}
      {canReview && row.submission.reviewedAt ? <Button variant="outline" onClick={async () => {
        const summary = [`Owner-reported previsit history for ${row.patientName}, visit ${new Date(row.startTime).toISOString()}.`, `Source: ${row.submission.channel === "portal" ? "authenticated household portal" : "public booking form; submitter not authenticated"}. Submitted ${new Date(row.submission.submittedAt).toISOString()}.`, `Reviewed by ${row.reviewerName ?? "clinic staff"} on ${new Date(row.submission.reviewedAt!).toISOString()}; owner statements remain unverified.`, `Visit details: ${row.reason ?? "Not recorded"}`, ...row.submission.answers.map((answer) => `${answer.label}: ${answer.answer ?? "Not answered"}`)].join("\n");
        try { await navigator.clipboard.writeText(summary); toast.success("Copied. Review and paste into Subjective for this patient and visit."); } catch { toast.error("Could not copy. Select the answers and copy manually."); }
      }}>Copy intake summary for Subjective</Button> : null}
      <p className="text-xs text-muted-foreground">Review does not verify the owner's statements or finalize a clinical note. Original answers remain here.</p>
    </>}
  </section>;
}
