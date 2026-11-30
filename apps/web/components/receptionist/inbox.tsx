"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowRight,
  CalendarDays,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  Filter,
  Inbox,
  Loader2,
  Phone,
  RefreshCw,
  Search,
  TriangleAlert,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { FormField } from "@/components/ui/form-field";
import { EmptyState } from "@/components/common/empty-state";
import { ReceptionistError, ReceptionistLoading } from "./feedback";
import { ReceptionistCallDetail } from "./call-detail";
import {
  callDateLabel,
  callPageOffset,
  callPreview,
  callStatusLabel,
  durationLabel,
  followupLabel,
  receptionistCallPath,
  validCallId,
} from "./presentation";

const PAGE_SIZE = 20;
const selectClass =
  "h-10 w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
type Intent = "all" | "message" | "appointment_request" | "attention" | "test";

export function ReceptionistInbox({
  onDirtyChanged,
}: { onDirtyChanged?: (dirty: boolean) => void } = {}) {
  const router = useRouter();
  const params = useSearchParams();
  const selectedId = params.get("call");
  const [status, setStatus] = useState<"open" | "handled" | "all">("open");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [locationId, setLocationId] = useState("all");
  const [intent, setIntent] = useState<Intent>("all");
  const [assignment, setAssignment] = useState<"all" | "mine" | "unassigned">(
    "all",
  );
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [offset, setOffset] = useState(0);
  const [showFilters, setShowFilters] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search.trim());
      setOffset(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);
  const locations = trpc.receptionist.listLocations.useQuery(undefined, {
    retry: false,
  });
  const availability = trpc.receptionist.availability.useQuery(undefined, {
    retry: false,
  });
  const summary = trpc.receptionist.summary.useQuery(undefined, {
    retry: false,
    refetchInterval: 15000,
  });
  const invalidDates = Boolean(dateFrom && dateTo && dateFrom > dateTo);
  const calls = trpc.receptionist.listCalls.useQuery(
    {
      status: status === "all" ? undefined : status,
      search: debouncedSearch || undefined,
      locationId: locationId === "all" ? undefined : locationId,
      intent: intent === "all" ? undefined : intent,
      assignment: assignment === "all" ? undefined : assignment,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      limit: PAGE_SIZE,
      offset,
    },
    {
      retry: false,
      refetchInterval: 15000,
      enabled: !selectedId && !invalidDates,
    },
  );
  const total = calls.data?.total;
  useEffect(() => {
    if (total !== undefined)
      setOffset((current) => callPageOffset(current, total, PAGE_SIZE));
  }, [total]);
  const filtered = Boolean(
    search ||
    locationId !== "all" ||
    intent !== "all" ||
    assignment !== "all" ||
    dateFrom ||
    dateTo ||
    status !== "open",
  );
  function clearFilters() {
    setSearch("");
    setDebouncedSearch("");
    setLocationId("all");
    setIntent("all");
    setAssignment("all");
    setDateFrom("");
    setDateTo("");
    setStatus("open");
    setOffset(0);
  }
  function resetPage() {
    setOffset(0);
  }
  if (selectedId) {
    if (!validCallId(selectedId))
      return (
        <EmptyState
          icon={Phone}
          title="This call link is invalid"
          description="Return to the call inbox to find a call."
          action={{
            label: "Back to calls",
            onClick: () => router.push(receptionistCallPath(null)),
          }}
        />
      );
    return (
      <ReceptionistCallDetail
        key={selectedId}
        id={selectedId}
        onBack={() => router.push(receptionistCallPath(null))}
        onDirtyChanged={onDirtyChanged}
      />
    );
  }
  return (
    <div className="flex flex-col gap-5 py-4">
      <div
        className="grid gap-3 sm:grid-cols-3"
        aria-label="Practice call queues"
      >
        {[
          {
            label: "Needs review",
            value: summary.data?.needsReview,
            icon: Inbox,
            intent: "all" as const,
            description: "Open follow-ups across your practice",
          },
          {
            label: "Appointment requests",
            value: summary.data?.appointmentRequests,
            icon: CalendarDays,
            intent: "appointment_request" as const,
            description: "Requests for your team to confirm",
          },
          {
            label: "Needs attention",
            value: summary.data?.needsAttention,
            icon: TriangleAlert,
            intent: "attention" as const,
            description: "Interrupted calls or uncertain handoffs",
          },
        ].map(
          ({ label, value, icon: Icon, description, intent: queueIntent }) => (
            <Card key={label}>
              <button
                type="button"
                className="flex w-full items-start gap-3 rounded-lg p-4 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  clearFilters();
                  setIntent(queueIntent);
                  if (queueIntent !== "all") setShowFilters(true);
                }}
                aria-label={`Show ${label.toLowerCase()} calls`}
              >
                <Icon
                  className="mt-1 size-5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <span>
                  <span className="block text-sm font-medium">{label}</span>
                  <span className="mt-1 block text-2xl font-semibold tabular-nums">
                    {value ?? "—"}
                  </span>
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {description}
                  </span>
                </span>
              </button>
            </Card>
          ),
        )}
      </div>
      {summary.error ? (
        <p className="text-sm text-muted-foreground" role="status">
          Queue totals are unavailable.{" "}
          <button
            type="button"
            className="font-medium text-foreground underline underline-offset-4"
            onClick={() => void summary.refetch()}
          >
            Retry queue totals
          </button>
        </p>
      ) : null}
      <div className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-end gap-3">
          <FormField
            label="Search calls"
            htmlFor="receptionist-search"
            className="min-w-52 flex-1"
          >
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                id="receptionist-search"
                value={search}
                maxLength={200}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Name, phone number, or saved message"
                className="pl-9 pr-9"
              />
              {search.trim() !== debouncedSearch ? (
                <Loader2
                  className="absolute right-3 top-3 size-4 animate-spin text-muted-foreground"
                  aria-label="Updating search"
                />
              ) : null}
            </div>
          </FormField>
          <FormField
            label="Follow-up status"
            htmlFor="receptionist-status"
            className="w-full sm:w-44"
          >
            <select
              id="receptionist-status"
              className={selectClass}
              value={status}
              onChange={(event) => {
                setStatus(event.target.value as typeof status);
                resetPage();
              }}
            >
              <option value="open">Needs review</option>
              <option value="handled">Done</option>
              <option value="all">All follow-ups</option>
            </select>
          </FormField>
          <FormField
            label="Location"
            htmlFor="receptionist-location"
            className="w-full sm:w-48"
          >
            <select
              id="receptionist-location"
              className={selectClass}
              value={locationId}
              onChange={(event) => {
                setLocationId(event.target.value);
                resetPage();
              }}
            >
              <option value="all">All locations</option>
              {locations.data?.map((location) => (
                <option key={location.id} value={location.id}>
                  {location.name}
                </option>
              ))}
            </select>
          </FormField>
          <Button
            variant="outline"
            aria-expanded={showFilters}
            aria-controls="receptionist-extra-filters"
            onClick={() => setShowFilters(!showFilters)}
          >
            <Filter className="mr-2 size-4" aria-hidden="true" />
            More filters
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Refresh calls"
            disabled={calls.isFetching}
            onClick={() =>
              void Promise.all([calls.refetch(), summary.refetch()])
            }
          >
            <RefreshCw className="size-4" aria-hidden="true" />
          </Button>
        </div>
        {showFilters ? (
          <fieldset
            id="receptionist-extra-filters"
            className="grid gap-3 border-t border-border pt-4 sm:grid-cols-2 lg:grid-cols-4"
          >
            <legend className="sr-only">Additional call filters</legend>
            <FormField label="Call type" htmlFor="receptionist-intent">
              <select
                id="receptionist-intent"
                className={selectClass}
                value={intent}
                onChange={(event) => {
                  setIntent(event.target.value as Intent);
                  resetPage();
                }}
              >
                <option value="all">All live call types</option>
                <option value="message">Messages</option>
                <option value="appointment_request">
                  Appointment requests
                </option>
                <option value="attention">Needs attention</option>
                <option value="test">Test calls</option>
              </select>
            </FormField>
            <FormField label="Assigned to" htmlFor="receptionist-assignment">
              <select
                id="receptionist-assignment"
                className={selectClass}
                value={assignment}
                onChange={(event) => {
                  setAssignment(event.target.value as typeof assignment);
                  resetPage();
                }}
              >
                <option value="all">Anyone</option>
                <option value="mine">Me</option>
                <option value="unassigned">Unassigned</option>
              </select>
            </FormField>
            <FormField label="From date" htmlFor="receptionist-date-from">
              <Input
                id="receptionist-date-from"
                type="date"
                value={dateFrom}
                onChange={(event) => {
                  setDateFrom(event.target.value);
                  resetPage();
                }}
              />
            </FormField>
            <FormField label="To date" htmlFor="receptionist-date-to">
              <Input
                id="receptionist-date-to"
                type="date"
                value={dateTo}
                min={dateFrom || undefined}
                onChange={(event) => {
                  setDateTo(event.target.value);
                  resetPage();
                }}
              />
            </FormField>
            <p className="text-xs text-muted-foreground sm:col-span-2 lg:col-span-4">
              Date filters use your practice's timezone
              {summary.data?.timezone ? ` (${summary.data.timezone})` : ""}.
            </p>
          </fieldset>
        ) : null}
        {invalidDates ? (
          <p className="text-sm text-destructive" role="alert">
            The end date must be on or after the start date.
          </p>
        ) : null}
        {filtered ? (
          <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
            <p className="text-xs text-muted-foreground">
              Filters apply to this list. Queue counts above include the whole
              practice.
            </p>
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              Clear filters
            </Button>
          </div>
        ) : null}
      </div>
      <div aria-live="polite" aria-busy={calls.isFetching}>
        {invalidDates ? null : calls.isLoading ? (
          <ReceptionistLoading>Loading calls…</ReceptionistLoading>
        ) : calls.error || !calls.data ? (
          <ReceptionistError onRetry={() => void calls.refetch()} />
        ) : calls.data.items.length === 0 ? (
          <EmptyState
            icon={filtered ? Search : CheckCheck}
            title={
              filtered ? "No calls match these filters" : "You're caught up"
            }
            description={
              filtered
                ? "Try a different name, phone number, date range, or call type."
                : summary.data?.totalCalls === 0
                  ? "Once your receptionist answers a call, saved messages and appointment requests will appear here for your team to follow up."
                  : "There are no calls waiting for review. New messages and requests will appear here."
            }
            action={
              filtered
                ? { label: "Clear filters", onClick: clearFilters }
                : availability.data?.canManage && !availability.data.enabled
                  ? {
                      label: "Set up your receptionist",
                      onClick: () => router.push("/receptionist?tab=settings"),
                    }
                  : undefined
            }
          />
        ) : (
          <div className="overflow-hidden rounded-lg border border-border bg-card">
            <ul
              className="divide-y divide-border"
              aria-label="Receptionist calls"
            >
              {calls.data.items.map((call) => (
                <li key={call.id}>
                  <Link
                    href={receptionistCallPath(call.id)}
                    aria-label={`Open call from ${call.callerName || call.callerNumber || "Unknown caller"}`}
                    className="flex flex-col gap-3 px-4 py-5 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:flex-row sm:justify-between sm:px-5"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold">
                          {call.callerName ||
                            call.callerNumber ||
                            "Unknown caller"}
                        </span>
                        <Badge
                          variant={
                            call.mode === "test" ? "secondary" : "outline"
                          }
                        >
                          {call.mode === "test" ? "Test call" : "Practice call"}
                        </Badge>
                        {call.needsAttention ? (
                          <Badge variant="warning">Needs attention</Badge>
                        ) : null}
                      </div>
                      <p className="line-clamp-2 break-words text-sm">
                        {callPreview(call)}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {call.locationName} · {callDateLabel(call.startedAt)}
                        {call.callerName && call.callerNumber
                          ? ` · ${call.callerNumber}`
                          : ""}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {call.messageCount > 0 ? (
                          <Badge variant="secondary">
                            {call.messageCount}{" "}
                            {call.messageCount === 1 ? "message" : "messages"}
                          </Badge>
                        ) : null}
                        {call.requestCount > 0 ? (
                          <Badge variant="info">
                            {call.requestCount}{" "}
                            {call.requestCount === 1
                              ? "appointment request"
                              : "appointment requests"}
                          </Badge>
                        ) : null}
                        <span className="text-xs text-muted-foreground">
                          {callStatusLabel(call.terminalReason || call.status)}
                          {call.durationSeconds != null
                            ? ` · ${durationLabel(call.durationSeconds)}`
                            : ""}
                        </span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center justify-between gap-3 sm:min-w-36 sm:flex-col sm:items-end">
                      <div className="flex flex-col gap-1 sm:items-end">
                        <Badge
                          variant={
                            call.followupStatus === "done"
                              ? "success"
                              : "outline"
                          }
                        >
                          {followupLabel(call.followupStatus)}
                        </Badge>
                        <span className="text-xs text-muted-foreground">
                          {call.assigneeName || "Unassigned"}
                        </span>
                      </div>
                      <span className="inline-flex items-center gap-1 text-xs font-medium">
                        Open call
                        <ArrowRight className="size-3" aria-hidden="true" />
                      </span>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      {calls.data && calls.data.total > PAGE_SIZE && !invalidDates ? (
        <nav
          className="flex items-center justify-between gap-3"
          aria-label="Call list pages"
        >
          <Button
            variant="outline"
            size="sm"
            disabled={offset === 0 || calls.isFetching}
            onClick={() =>
              setOffset((current) => Math.max(0, current - PAGE_SIZE))
            }
          >
            <ChevronLeft className="mr-1 size-4" aria-hidden="true" />
            Previous
          </Button>
          <p className="text-xs tabular-nums text-muted-foreground">
            {offset + 1}–{Math.min(offset + PAGE_SIZE, calls.data.total)} of{" "}
            {calls.data.total}
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={
              offset + PAGE_SIZE >= calls.data.total || calls.isFetching
            }
            onClick={() => setOffset((current) => current + PAGE_SIZE)}
          >
            Next
            <ChevronRight className="ml-1 size-4" aria-hidden="true" />
          </Button>
        </nav>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Showing {intent === "test" ? "test calls" : "live calls"}. Times use
        your browser's timezone. Appointment requests need staff confirmation.
      </p>
    </div>
  );
}
