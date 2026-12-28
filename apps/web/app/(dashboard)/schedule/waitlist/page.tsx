"use client";

import { AlertTriangle, CalendarClock, Loader2 } from "lucide-react";
import Link from "next/link";
import { trpc } from "@/lib/trpc";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/common/empty-state";

function formatClinicalDate(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatRequestedOn(value: Date | string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function preferredWindow(from: string | null, to: string | null): string {
  if (from && to) {
    return from === to
      ? formatClinicalDate(from)
      : `${formatClinicalDate(from)} – ${formatClinicalDate(to)}`;
  }
  if (from) return `From ${formatClinicalDate(from)}`;
  if (to) return `Until ${formatClinicalDate(to)}`;
  return "Any date";
}

export default function AppointmentWaitlistPage() {
  const waitlist = trpc.waitlist.list.useQuery({ status: "waiting" });

  if (waitlist.isLoading) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border bg-card p-5 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading the waitlist...
      </div>
    );
  }

  if (waitlist.error || !waitlist.data) {
    return (
      <EmptyState
        icon={AlertTriangle}
        title="Could not load the waitlist"
        description={waitlist.error?.message ?? "The waitlist returned no data."}
        action={{ label: "Retry", onClick: () => waitlist.refetch() }}
      />
    );
  }

  const entries = waitlist.data;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-heading text-xl font-semibold">
          Appointment waitlist
        </h2>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          Clients waiting for an appointment, oldest request first.
        </p>
        <p className="mt-2 text-sm">
          <Link href="/schedule" className="text-primary underline-offset-4 hover:underline">
            Back to schedule
          </Link>
        </p>
      </div>

      {entries.length === 0 ? (
        <EmptyState
          icon={CalendarClock}
          title="No one is waiting"
          description="When a client asks to be notified about an opening, they will appear here."
        />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>
              {entries.length} waiting {entries.length === 1 ? "entry" : "entries"}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="divide-y divide-border">
              {entries.map((entry) => {
                const clientName =
                  [entry.clientFirstName, entry.clientLastName]
                    .filter(Boolean)
                    .join(" ") || "Unknown client";
                return (
                  <li
                    key={entry.id}
                    className="flex flex-col gap-1 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-foreground">
                        {clientName}
                        {entry.patientName ? (
                          <span className="font-normal text-muted-foreground">
                            {" "}
                            · {entry.patientName}
                          </span>
                        ) : null}
                      </p>
                      <p className="text-sm text-muted-foreground">
                        {entry.typeName ?? "Any appointment type"}
                        {entry.clientPhone ? ` · ${entry.clientPhone}` : ""}
                      </p>
                      {entry.notes ? (
                        <p className="mt-1 text-sm text-muted-foreground">
                          {entry.notes}
                        </p>
                      ) : null}
                    </div>
                    <div className="shrink-0 text-sm text-muted-foreground sm:text-right">
                      <p>
                        Preferred:{" "}
                        {preferredWindow(entry.preferredFrom, entry.preferredTo)}
                      </p>
                      <p>Requested {formatRequestedOn(entry.createdAt)}</p>
                    </div>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
