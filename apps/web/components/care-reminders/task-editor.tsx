"use client";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export type EditableReminder = {
  id: string;
  patientName: string;
  clientName: string;
  title: string;
  notes: string | null;
  dueDate: string;
  assignedTo: string | null;
  assignedToName: string | null;
  snoozedUntil: string | null;
  updatedAt: Date;
};
export function ReminderTaskEditor({
  item,
  mode,
  today,
  onClose,
}: {
  item: EditableReminder;
  mode: "edit" | "snooze";
  today: string;
  onClose: () => void;
}) {
  const utils = trpc.useUtils();
  const container = useRef<HTMLDivElement>(null);
  const [title, setTitle] = useState(item.title);
  const [notes, setNotes] = useState(item.notes ?? "");
  const [dueDate, setDueDate] = useState(item.dueDate);
  const [assignedTo, setAssignedTo] = useState(item.assignedTo ?? "");
  const [until, setUntil] = useState(item.snoozedUntil ?? "");
  const [saved, setSaved] = useState(false);
  const dirty =
    !saved &&
    (mode === "edit"
      ? title !== item.title ||
        notes !== (item.notes ?? "") ||
        dueDate !== item.dueDate ||
        assignedTo !== (item.assignedTo ?? "")
      : until !== (item.snoozedUntil ?? ""));
  const assignees = trpc.careReminders.assignees.useQuery(undefined, {
    enabled: mode === "edit",
  });
  const mutationOptions = {
    onSuccess: async () => {
      setSaved(true);
      await utils.careReminders.list.invalidate();
      toast.success(mode === "edit" ? "Reminder updated" : "Reminder snoozed");
      onClose();
    },
    onError: (error: { message: string }) => toast.error(error.message),
  };
  const update = trpc.careReminders.update.useMutation(mutationOptions);
  const snooze = trpc.careReminders.snooze.useMutation(mutationOptions);
  const pending = update.isPending || snooze.isPending;
  useUnsavedChangesGuard(
    dirty || pending,
    pending
      ? "This reminder is still saving. Leave this page?"
      : "Discard unsaved reminder changes?",
  );
  useEffect(() => {
    container.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, []);
  const close = () => {
    if (
      !pending &&
      (!dirty || window.confirm("Discard unsaved reminder changes?"))
    )
      onClose();
  };
  return (
    <Card ref={container} className="scroll-mt-20">
      <CardHeader>
        <CardTitle>
          {mode === "edit" ? "Edit reminder" : "Snooze reminder"} for{" "}
          {item.patientName}
        </CardTitle>
        <p className="break-words text-sm text-muted-foreground">
          {item.clientName} · {item.title}
        </p>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (pending) return;
            const version = {
              id: item.id,
              expectedUpdatedAt: item.updatedAt.toISOString(),
            };
            if (mode === "edit")
              update.mutate({
                ...version,
                title,
                notes,
                dueDate,
                assignedTo: assignedTo || null,
              });
            else if (until > today) snooze.mutate({ ...version, until });
          }}
        >
          <fieldset
            disabled={pending}
            className="grid min-w-0 gap-4 sm:grid-cols-2"
          >
            {mode === "edit" ? (
              <>
                <label className="grid gap-2 text-sm">
                  Reminder
                  <Input
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    maxLength={255}
                    required
                  />
                </label>
                <label className="grid gap-2 text-sm">
                  Due date
                  <Input
                    type="date"
                    value={dueDate}
                    onChange={(event) => setDueDate(event.target.value)}
                    required
                  />
                </label>
                <label className="grid gap-2 text-sm">
                  Assigned staff
                  <select
                    aria-label="Assigned staff"
                    className="h-11 min-w-0 rounded-md border border-input bg-background px-3"
                    value={assignedTo}
                    onChange={(event) => setAssignedTo(event.target.value)}
                    disabled={assignees.isLoading || Boolean(assignees.error)}
                  >
                    <option value="">Unassigned</option>
                    {item.assignedTo &&
                    !assignees.data?.some(
                      (user) => user.id === item.assignedTo,
                    ) ? (
                      <option value={item.assignedTo}>
                        {item.assignedToName ?? "Previous staff member"}{" "}
                        (previous assignment)
                      </option>
                    ) : null}
                    {assignees.data?.map((user) => (
                      <option key={user.id} value={user.id}>
                        {user.name}
                      </option>
                    ))}
                  </select>
                </label>
                {assignees.error ? (
                  <div role="alert" className="text-sm">
                    Could not load staff.{" "}
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void assignees.refetch()}
                    >
                      Retry
                    </Button>
                  </div>
                ) : null}
                <label className="grid gap-2 text-sm sm:col-span-2">
                  Notes (optional)
                  <Textarea
                    value={notes}
                    onChange={(event) => setNotes(event.target.value)}
                    maxLength={4000}
                  />
                </label>
              </>
            ) : (
              <>
                <label className="grid gap-2 text-sm">
                  Snooze until
                  <Input
                    type="date"
                    value={until}
                    onChange={(event) => setUntil(event.target.value)}
                    min={today}
                    required
                  />
                </label>
                <p className="text-sm text-muted-foreground">
                  The reminder returns to Open on this clinic date. Its original
                  due date stays {item.dueDate}. No message is sent.
                </p>
              </>
            )}
            {update.error?.data?.code === "CONFLICT" ||
            snooze.error?.data?.code === "CONFLICT" ? (
              <p
                role="alert"
                className="text-sm text-destructive sm:col-span-2"
              >
                This task changed. Close this form, refresh the queue, and
                review its current details.
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2 sm:col-span-2">
              <Button type="button" variant="outline" onClick={close}>
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={
                  pending ||
                  (mode === "edit"
                    ? !title.trim() ||
                      !dueDate ||
                      assignees.isLoading ||
                      Boolean(assignees.error)
                    : until <= today)
                }
              >
                {pending
                  ? "Saving…"
                  : mode === "edit"
                    ? "Save changes"
                    : "Snooze reminder"}
              </Button>
            </div>
          </fieldset>
        </form>
      </CardContent>
    </Card>
  );
}
