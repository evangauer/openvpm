"use client";

import { useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { AlertTriangle, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { AppRouter } from "@/server/routers/_app";
import { ActionConfirmationDialog } from "@/components/common/action-confirmation-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { providerDisplayName } from "@/lib/provider-display-name";
import { trpc } from "@/lib/trpc";

type SettingsOutputs = inferRouterOutputs<AppRouter>["settings"];
type DeactivationCheck = SettingsOutputs["staffDeactivationCheck"];
type SharedAccess = DeactivationCheck["access"];

const CALENDAR_LINK = "calendar-link";
const listFormat = new Intl.ListFormat("en-US");

function plural(count: number, one: string): string {
  return `${count} ${one}${count === 1 ? "" : "s"}`;
}

/** What to end, given what the admin chose to keep. */
function accessToEnd(access: SharedAccess, kept: string[]) {
  const ending = (items: { id: string }[]) =>
    items.map(({ id }) => id).filter((id) => !kept.includes(id));
  return {
    replaceCalendarLink:
      access.calendarLinkHolders.length > 0 && !kept.includes(CALENDAR_LINK),
    keyIds: ending(access.keys),
    webhookIds: ending(access.webhooks),
  };
}

function SharedAccessChoices({
  access,
  kept,
  onKeptChange,
}: {
  access: SharedAccess;
  kept: string[];
  onKeptChange: (kept: string[]) => void;
}) {
  const madeBy = (name: string | null) =>
    name ? `Made by ${name}.` : "It isn't on record who made it.";
  const choices = [
    ...(access.calendarLinkHolders.length > 0
      ? [
          {
            id: CALENDAR_LINK,
            label: "Calendar link",
            note: "Shows the clinic's schedule to anyone who has it. Staff who use it in their own calendar need the new one, under “Add to your calendar” on the schedule.",
          },
        ]
      : []),
    ...access.keys.map((key) => ({
      id: key.id,
      label: `API key “${key.name}”`,
      note: `${madeBy(key.madeBy)} ${
        key.lastUsedAt
          ? `Last used ${new Date(key.lastUsedAt).toLocaleDateString("en-US", { dateStyle: "medium" })}.`
          : "Never used."
      } Whatever uses it stops working.`,
    })),
    ...access.webhooks.map((webhook) => ({
      id: webhook.id,
      label: `Webhook to ${webhook.host}`,
      note: `${madeBy(webhook.madeBy)} Clinic events are no longer sent there.`,
    })),
  ];

  return (
    <div className="space-y-3">
      {choices.map((choice) => (
        <label key={choice.id} className="flex items-start gap-2 text-sm">
          <Checkbox
            className="mt-0.5 shrink-0"
            checked={!kept.includes(choice.id)}
            onChange={(event) =>
              onKeptChange(
                event.target.checked
                  ? kept.filter((id) => id !== choice.id)
                  : [...kept, choice.id],
              )
            }
          />
          <span className="min-w-0 break-words">
            {choice.label}
            <span className="block text-xs text-muted-foreground">
              {choice.note}
            </span>
          </span>
        </label>
      ))}
    </div>
  );
}

function hasSharedAccess(access: SharedAccess): boolean {
  return (
    access.calendarLinkHolders.length +
      access.keys.length +
      access.webhooks.length >
    0
  );
}

/** A new link waits its turn, and may not get one while the clinic is busy. */
const LINK_STILL_WORKS =
  "The calendar link still works, because the clinic was busy. Choose Review in a minute to replace it.";
const LINK_IS_NEW = "The clinic's calendar link is new.";

/** Asks colleagues to replace passwords that someone else knows. */
function newPasswordHint(colleagues: string[], chosenBy: string): string {
  return `${listFormat.format(colleagues)} may still use ${
    colleagues.length === 1 ? "a password" : "passwords"
  } ${chosenBy}. Ask them to set their own with “Forgot your password?” on the sign-in page.`;
}

/** What closing the account doesn't settle. */
function LeftToDo({ name, check }: { name: string; check: DeactivationCheck }) {
  const { visits, passwordsKnown, clinicEmail } = check;
  const todo = [
    ...(visits.count > 0 && visits.next
      ? [
          `Visits still booked with ${name}: ${visits.count}. The next is on ${new Date(
            visits.next,
          ).toLocaleString("en-US", {
            weekday: "short",
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
            timeZone: check.timezone,
          })}. On the schedule, choose “${providerDisplayName(name)} (left)” in the doctor filter and give each one to another doctor.`,
        ]
      : []),
    ...(passwordsKnown.length > 0
      ? [newPasswordHint(passwordsKnown, `${name} chose`)]
      : []),
    ...(clinicEmail
      ? [
          `The clinic's email address is ${clinicEmail} too, and clients' replies go there. If only ${name} reads it, change it under Settings → Practice Info.`,
        ]
      : []),
    ...(check.onlyProviderWithHours
      ? [
          "No other doctor has working hours. Until you set some, clients can request doctor visits online at any booking hour.",
        ]
      : []),
  ];
  if (todo.length === 0) return null;
  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
      <p className="font-medium">To do afterwards</p>
      <ul className="mt-1 list-disc space-y-1.5 pl-4">
        {todo.map((item) => (
          <li key={item} className="break-words">
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Closes a staff account, and ends what its owner may have copied. */
export function DeactivateStaffButton({
  person,
}: {
  person: { id: string; name: string };
}) {
  const utils = trpc.useUtils();
  const [check, setCheck] = useState<DeactivationCheck | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [kept, setKept] = useState<string[]>([]);
  const deactivate = trpc.settings.deactivateUser.useMutation({
    onSuccess: ({ calendarLinkReplaced }, { replaceCalendarLink }) => {
      setCheck(null);
      const done = `${person.name} was deactivated.`;
      if (calendarLinkReplaced) toast.success(`${done} ${LINK_IS_NEW}`);
      else if (replaceCalendarLink) toast.warning(`${done} ${LINK_STILL_WORKS}`);
      else toast.success(done);
      // Doctor lists all over the app change with it.
      void utils.invalidate();
    },
    onError: (error) => toast.error(error.message),
  });

  const openDialog = async () => {
    // Not disabled meanwhile, so that focus finds its way back here.
    if (isChecking) return;
    setIsChecking(true);
    try {
      setCheck(
        await utils.settings.staffDeactivationCheck.fetch(
          { id: person.id },
          { staleTime: 0 },
        ),
      );
      setKept([]);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Something went wrong.",
      );
    } finally {
      setIsChecking(false);
    }
  };

  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        title="Deactivate"
        aria-label={`Deactivate ${person.name}`}
        aria-busy={isChecking}
        onClick={() => void openDialog()}
      >
        {isChecking ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Trash2 className="h-4 w-4 text-destructive" />
        )}
      </Button>
      {check ? (
        <ActionConfirmationDialog
          open
          title={`Deactivate ${person.name}?`}
          description="They're signed out everywhere and can't sign in anymore. Their working hours are cleared. What they wrote and signed stays in the records."
          confirmLabel="Deactivate"
          confirmVariant="destructive"
          isPending={deactivate.isPending}
          onCancel={() => setCheck(null)}
          onConfirm={() =>
            deactivate.mutate({
              id: person.id,
              ...accessToEnd(check.access, kept),
            })
          }
        >
          <div className="space-y-4">
            <LeftToDo name={person.name} check={check} />
            {hasSharedAccess(check.access) ? (
              <fieldset>
                <legend className="mb-2 text-sm font-medium">
                  Also end what they may have copied
                </legend>
                <SharedAccessChoices
                  access={check.access}
                  kept={kept}
                  onKeptChange={setKept}
                />
              </fieldset>
            ) : null}
          </div>
        </ActionConfirmationDialog>
      ) : null}
    </>
  );
}

const NOTICE =
  "flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100";

function formerStaffSummary(access: SharedAccess): string {
  const names = [
    ...new Set([
      ...access.calendarLinkHolders,
      ...[...access.keys, ...access.webhooks].flatMap(({ madeBy }) =>
        madeBy ? [madeBy] : [],
      ),
    ]),
  ];
  const shown = names.slice(0, 2);
  const others = names.length - shown.length;
  const items = [
    ...(access.calendarLinkHolders.length > 0 ? ["the calendar link"] : []),
    ...(access.keys.length > 0 ? [plural(access.keys.length, "API key")] : []),
    ...(access.webhooks.length > 0
      ? [plural(access.webhooks.length, "webhook")]
      : []),
  ];
  // What was made before there was an activity log has nobody on record.
  const who =
    names.length > 0
      ? `${listFormat.format(
          others > 0 ? [...shown, plural(others, "other")] : shown,
        )} left the clinic and`
      : "Someone who left the clinic";
  return `${who} may still have access through ${listFormat.format(items)}.`;
}

/** Tells admins what people who left before may still have. */
export function FormerStaffNotice() {
  const { data } = trpc.settings.formerStaffAccess.useQuery();
  if (!data) return null;
  return (
    <>
      {hasSharedAccess(data.access) ? (
        <FormerStaffAccess access={data.access} />
      ) : null}
      {data.passwordsKnown.length > 0 ? (
        <div className={NOTICE}>
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <p className="min-w-0 flex-1 basis-60">
            {newPasswordHint(
              data.passwordsKnown,
              "chosen by someone who has left",
            )}
          </p>
        </div>
      ) : null}
    </>
  );
}

function FormerStaffAccess({ access }: { access: SharedAccess }) {
  const utils = trpc.useUtils();
  const [reviewing, setReviewing] = useState(false);
  const [kept, setKept] = useState<string[]>([]);
  const endAccess = trpc.settings.endFormerStaffAccess.useMutation({
    onSuccess: ({ calendarLinkReplaced }, { replaceCalendarLink }) => {
      setReviewing(false);
      if (calendarLinkReplaced) toast.success(`Access ended. ${LINK_IS_NEW}`);
      else if (replaceCalendarLink) toast.warning(LINK_STILL_WORKS);
      else toast.success("Access ended.");
      void utils.settings.formerStaffAccess.invalidate();
      void utils.appointments.calendarFeed.invalidate();
    },
    onError: (error) => toast.error(error.message),
  });

  const end = accessToEnd(access, kept);

  return (
    <div className={NOTICE}>
      <AlertTriangle className="h-4 w-4 shrink-0" />
      <p className="min-w-0 flex-1 basis-60">{formerStaffSummary(access)}</p>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          setKept([]);
          setReviewing(true);
        }}
      >
        Review
      </Button>
      <ActionConfirmationDialog
        open={reviewing}
        title="End access for people who left?"
        description="These keep working until you end them, whether or not the person still has an account."
        confirmLabel="End access"
        confirmVariant="destructive"
        isPending={endAccess.isPending}
        confirmDisabled={
          !end.replaceCalendarLink &&
          end.keyIds.length + end.webhookIds.length === 0
        }
        onCancel={() => setReviewing(false)}
        onConfirm={() => endAccess.mutate(end)}
      >
        <SharedAccessChoices
          access={access}
          kept={kept}
          onKeptChange={setKept}
        />
      </ActionConfirmationDialog>
    </div>
  );
}
