"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import {
  AlertTriangle,
  BellRing,
  CheckCircle2,
  Clock3,
  Loader2,
  Mail,
  MessageSquare,
  Plus,
  RotateCcw,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { browserUuid } from "@/lib/browser-uuid";
import {
  ReminderTaskEditor,
  type EditableReminder,
} from "@/components/care-reminders/task-editor";
import { useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/common/empty-state";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

type ReminderStatusFilter = "open" | "completed" | "dismissed" | "snoozed";
type ReminderDueFilter = "all" | "overdue" | "upcoming";
type OutreachChannel = "email" | "sms";
const MAX_DISMISS_SELECTION = 100;

type OutreachTarget = {
  reminderId: string;
  clientName: string;
  clientEmail: string | null;
  clientPhone: string | null;
  clientSmsConsent: boolean;
  patientName: string;
  title: string;
  dueDate: string;
};

function canManage(role?: string | null): boolean {
  return ["admin", "veterinarian", "technician", "front_desk"].includes(
    role ?? "",
  );
}

function displayDate(value: string): string {
  return new Date(`${value}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

export default function CareRemindersPage() {
  const { data: session } = useSession();
  const utils = trpc.useUtils();
  const [status, setStatus] = useState<ReminderStatusFilter>("open");
  const [due, setDue] = useState<ReminderDueFilter>("all");
  const [editor, setEditor] = useState<{
    item: EditableReminder;
    mode: "edit" | "snooze";
  } | null>(null);
  const [previewStale, setPreviewStale] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [patientQuery, setPatientQuery] = useState("");
  const [selectedPatient, setSelectedPatient] = useState<{
    id: string;
    name: string;
    clientName: string;
  } | null>(null);
  const [title, setTitle] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [notes, setNotes] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [showDismiss, setShowDismiss] = useState(false);
  const [dismissalReason, setDismissalReason] = useState("");
  const [outreachTarget, setOutreachTarget] = useState<OutreachTarget | null>(
    null,
  );
  const [outreachChannel, setOutreachChannel] =
    useState<OutreachChannel>("email");
  const outreachRequestId = useRef<string | null>(null);
  const outreachPanel = useRef<HTMLDivElement>(null);
  const query = trpc.careReminders.list.useQuery({ status, due, limit: 1000 });
  const preview = trpc.careReminders.previewOutreach.useQuery(
    {
      reminderId:
        outreachTarget?.reminderId ?? "00000000-0000-0000-0000-000000000000",
      channel: outreachChannel,
    },
    { enabled: Boolean(outreachTarget), staleTime: 0, retry: false },
  );
  const resume = trpc.careReminders.snooze.useMutation({
    onSuccess: async () => {
      await utils.careReminders.list.invalidate();
      toast.success("Reminder resumed");
    },
    onError: (error) => toast.error(error.message),
  });
  const patientSearch = trpc.patients.search.useQuery(
    { query: patientQuery, status: "active" },
    {
      enabled:
        showCreate && !selectedPatient && patientQuery.trim().length >= 2,
    },
  );
  const update = trpc.careReminders.setCompleted.useMutation({
    onSuccess: async (_, variables) => {
      await utils.careReminders.list.invalidate();
      toast.success(
        variables.completed ? "Reminder completed" : "Reminder reopened",
      );
    },
    onError: (error) => toast.error(error.message),
  });
  const dismiss = trpc.careReminders.setDismissed.useMutation({
    onSuccess: async (_, variables) => {
      setSelectedIds(new Set());
      setShowDismiss(false);
      setDismissalReason("");
      await utils.careReminders.list.invalidate();
      toast.success(
        variables.dismissed
          ? `${variables.items.length} invalid reminder${variables.items.length === 1 ? "" : "s"} dismissed`
          : "Reminder restored",
      );
    },
    onError: (error) => toast.error(error.message),
  });
  const sendOutreach = trpc.careReminders.sendOutreach.useMutation({
    onSuccess: (result, variables) => {
      if (!result.success) {
        if (result.outcome === "definite_failure")
          outreachRequestId.current = null;
        setPreviewStale(true);
        toast.error(result.error);
        void utils.communications.listConversations.invalidate();
        return;
      }
      outreachRequestId.current = null;
      setOutreachTarget(null);
      toast.success(
        result.recordedOnly
          ? "Care reminder recorded locally. No email was delivered."
          : `Care reminder accepted for ${variables.channel === "sms" ? "text" : "email"} delivery and recorded in the inbox`,
      );
      utils.communications.listConversations.invalidate();
    },
    onError: (error) => {
      setPreviewStale(true);
      void utils.careReminders.list.invalidate();
      if (
        error.data?.code === "BAD_REQUEST" ||
        error.data?.code === "PRECONDITION_FAILED" ||
        error.data?.code === "NOT_FOUND"
      ) {
        outreachRequestId.current = null;
      }
      toast.error(error.message);
    },
  });
  const manageable = canManage(session?.user?.role);
  const create = trpc.careReminders.create.useMutation({
    onSuccess: async () => {
      setShowCreate(false);
      setPatientQuery("");
      setSelectedPatient(null);
      setTitle("");
      setDueDate("");
      setNotes("");
      setStatus("open");
      setDue("all");
      await utils.careReminders.list.invalidate();
      toast.success("Care reminder added");
    },
    onError: (error) => toast.error(error.message),
  });

  const createDirty =
    showCreate &&
    Boolean(title.trim() || notes.trim() || dueDate || selectedPatient);
  useUnsavedChangesGuard(
    createDirty || create.isPending,
    "Discard the unsaved reminder?",
  );
  function closeCreate() {
    if (
      !create.isPending &&
      (!createDirty || window.confirm("Discard the unsaved reminder?"))
    ) {
      setShowCreate(false);
      setTitle("");
      setNotes("");
      setDueDate("");
      setSelectedPatient(null);
      setPatientQuery("");
    }
  }
  function closeEditor() {
    setEditor(null);
    void query.refetch();
  }
  useEffect(() => {
    setSelectedIds(new Set());
    setShowDismiss(false);
    setDismissalReason("");
  }, [status, due]);
  useEffect(() => {
    if (!outreachTarget) return;
    outreachPanel.current?.scrollIntoView({ block: "start" });
    outreachPanel.current?.focus({ preventScroll: true });
  }, [outreachTarget]);

  if (query.isLoading) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border bg-card p-5 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading care reminders...
      </div>
    );
  }

  if (!query.data) {
    return (
      <EmptyState
        icon={AlertTriangle}
        title="Could not load care reminders"
        description={
          query.error?.message ?? "The reminder queue returned no data."
        }
        action={{ label: "Retry", onClick: () => query.refetch() }}
      />
    );
  }

  const { counts, items, today } = query.data;
  const selectedItems = items.filter((item) => selectedIds.has(item.id));
  const canSendOutreach = Boolean(
    outreachTarget &&
    preview.data?.eligible &&
    !preview.isFetching &&
    !preview.error &&
    !previewStale &&
    !sendOutreach.isPending,
  );
  const outreachSubject = preview.data?.subject ?? "";
  const outreachContent = preview.data?.content ?? "";

  function openOutreach(
    item: (typeof items)[number],
    requestedChannel?: OutreachChannel,
  ) {
    if (sendOutreach.isPending) return;
    setPreviewStale(false);
    const channel: OutreachChannel =
      requestedChannel ??
      (item.clientEmail
        ? "email"
        : item.clientSmsConsent && item.clientPhone
          ? "sms"
          : "email");
    setOutreachTarget({
      reminderId: item.id,
      clientName: item.clientName,
      clientEmail: item.clientEmail,
      clientPhone: item.clientPhone,
      clientSmsConsent: item.clientSmsConsent,
      patientName: item.patientName,
      title: item.title,
      dueDate: item.dueDate,
    });
    setOutreachChannel(channel);
    outreachRequestId.current = null;
  }

  return (
    <div className="space-y-6 [&_button]:min-h-11">
      {query.error ? (
        <p role="alert" className="text-sm text-destructive">
          Could not refresh reminders. Your open form is preserved.{" "}
          <Button variant="outline" onClick={() => void query.refetch()}>
            Retry
          </Button>
        </p>
      ) : null}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="font-heading text-xl font-semibold">Care reminders</h2>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            Internal follow-up work for each patient. This queue never sends an
            email or text automatically; client outreach remains a separate,
            deliberate action with its own consent checks.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" asChild>
            <Link href="/recalls">Vaccination recalls</Link>
          </Button>
          <Button variant="outline" asChild>
            <Link href="/schedule">Appointment reminders</Link>
          </Button>
          {manageable ? (
            <Button
              disabled={Boolean(editor) || create.isPending}
              className="gap-2"
              onClick={() => setShowCreate(true)}
            >
              <Plus className="h-4 w-4" /> Add reminder
            </Button>
          ) : null}
        </div>
      </div>

      {editor ? (
        <ReminderTaskEditor
          key={`${editor.item.id}:${editor.mode}`}
          item={editor.item}
          mode={editor.mode}
          today={today}
          onClose={closeEditor}
        />
      ) : null}

      {showCreate ? (
        <Card>
          <CardHeader className="flex-row items-start justify-between space-y-0">
            <div>
              <CardTitle>Add an internal reminder</CardTitle>
              <p className="mt-1 text-sm text-muted-foreground">
                Choose an active patient. Saving adds clinic work only and does
                not contact the client.
              </p>
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="h-11 w-11 shrink-0"
              aria-label="Close reminder form"
              disabled={create.isPending}
              onClick={closeCreate}
            >
              <X className="h-4 w-4" />
            </Button>
          </CardHeader>
          <CardContent>
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (!selectedPatient || !title.trim() || !dueDate) return;
                create.mutate({
                  patientId: selectedPatient.id,
                  title,
                  dueDate,
                  notes: notes || undefined,
                });
              }}
            >
              <fieldset
                disabled={create.isPending}
                className="grid min-w-0 gap-4 md:grid-cols-2"
              >
                <div className="space-y-2 md:col-span-2">
                  <label
                    className="text-sm font-medium"
                    htmlFor="care-reminder-patient"
                  >
                    Patient
                  </label>
                  {selectedPatient ? (
                    <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
                      <div>
                        <p className="text-sm font-medium">
                          {selectedPatient.name}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {selectedPatient.clientName}
                        </p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          if (
                            (title.trim() || notes.trim()) &&
                            !window.confirm(
                              "Clear this reminder draft and choose a different patient?",
                            )
                          )
                            return;
                          setTitle("");
                          setNotes("");
                          setDueDate("");
                          setSelectedPatient(null);
                          setPatientQuery("");
                        }}
                      >
                        Change
                      </Button>
                    </div>
                  ) : (
                    <>
                      <Input
                        id="care-reminder-patient"
                        value={patientQuery}
                        onChange={(event) =>
                          setPatientQuery(event.target.value)
                        }
                        placeholder="Search active patients or owners"
                        autoComplete="off"
                      />
                      {patientSearch.isFetching ? (
                        <p className="text-xs text-muted-foreground">
                          Searching...
                        </p>
                      ) : null}
                      {patientSearch.data?.length ? (
                        <div className="max-h-44 overflow-y-auto rounded-md border border-border">
                          {patientSearch.data.map((patient) => (
                            <button
                              key={patient.id}
                              type="button"
                              className="block w-full border-b border-border px-3 py-2 text-left last:border-0 hover:bg-accent"
                              onClick={() =>
                                setSelectedPatient({
                                  id: patient.id,
                                  name: patient.name,
                                  clientName:
                                    [
                                      patient.clientFirstName,
                                      patient.clientLastName,
                                    ]
                                      .filter(Boolean)
                                      .join(" ") || "Client",
                                })
                              }
                            >
                              <span className="text-sm font-medium">
                                {patient.name}
                              </span>{" "}
                              <span className="ml-2 text-xs text-muted-foreground">
                                {[
                                  patient.clientFirstName,
                                  patient.clientLastName,
                                ]
                                  .filter(Boolean)
                                  .join(" ")}
                              </span>
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
                <div className="space-y-2">
                  <label
                    className="text-sm font-medium"
                    htmlFor="care-reminder-title"
                  >
                    Reminder
                  </label>
                  <Input
                    id="care-reminder-title"
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    maxLength={255}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <label
                    className="text-sm font-medium"
                    htmlFor="care-reminder-date"
                  >
                    Due date
                  </label>
                  <Input
                    id="care-reminder-date"
                    type="date"
                    value={dueDate}
                    onChange={(event) => setDueDate(event.target.value)}
                    required
                  />
                </div>
                <div className="space-y-2 md:col-span-2">
                  <label
                    className="text-sm font-medium"
                    htmlFor="care-reminder-notes"
                  >
                    Notes (optional)
                  </label>
                  <Textarea
                    id="care-reminder-notes"
                    value={notes}
                    onChange={(event) => setNotes(event.target.value)}
                    maxLength={4000}
                  />
                </div>
                <div className="flex justify-end gap-2 md:col-span-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={create.isPending}
                    onClick={closeCreate}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    disabled={
                      !selectedPatient ||
                      !title.trim() ||
                      !dueDate ||
                      create.isPending
                    }
                  >
                    {create.isPending ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : null}
                    Save reminder
                  </Button>
                </div>
              </fieldset>
            </form>
          </CardContent>
        </Card>
      ) : null}

      {showDismiss && selectedItems.length > 0 ? (
        <Card>
          <CardHeader className="flex-row items-start justify-between space-y-0">
            <div>
              <CardTitle>Dismiss invalid reminders</CardTitle>
              <p className="mt-1 text-sm text-muted-foreground">
                {selectedItems.length} selected. They will leave the active
                queue but remain in an auditable dismissed view.
              </p>
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="h-11 w-11 shrink-0"
              aria-label="Close dismissal form"
              onClick={() => setShowDismiss(false)}
            >
              <X className="h-4 w-4" />
            </Button>
          </CardHeader>
          <CardContent>
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (dismissalReason.trim().length < 3) return;
                dismiss.mutate({
                  dismissed: true,
                  reason: dismissalReason,
                  items: selectedItems.map((item) => ({
                    id: item.id,
                    expectedUpdatedAt: item.updatedAt.toISOString(),
                  })),
                });
              }}
            >
              <label className="block space-y-2 text-sm font-medium">
                Why are these reminders invalid?
                <Textarea
                  value={dismissalReason}
                  onChange={(event) => setDismissalReason(event.target.value)}
                  minLength={3}
                  maxLength={500}
                  required
                  placeholder="For example: duplicate reminders from an import"
                />
              </label>
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setShowDismiss(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="destructive"
                  disabled={
                    dismissalReason.trim().length < 3 || dismiss.isPending
                  }
                >
                  {dismiss.isPending ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <Trash2 className="mr-2 h-4 w-4" />
                  )}
                  Dismiss {selectedItems.length}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      ) : null}

      {outreachTarget ? (
        <Card ref={outreachPanel} tabIndex={-1} aria-label="Reminder outreach">
          <CardHeader className="flex-row items-start justify-between space-y-0">
            <div>
              <CardTitle>
                Contact {preview.data?.clientName ?? outreachTarget.clientName}
              </CardTitle>
              <p className="mt-1 text-sm text-muted-foreground">
                Sending is deliberate and separate from completing the internal
                reminder. Email suppression, SMS consent, sender, and quiet-hour
                protections are applied before delivery.
              </p>
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="h-11 w-11 shrink-0"
              aria-label="Close outreach composer"
              disabled={sendOutreach.isPending}
              onClick={() => {
                outreachRequestId.current = null;
                setOutreachTarget(null);
              }}
            >
              <X className="h-4 w-4" />
            </Button>
          </CardHeader>
          <CardContent>
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (!canSendOutreach || !preview.data) return;
                outreachRequestId.current ??= browserUuid();
                sendOutreach.mutate({
                  reminderId: outreachTarget.reminderId,
                  channel: outreachChannel,
                  requestId: outreachRequestId.current,
                  previewFingerprint: preview.data.fingerprint,
                });
              }}
            >
              <fieldset
                disabled={sendOutreach.isPending}
                className="min-w-0 space-y-4"
              >
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={
                      outreachChannel === "email" ? "default" : "outline"
                    }
                    aria-pressed={outreachChannel === "email"}
                    onClick={() => {
                      outreachRequestId.current = null;
                      setPreviewStale(false);
                      setOutreachChannel("email");
                    }}
                  >
                    <Mail className="mr-2 h-4 w-4" />
                    Email
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={outreachChannel === "sms" ? "default" : "outline"}
                    aria-pressed={outreachChannel === "sms"}
                    onClick={() => {
                      outreachRequestId.current = null;
                      setPreviewStale(false);
                      setOutreachChannel("sms");
                    }}
                  >
                    <MessageSquare className="mr-2 h-4 w-4" />
                    Text
                  </Button>
                </div>
                {preview.isFetching ? (
                  <p role="status" className="text-sm">
                    Checking current reminder and delivery eligibility…
                  </p>
                ) : null}
                {preview.error || previewStale ? (
                  <div role="alert" className="space-y-2 text-sm">
                    <p>
                      {preview.error?.message ??
                        "Review a fresh preview before sending."}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={async () => {
                        const result = await preview.refetch();
                        if (result.data && !result.error) {
                          setPreviewStale(false);
                        }
                      }}
                    >
                      Refresh preview
                    </Button>
                  </div>
                ) : null}
                {preview.data?.reason ? (
                  <p
                    role="status"
                    className="rounded-md border border-border bg-muted p-3 text-sm"
                  >
                    {preview.data.reason}
                  </p>
                ) : null}
                {preview.data ? (
                  <p className="break-words text-sm">
                    {preview.data.patientName} · {preview.data.clientName}
                    <br />
                    To: {preview.data.recipient ?? "No contact address"}
                  </p>
                ) : null}
                {outreachChannel === "email" ? (
                  <div className="space-y-2 text-sm font-medium">
                    <p>Subject</p>
                    <div className="rounded-md border border-border bg-muted/30 px-3 py-2 font-normal">
                      {outreachSubject}
                    </div>
                  </div>
                ) : null}
                <div className="space-y-2 text-sm font-medium">
                  <p>Template preview</p>
                  <div className="min-h-36 whitespace-pre-wrap rounded-md border border-border bg-muted/30 px-3 py-2 font-normal">
                    {outreachContent}
                  </div>
                  {outreachChannel === "email" && preview.data ? (
                    <p className="text-xs font-normal text-muted-foreground">
                      Clinic header and footer: {preview.data.practiceName}
                      {preview.data.practiceAddress
                        ? ` · ${preview.data.practiceAddress}`
                        : ""}
                    </p>
                  ) : null}
                  <p className="text-xs font-normal text-muted-foreground">
                    Reminder wording is generated server-side and cannot be
                    changed into free-form external email.
                  </p>
                </div>
                <div className="flex justify-end">
                  <Button type="submit" disabled={!canSendOutreach}>
                    {sendOutreach.isPending ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <Send className="mr-2 h-4 w-4" />
                    )}
                    Send {outreachChannel === "sms" ? "text" : "email"}
                  </Button>
                </div>
              </fieldset>
            </form>
          </CardContent>
        </Card>
      ) : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Metric label="Open" value={counts.open} icon={BellRing} />
        <Metric label="Due or overdue" value={counts.overdue} icon={Clock3} />
        <Metric label="Upcoming" value={counts.upcoming} icon={CheckCircle2} />
        <Metric label="Snoozed" value={counts.snoozed} icon={Clock3} />
        <Metric label="Dismissed" value={counts.dismissed} icon={Trash2} />
      </div>

      <Card>
        <CardHeader className="gap-4 sm:flex-row sm:items-center sm:justify-between sm:space-y-0">
          <div>
            <CardTitle>Patient follow-up queue</CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">
              Due dates use the practice day. Imported tasks retain source
              identity so retrying a migration cannot duplicate them.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant={status === "open" ? "default" : "outline"}
              aria-pressed={status === "open"}
              className="min-h-11"
              disabled={Boolean(editor)}
              onClick={() => setStatus("open")}
            >
              Open
            </Button>
            <Button
              size="sm"
              className="min-h-11"
              aria-pressed={status === "snoozed"}
              variant={status === "snoozed" ? "default" : "outline"}
              disabled={Boolean(editor)}
              onClick={() => {
                setStatus("snoozed");
                setDue("all");
              }}
            >
              Snoozed
            </Button>
            <Button
              size="sm"
              aria-pressed={status === "completed"}
              variant={status === "completed" ? "default" : "outline"}
              disabled={Boolean(editor)}
              onClick={() => {
                setStatus("completed");
                setDue("all");
              }}
            >
              Completed
            </Button>
            <Button
              size="sm"
              aria-pressed={status === "dismissed"}
              variant={status === "dismissed" ? "default" : "outline"}
              disabled={Boolean(editor)}
              onClick={() => {
                setStatus("dismissed");
                setDue("all");
              }}
            >
              Dismissed
            </Button>
            {status === "open" ? (
              <div
                role="group"
                aria-label="Due date filter"
                className="flex w-full flex-wrap items-center gap-2"
              >
                <span className="text-sm text-muted-foreground">Due:</span>
                {(["all", "overdue", "upcoming"] as const).map((value) => (
                  <Button
                    key={value}
                    size="sm"
                    aria-pressed={due === value}
                    variant={due === value ? "secondary" : "ghost"}
                    disabled={Boolean(editor)}
                    onClick={() => setDue(value)}
                    className="capitalize"
                  >
                    {value}
                  </Button>
                ))}
              </div>
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          {status === "open" && manageable && items.length > 0 ? (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 p-3">
              <span className="text-sm text-muted-foreground">
                {selectedIds.size === 0
                  ? "Select up to 100 invalid reminders to dismiss them safely."
                  : `${selectedIds.size} reminder${selectedIds.size === 1 ? "" : "s"} selected`}
              </span>
              <Button
                size="sm"
                variant="destructive"
                disabled={selectedIds.size === 0}
                onClick={() => setShowDismiss(true)}
              >
                <Trash2 className="mr-2 h-4 w-4" />
                Dismiss selected
              </Button>
            </div>
          ) : null}
          {items.length === 0 ? (
            <EmptyState
              icon={
                status === "open"
                  ? BellRing
                  : status === "completed"
                    ? CheckCircle2
                    : Trash2
              }
              title={
                status === "open" || status === "snoozed"
                  ? "No reminders in this view"
                  : status === "completed"
                    ? "No completed reminders"
                    : "No dismissed reminders"
              }
              description={
                status === "open" || status === "snoozed"
                  ? "Try another due-date filter, or add a reminder from a patient record."
                  : status === "completed"
                    ? "Completed care reminders will remain available here for review."
                    : "Invalid reminders dismissed from the active queue will remain available here for audit and restoration."
              }
            />
          ) : (
            <div className="lg:overflow-x-auto">
              <table className="block w-full text-sm lg:table">
                <thead className="hidden lg:table-header-group">
                  <tr className="border-b border-border text-left text-muted-foreground">
                    {status === "open" && manageable ? (
                      <th className="w-10 py-3 pr-3 font-medium">
                        <input
                          type="checkbox"
                          aria-label="Select all reminders"
                          checked={
                            items.length > 0 &&
                            selectedIds.size ===
                              Math.min(items.length, MAX_DISMISS_SELECTION)
                          }
                          onChange={(event) =>
                            setSelectedIds(
                              event.target.checked
                                ? new Set(
                                    items
                                      .slice(0, MAX_DISMISS_SELECTION)
                                      .map((item) => item.id),
                                  )
                                : new Set(),
                            )
                          }
                          className="h-4 w-4 rounded border-border"
                        />
                      </th>
                    ) : null}
                    <th className="py-3 pr-4 font-medium">Due</th>
                    <th className="py-3 pr-4 font-medium">Patient / client</th>
                    <th className="py-3 pr-4 font-medium">Reminder</th>
                    <th className="py-3 pr-4 font-medium">Source</th>
                    <th className="py-3 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="block space-y-4 lg:table-row-group lg:space-y-0">
                  {items.map((item) => {
                    const overdue =
                      item.status === "open" && item.dueDate <= today;
                    return (
                      <tr
                        key={item.id}
                        data-reminder-id={item.id}
                        className="grid min-w-0 gap-2 rounded-lg border border-border p-3 align-top lg:table-row lg:rounded-none lg:border-x-0 lg:border-t-0 lg:p-0"
                      >
                        {status === "open" && manageable ? (
                          <td className="block lg:table-cell lg:py-4 lg:pr-3">
                            <input
                              type="checkbox"
                              aria-label={`Select ${item.title} for ${item.patientName}`}
                              checked={selectedIds.has(item.id)}
                              disabled={
                                !selectedIds.has(item.id) &&
                                selectedIds.size >= MAX_DISMISS_SELECTION
                              }
                              onChange={(event) => {
                                const next = new Set(selectedIds);
                                if (event.target.checked) next.add(item.id);
                                else next.delete(item.id);
                                setSelectedIds(next);
                              }}
                              className="h-4 w-4 rounded border-border"
                            />
                          </td>
                        ) : null}
                        <td className="block min-w-0 break-words lg:table-cell lg:py-4 lg:pr-4">
                          <span
                            className={
                              overdue
                                ? "font-medium text-destructive"
                                : "font-medium"
                            }
                          >
                            <span className="lg:hidden">Due </span>
                            {displayDate(item.dueDate)}
                          </span>
                          {item.snoozedUntil && item.snoozedUntil > today ? (
                            <p className="mt-1 text-xs">
                              Snoozed until {displayDate(item.snoozedUntil)}
                            </p>
                          ) : null}
                          {overdue ? (
                            <p className="mt-1 text-xs text-destructive">
                              Due or overdue
                            </p>
                          ) : null}
                        </td>
                        <td className="block min-w-0 break-words lg:table-cell lg:py-4 lg:pr-4">
                          <Link
                            href={`/patients/${item.patientId}`}
                            className="font-medium text-primary hover:underline"
                          >
                            {item.patientName}
                          </Link>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {item.clientName}
                          </p>
                          {item.patientStatus !== "active" ? (
                            <Badge
                              variant="outline"
                              className="mt-2 capitalize"
                            >
                              {item.patientStatus}
                            </Badge>
                          ) : null}
                        </td>
                        <td className="block min-w-0 break-words lg:table-cell lg:py-4 lg:pr-4">
                          <p className="font-medium">{item.title}</p>
                          <p className="mt-1 text-xs text-muted-foreground">
                            Assigned: {item.assignedToName ?? "Unassigned"}
                          </p>
                          {item.notes ? (
                            <p className="mt-1 max-w-xl whitespace-pre-wrap text-xs text-muted-foreground">
                              {item.notes}
                            </p>
                          ) : null}
                          {item.status === "dismissed" &&
                          item.dismissalReason ? (
                            <div className="mt-2 rounded-md border border-border bg-muted/40 p-2 text-xs text-muted-foreground">
                              <span className="font-medium text-foreground">
                                Dismissed:
                              </span>{" "}
                              {item.dismissalReason}
                              <span className="mt-1 block">
                                {item.dismissedByName ?? "Unknown staff member"}
                                {item.dismissedAt
                                  ? ` • ${item.dismissedAt.toLocaleString()}`
                                  : ""}
                              </span>
                            </div>
                          ) : null}
                        </td>
                        <td className="block min-w-0 break-words lg:table-cell lg:py-4 lg:pr-4">
                          <Badge
                            variant={item.imported ? "secondary" : "outline"}
                          >
                            {item.imported ? "Imported" : "OpenVPM"}
                          </Badge>
                        </td>
                        <td className="block lg:table-cell lg:py-4 lg:text-right">
                          {manageable ? (
                            <div className="flex flex-wrap items-start gap-2 [&_button]:min-h-11 lg:max-w-56 lg:justify-end">
                              {item.status === "open" ? (
                                <>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={
                                      Boolean(editor) ||
                                      showCreate ||
                                      sendOutreach.isPending
                                    }
                                    onClick={() =>
                                      setEditor({ item, mode: "edit" })
                                    }
                                  >
                                    Edit
                                  </Button>
                                  {item.snoozedUntil &&
                                  item.snoozedUntil > today ? (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={
                                        resume.isPending || Boolean(editor)
                                      }
                                      onClick={() =>
                                        resume.mutate({
                                          id: item.id,
                                          expectedUpdatedAt:
                                            item.updatedAt.toISOString(),
                                          until: null,
                                        })
                                      }
                                    >
                                      Resume
                                    </Button>
                                  ) : (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={
                                        Boolean(editor) ||
                                        showCreate ||
                                        sendOutreach.isPending
                                      }
                                      onClick={() =>
                                        setEditor({ item, mode: "snooze" })
                                      }
                                    >
                                      Snooze
                                    </Button>
                                  )}
                                </>
                              ) : null}
                              {item.status === "dismissed" ? (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={dismiss.isPending}
                                  onClick={() =>
                                    dismiss.mutate({
                                      dismissed: false,
                                      items: [
                                        {
                                          id: item.id,
                                          expectedUpdatedAt:
                                            item.updatedAt.toISOString(),
                                        },
                                      ],
                                    })
                                  }
                                >
                                  <RotateCcw className="mr-2 h-4 w-4" />
                                  Restore
                                </Button>
                              ) : (
                                <Button
                                  size="sm"
                                  variant={
                                    item.status === "open"
                                      ? "default"
                                      : "outline"
                                  }
                                  disabled={update.isPending || Boolean(editor)}
                                  onClick={() =>
                                    update.mutate({
                                      id: item.id,
                                      completed: item.status === "open",
                                      expectedUpdatedAt:
                                        item.updatedAt.toISOString(),
                                    })
                                  }
                                >
                                  {item.status === "open"
                                    ? "Complete"
                                    : "Reopen"}
                                </Button>
                              )}
                              {item.status === "open" &&
                              item.patientStatus === "active" ? (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={
                                    sendOutreach.isPending || Boolean(editor)
                                  }
                                  onClick={() => openOutreach(item)}
                                >
                                  <Send className="mr-2 h-4 w-4" />
                                  Contact client
                                </Button>
                              ) : null}
                              {item.status === "open" ? (
                                <div className="w-full space-y-1 text-left lg:text-right">
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={
                                      !item.texting.eligible ||
                                      sendOutreach.isPending ||
                                      Boolean(editor)
                                    }
                                    onClick={() => openOutreach(item, "sms")}
                                    aria-describedby={`text-reason-${item.id}`}
                                  >
                                    <MessageSquare className="mr-2 h-4 w-4" />
                                    Text
                                  </Button>
                                  {item.texting.reason ? (
                                    <p
                                      id={`text-reason-${item.id}`}
                                      className="max-w-sm text-xs text-muted-foreground"
                                    >
                                      {item.texting.reason}
                                    </p>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              Read only
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Metric({
  label,
  value,
  icon: Icon,
}: {
  label: string;
  value: number;
  icon: React.ElementType;
}) {
  return (
    <Card>
      <CardContent className="flex items-center gap-3 p-3 lg:p-6">
        <div className="rounded-lg bg-primary/10 p-2 text-primary">
          <Icon className="h-4 w-4" />
        </div>
        <div>
          <p className="text-2xl font-semibold">{value}</p>
          <p className="text-xs text-muted-foreground">{label}</p>
        </div>
      </CardContent>
    </Card>
  );
}
