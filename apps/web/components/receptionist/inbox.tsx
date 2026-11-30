"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowLeft, Check, MessageSquare, Phone, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/common/empty-state";
import { ReceptionistError, ReceptionistLoading } from "./feedback";
import { callDateLabel, callStatusLabel, currentTranscript, durationLabel } from "./presentation";

const PAGE_SIZE = 20;

export function ReceptionistInbox() {
  const [filter, setFilter] = useState<"open" | "handled">("open");
  const [offset, setOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const calls = trpc.receptionist.listCalls.useQuery({ status: filter, limit: PAGE_SIZE, offset }, { retry: false, refetchInterval: 15000 });
  if (selectedId) return <CallDetail id={selectedId} onBack={() => setSelectedId(null)} />;
  return (
    <div className="flex flex-col gap-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <label htmlFor="receptionist-call-filter" className="text-sm font-medium">Show</label>
          <select id="receptionist-call-filter" className="h-10 rounded-md border border-input bg-background px-3 text-sm" value={filter} onChange={(event) => { setFilter(event.target.value as "open" | "handled"); setOffset(0); }}>
            <option value="open">Needs review</option>
            <option value="handled">Handled</option>
          </select>
        </div>
        <Button variant="outline" size="sm" onClick={() => void calls.refetch()} disabled={calls.isFetching}><RefreshCw className="mr-2 size-4" aria-hidden="true" />Refresh</Button>
      </div>
      {calls.isLoading ? <ReceptionistLoading>Loading calls…</ReceptionistLoading> : calls.error || !calls.data ? <ReceptionistError onRetry={() => void calls.refetch()} /> : calls.data.items.length === 0 ? (
        <EmptyState icon={Phone} title={filter === "open" ? "No calls waiting for review" : "No handled calls"} description={filter === "open" ? "Calls and messages will appear here after a connected receptionist answers. A practice administrator can configure the connection in Receptionist settings." : "Calls marked as handled will appear here."} />
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <ul className="divide-y divide-border" aria-label="Receptionist calls">
            {calls.data.items.map((call) => (
              <li key={call.id}>
                <button type="button" onClick={() => setSelectedId(call.id)} className="flex w-full flex-wrap items-center justify-between gap-3 px-5 py-4 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                  <span className="flex min-w-0 flex-col gap-1">
                    <span className="font-medium">{call.callerNumber || "Unknown caller"}</span>
                    <span className="text-sm text-muted-foreground">{call.locationName} · {callDateLabel(call.startedAt)}</span>
                  </span>
                  <span className="flex flex-wrap items-center gap-2">
                    {call.messageCount > 0 ? <Badge variant="secondary">{call.messageCount} {call.messageCount === 1 ? "message / request" : "messages / requests"}</Badge> : null}
                    <Badge variant="outline">{callStatusLabel(call.terminalReason || call.status)}</Badge>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {calls.data && calls.data.total > PAGE_SIZE ? (
        <div className="flex items-center justify-between gap-3">
          <Button variant="outline" size="sm" disabled={offset === 0 || calls.isFetching} onClick={() => setOffset((current) => Math.max(0, current - PAGE_SIZE))}>Previous</Button>
          <p className="text-sm text-muted-foreground">{offset + 1}–{Math.min(offset + PAGE_SIZE, calls.data.total)} of {calls.data.total}</p>
          <Button variant="outline" size="sm" disabled={offset + PAGE_SIZE >= calls.data.total || calls.isFetching} onClick={() => setOffset((current) => current + PAGE_SIZE)}>Next</Button>
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">Times are shown in your browser&apos;s timezone. Appointment requests need staff confirmation.</p>
    </div>
  );
}

function CallDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const utils = trpc.useUtils();
  const detail = trpc.receptionist.getCall.useQuery({ id }, { retry: false, refetchInterval: 15000 });
  const handled = trpc.receptionist.markHandled.useMutation({
    onSuccess: async () => {
      await Promise.all([utils.receptionist.getCall.invalidate({ id }), utils.receptionist.listCalls.invalidate()]);
      toast.success("Call review updated");
    },
    onError: (error) => toast.error(error.message),
  });
  const back = <Button variant="ghost" onClick={onBack}><ArrowLeft className="mr-2 size-4" aria-hidden="true" />Back to calls</Button>;
  if (detail.isLoading) return <div>{back}<ReceptionistLoading>Loading call…</ReceptionistLoading></div>;
  if (detail.error || !detail.data) return <div className="flex flex-col gap-3">{back}<ReceptionistError onRetry={() => void detail.refetch()} /></div>;
  const { call, events } = detail.data;
  const messages = events.filter((row) => row.event.type === "message" || row.event.type === "appointment_request");
  const transcript = currentTranscript(events);
  const transfers = events.filter((row) => row.event.type === "transfer");
  return (
    <div className="flex flex-col gap-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {back}
        <Button variant={call.handledAt ? "outline" : "default"} disabled={handled.isPending || call.status !== "ended"} onClick={() => handled.mutate({ id, handled: !call.handledAt })}>
          <Check className="mr-2 size-4" aria-hidden="true" />{handled.isPending ? "Saving…" : call.handledAt ? "Return to needs review" : "Mark handled"}
        </Button>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>{call.callerNumber || "Unknown caller"}</CardTitle>
          <CardDescription>{call.locationName} · {callDateLabel(call.startedAt)} · {call.calledNumber}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-3">
          <Badge variant="outline">{callStatusLabel(call.terminalReason || call.status)}</Badge>
          <p className="text-sm text-muted-foreground">{durationLabel(call.durationSeconds)}{call.durationSeconds != null ? (call.usageVerified ? " observed call duration" : " estimated call duration") : ""}</p>
          {call.status !== "ended" ? <p className="text-sm text-muted-foreground">This call is still active or being recovered. Review it when it has ended.</p> : null}
        </CardContent>
      </Card>
      <section className="flex flex-col gap-3" aria-label="Messages and appointment requests">
        <h2 className="font-heading text-lg font-semibold">Messages &amp; requests</h2>
        {messages.length ? messages.map(({ id: eventId, event }) => {
          if (event.type !== "message" && event.type !== "appointment_request") return null;
          return (
            <Card key={eventId}>
              <CardHeader>
                <CardTitle>{event.type === "appointment_request" ? "Appointment requested" : "Message for the team"}</CardTitle>
                <CardDescription>{event.callerName}{event.petName ? ` · ${event.petName}` : ""}{event.callbackNumber ? ` · ${event.callbackNumber}` : " · No callback number provided"}</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                <p className="whitespace-pre-wrap break-words text-sm">{event.body}</p>
                {event.type === "appointment_request" ? <div className="flex flex-wrap items-center gap-3"><p className="text-sm text-muted-foreground">No appointment has been booked. Contact the caller to confirm availability.</p><Button asChild variant="outline" size="sm"><Link href="/schedule">Open schedule</Link></Button></div> : null}
              </CardContent>
            </Card>
          );
        }) : <EmptyState icon={MessageSquare} title="No saved message" description="The transcript may contain information to follow up on. An interrupted call can end before a message is saved." />}
      </section>
      {transfers.length ? (
        <section className="flex flex-col gap-2" aria-label="Staff transfer history">
          <h2 className="font-heading text-lg font-semibold">Staff transfer</h2>
          {transfers.map(({ id: eventId, event }) => event.type === "transfer" ? <p key={eventId} className="text-sm">{event.state === "connected" ? "Staff answered the transfer." : event.state === "failed" ? "Transfer was unsuccessful. The receptionist could continue taking a message." : event.state === "unknown" ? "The transfer result could not be confirmed. Check with the caller or staff." : "Staff transfer requested."}</p> : null)}
        </section>
      ) : null}
      <section className="flex flex-col gap-3" aria-label="Call transcript">
        <h2 className="font-heading text-lg font-semibold">Transcript</h2>
        <p className="text-sm text-muted-foreground">Automatically transcribed; names and details may be inaccurate. Confirm important information with the caller.</p>
        {transcript.length ? <ol className="flex flex-col gap-3">{transcript.map(({ id: eventId, event }) => event.type === "transcript" && event.text ? (
          <li key={eventId} className={cn("rounded-lg border border-border p-4", event.role === "assistant" ? "bg-muted" : "bg-card")}>
            <p className="mb-1 text-xs font-semibold text-muted-foreground">{event.role === "caller" ? "Caller" : "AI receptionist"}</p>
            <p className="whitespace-pre-wrap break-words text-sm">{event.text}</p>
          </li>
        ) : null)}</ol> : <p className="text-sm text-muted-foreground">No transcript has been received for this call.</p>}
      </section>
    </div>
  );
}
