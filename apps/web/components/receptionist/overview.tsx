"use client";

import Link from "next/link";
import type { inferRouterOutputs } from "@trpc/server";
import {
  ArrowRight,
  CalendarDays,
  Clock3,
  Inbox,
  MapPin,
  PhoneCall,
  RefreshCw,
  Settings2,
  TriangleAlert,
} from "lucide-react";
import type { AppRouter } from "@/server/routers/_app";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { EmptyState } from "@/components/common/empty-state";
import { ReceptionistError, ReceptionistLoading } from "./feedback";
import { callDateLabel, durationLabel } from "./presentation";

type Summary = inferRouterOutputs<AppRouter>["receptionist"]["summary"];
type Availability =
  inferRouterOutputs<AppRouter>["receptionist"]["availability"];

function monthLabel(periodMonth: string) {
  const date = new Date(`${periodMonth.slice(0, 7)}-01T00:00:00Z`);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat(undefined, {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      }).format(date)
    : periodMonth;
}

function Allowance({
  usage,
  mode,
}: {
  usage: Summary["usage"];
  mode: Availability["mode"];
}) {
  const allowance = usage.includedSeconds;
  const remaining =
    allowance === null
      ? null
      : Math.max(0, allowance - usage.usedSeconds - usage.reservedSeconds);
  const consumed = usage.usedSeconds + usage.reservedSeconds;
  const barScale = Math.max(allowance ?? 0, consumed, 1);
  const countedPercent = Math.min(100, (usage.usedSeconds / barScale) * 100);
  const reservedPercent = Math.min(
    100 - countedPercent,
    (usage.reservedSeconds / barScale) * 100,
  );
  const percent =
    allowance && allowance > 0
      ? Math.min(100, (consumed / allowance) * 100)
      : consumed > 0
        ? 100
        : 0;
  return (
    <div className="flex flex-col gap-4">
      <dl
        className={`grid gap-4 ${mode === "hosted" ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}
      >
        <div>
          <dt className="text-sm text-muted-foreground">Counted call time</dt>
          <dd className="mt-1 text-2xl font-semibold tabular-nums">
            {durationLabel(usage.usedSeconds)}
          </dd>
          <p className="mt-1 text-xs text-muted-foreground">
            Ended calls started this UTC month
          </p>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">Reserved for calls</dt>
          <dd className="mt-1 text-2xl font-semibold tabular-nums">
            {durationLabel(usage.reservedSeconds)}
          </dd>
          <p className="mt-1 text-xs text-muted-foreground">
            Active calls and pending recovery
          </p>
        </div>
        {mode === "hosted" ? (
          <div>
            <dt className="text-sm text-muted-foreground">
              Remaining allowance
            </dt>
            <dd className="mt-1 text-2xl font-semibold tabular-nums">
              {remaining === null ? "Not configured" : durationLabel(remaining)}
            </dd>
            <p className="mt-1 text-xs text-muted-foreground">
              {allowance === null
                ? "Calls stay paused until an allowance is set"
                : `${durationLabel(allowance)} included per UTC month`}
            </p>
          </div>
        ) : null}
      </dl>
      {mode === "hosted" && allowance !== null ? (
        <div className="flex flex-col gap-2">
          <div
            role="progressbar"
            aria-label="Voice allowance used or reserved"
            aria-valuenow={Math.round(percent)}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuetext={`${durationLabel(usage.usedSeconds)} counted, ${durationLabel(usage.reservedSeconds)} reserved, ${durationLabel(remaining)} remaining`}
            className="flex h-3 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="bg-primary"
              style={{
                width: `${countedPercent}%`,
              }}
            />
            <div
              className="bg-amber-400"
              style={{
                width: `${reservedPercent}%`,
              }}
            />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span
                className="size-2 rounded-full bg-primary"
                aria-hidden="true"
              />
              Counted
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                className="size-2 rounded-full bg-amber-400"
                aria-hidden="true"
              />
              Reserved
            </span>
            <span>{Math.round(percent)}% used or reserved</span>
          </div>
        </div>
      ) : null}
      {mode === "self_hosted" ? (
        <p className="rounded-md bg-muted p-3 text-sm text-muted-foreground">
          Your voice provider and phone carrier bill you directly under your own
          accounts. OpenVPM tracks call time here; this is not a provider
          invoice or a free calling allowance.
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">
          A new call needs enough remaining allowance for its full configured
          maximum length. Calls pause before exceeding that allowance. Voice
          overage charges are not enabled.
        </p>
      )}
    </div>
  );
}

export function ReceptionistOverview() {
  const summary = trpc.receptionist.summary.useQuery(undefined, {
    retry: false,
    refetchInterval: 15000,
  });
  const availability = trpc.receptionist.availability.useQuery(undefined, {
    retry: false,
    refetchInterval: 30000,
  });
  const locations = trpc.receptionist.listLocations.useQuery(undefined, {
    retry: false,
    refetchInterval: 30000,
  });
  const refresh = () => {
    void Promise.all([
      summary.refetch(),
      availability.refetch(),
      locations.refetch(),
    ]);
  };
  if (summary.isLoading || availability.isLoading || locations.isLoading)
    return (
      <ReceptionistLoading>
        Loading your receptionist overview…
      </ReceptionistLoading>
    );
  if (
    summary.error ||
    availability.error ||
    locations.error ||
    !summary.data ||
    !availability.data ||
    !locations.data
  )
    return <ReceptionistError onRetry={refresh} />;
  const data = summary.data;
  const state = availability.data;
  const hasPublished = locations.data.some(
    (location) => location.publishedRevision !== null,
  );
  const unhealthy = locations.data.some(
    (location) => location.enabled && location.service.status !== "online",
  );
  return (
    <div className="flex flex-col gap-6">
      {!state.enabled ? (
        <Card>
          <CardHeader>
            <CardTitle>
              {hasPublished
                ? "Your receptionist is paused"
                : "Set up your practice's receptionist"}
            </CardTitle>
            <CardDescription>
              {hasPublished
                ? "Your saved calls and follow-ups are still available. Review your settings before turning answering back on."
                : "Start with approved practice information, verify a test call, and activate answering when your team is ready."}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col items-start gap-4">
            {!hasPublished ? (
              <ol className="grid w-full gap-3 text-sm sm:grid-cols-3">
                {[
                  "Add hours, FAQs, and staff handoff",
                  "Make and review a test call",
                  "Activate your approved receptionist",
                ].map((step, index) => (
                  <li
                    key={step}
                    className="flex items-start gap-2 rounded-md bg-muted p-3"
                  >
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-background text-xs font-semibold">
                      {index + 1}
                    </span>
                    <span>{step}</span>
                  </li>
                ))}
              </ol>
            ) : null}
            {state.canManage ? (
              <Button asChild>
                <Link href="/receptionist?tab=settings">
                  <Settings2 className="mr-2 size-4" aria-hidden="true" />
                  {hasPublished
                    ? "Review setup & settings"
                    : "Set up receptionist"}
                </Link>
              </Button>
            ) : (
              <p className="text-sm text-muted-foreground">
                A practice administrator can complete setup and activate
                answering.
              </p>
            )}
          </CardContent>
        </Card>
      ) : null}
      {state.message || unhealthy ? (
        <div
          className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-950 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
          role="status"
        >
          <TriangleAlert
            className="mt-0.5 size-5 shrink-0"
            aria-hidden="true"
          />
          <div>
            <p className="font-medium">
              {state.message
                ? "Receptionist setup needs attention"
                : "A phone service needs attention"}
            </p>
            <p className="mt-1 text-sm">
              {state.message ||
                "Answering is enabled at a location whose phone service has not reported a recent healthy connection. Ask your hosting administrator to check the connection."}
            </p>
            <p className="mt-2 text-sm">
              Keep your carrier's staff or voicemail fallback active for calls
              the receptionist cannot accept.
            </p>
          </div>
        </div>
      ) : null}
      <section
        className="flex flex-col gap-3"
        aria-labelledby="receptionist-work-heading"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2
              id="receptionist-work-heading"
              className="font-heading text-lg font-semibold"
            >
              Your team's next steps
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Live caller requests waiting for staff follow-up.
            </p>
          </div>
          <Button asChild variant="outline">
            <Link href="/receptionist?tab=calls">
              Open calls &amp; messages
              <ArrowRight className="ml-2 size-4" aria-hidden="true" />
            </Link>
          </Button>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {[
            {
              title: "Needs review",
              value: data.needsReview,
              description: "Open follow-ups",
              icon: Inbox,
            },
            {
              title: "Appointment requests",
              value: data.appointmentRequests,
              description: "Not yet confirmed by staff",
              icon: CalendarDays,
            },
            {
              title: "Needs attention",
              value: data.needsAttention,
              description: "Interrupted calls or uncertain handoffs",
              icon: TriangleAlert,
            },
            {
              title: "Calls in progress",
              value: data.activeCalls,
              description: "Includes test calls and recovery",
              icon: PhoneCall,
            },
          ].map(({ title, value, description, icon: Icon }) => (
            <Card key={title}>
              <CardContent className="flex flex-col gap-2 p-4">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-medium">{title}</p>
                  <Icon
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </div>
                <p className="text-3xl font-semibold tabular-nums">{value}</p>
                <p className="text-xs text-muted-foreground">{description}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      </section>
      <section
        className="flex flex-col gap-3"
        aria-labelledby="receptionist-locations-heading"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2
            id="receptionist-locations-heading"
            className="font-heading text-lg font-semibold"
          >
            Practice locations
          </h2>
          <Button
            variant="ghost"
            size="sm"
            disabled={
              summary.isFetching ||
              locations.isFetching ||
              availability.isFetching
            }
            onClick={refresh}
          >
            <RefreshCw className="mr-2 size-4" aria-hidden="true" />
            Refresh status
          </Button>
        </div>
        {locations.data.length ? (
          <div className="grid gap-4 md:grid-cols-2">
            {locations.data.map((location) => (
              <Card key={location.id}>
                <CardHeader>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <CardTitle className="flex items-center gap-2 text-base">
                      <MapPin
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      {location.name}
                    </CardTitle>
                    <Badge
                      variant={
                        location.needsRetest
                          ? "warning"
                          : location.enabled
                            ? "default"
                            : "secondary"
                      }
                    >
                      {location.needsRetest
                        ? "Retest required"
                        : location.enabled
                          ? "Answering enabled"
                          : location.publishedRevision
                            ? "Paused"
                            : "Not activated"}
                    </Badge>
                  </div>
                  <CardDescription className="break-words">
                    {location.phoneNumbers.join(" · ") ||
                      "No phone number connected"}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant={
                        location.service.status === "online"
                          ? "success"
                          : location.service.status === "offline"
                            ? "warning"
                            : "outline"
                      }
                    >
                      {location.service.status === "online"
                        ? "Service online"
                        : location.service.status === "offline"
                          ? "Service offline"
                          : "Service not connected"}
                    </Badge>
                    {location.hasUnpublishedChanges &&
                    location.publishedRevision ? (
                      <Badge variant="outline">Unpublished changes</Badge>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {location.service.lastSeenAt
                      ? `Last service update: ${callDateLabel(location.service.lastSeenAt)}`
                      : "No service update received yet."}
                  </p>
                  {location.enabled && location.hasUnpublishedChanges ? (
                    <p className="text-xs text-muted-foreground">
                      Calls use your published answers until the new draft is
                      tested and published.
                    </p>
                  ) : null}
                </CardContent>
              </Card>
            ))}
          </div>
        ) : (
          <EmptyState
            icon={MapPin}
            title="No practice locations yet"
            description="Add a location to connect its phone number and practice information."
            action={
              state.canManage
                ? {
                    label: "Open practice settings",
                    onClick: () => window.location.assign("/settings"),
                  }
                : undefined
            }
          />
        )}
        <p className="text-xs text-muted-foreground">
          Service status reflects recent connection checks. Use a reviewed test
          call to verify what callers actually hear.
        </p>
      </section>
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle>This month's voice usage</CardTitle>
              <CardDescription className="mt-2">
                {monthLabel(data.usage.periodMonth)} · UTC calendar month ·{" "}
                {data.totalCalls} {data.totalCalls === 1 ? "call" : "calls"},
                including {data.testCalls}{" "}
                {data.testCalls === 1 ? "test" : "tests"}
              </CardDescription>
            </div>
            <Button asChild variant="outline" size="sm">
              <Link href="/receptionist?tab=usage">
                View usage
                <ArrowRight className="ml-2 size-4" aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Allowance usage={data.usage} mode={state.mode} />
          <p className="text-xs text-muted-foreground">
            Includes test calls. An interrupted call may count its reserved
            maximum when exact duration cannot be confirmed. This record is
            separate from your existing AI action allowance.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

export function ReceptionistUsage() {
  const summary = trpc.receptionist.summary.useQuery(undefined, {
    retry: false,
    refetchInterval: 15000,
  });
  const availability = trpc.receptionist.availability.useQuery(undefined, {
    retry: false,
    refetchInterval: 30000,
  });
  const refresh = () => {
    void Promise.all([summary.refetch(), availability.refetch()]);
  };
  if (summary.isLoading || availability.isLoading)
    return <ReceptionistLoading>Loading voice usage…</ReceptionistLoading>;
  if (
    summary.error ||
    availability.error ||
    !summary.data ||
    !availability.data
  )
    return <ReceptionistError onRetry={refresh} />;
  const data = summary.data;
  const mode = availability.data.mode;
  const maxDaily = Math.max(1, ...data.usage.daily.map((day) => day.seconds));
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-heading text-lg font-semibold">Voice usage</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {monthLabel(data.usage.periodMonth)} · All locations · UTC calendar
            month
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={refresh}
          disabled={summary.isFetching || availability.isFetching}
        >
          <RefreshCw className="mr-2 size-4" aria-hidden="true" />
          Refresh usage
        </Button>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>
            {mode === "hosted"
              ? "Your monthly voice allowance"
              : "Call time on your provider account"}
          </CardTitle>
          <CardDescription>
            {data.totalCalls} {data.totalCalls === 1 ? "call" : "calls"} this
            month, including {data.testCalls}{" "}
            {data.testCalls === 1 ? "test call" : "test calls"}.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Allowance usage={data.usage} mode={mode} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>How call time is counted</CardTitle>
          <CardDescription>
            These records manage call capacity. They are not an invoice from
            your voice provider or phone carrier.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="flex flex-col gap-3 text-sm leading-relaxed">
            <li>
              <strong>Counted time</strong> includes completed live calls and
              test calls. When an interruption leaves duration unverified, the
              full reserved maximum may be counted conservatively.
            </li>
            <li>
              <strong>Reserved time</strong> holds each active call's maximum
              duration until it ends or recovery confirms its outcome. Calls
              crossing a month boundary keep their reservation.
            </li>
            <li>
              <strong>Monthly period</strong> follows UTC. Daily totals below
              group counted time by the UTC date a call started. Dates without
              calls are omitted.
            </li>
            <li>
              <strong>When answering is unavailable,</strong> your carrier must
              route callers to staff or voicemail. OpenVPM does not configure
              that fallback for you.
            </li>
            <li>
              <strong>Billing</strong> stays separate from your existing AI
              action allowance. No voice overage charges are enabled
              {mode === "self_hosted"
                ? "; your provider and carrier can still charge under your own accounts"
                : ""}
              .
            </li>
          </ul>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Daily call activity</CardTitle>
          <CardDescription>
            All live and test calls in {monthLabel(data.usage.periodMonth)}.
            Time is counted duration, not provider token cost.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {data.usage.daily.length ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-72 text-sm">
                <caption className="sr-only">
                  Daily receptionist call activity in UTC, including test calls
                </caption>
                <thead>
                  <tr className="border-b border-border text-left">
                    <th scope="col" className="pb-3 pr-3 font-medium">
                      Date (UTC)
                    </th>
                    <th
                      scope="col"
                      className="pb-3 pr-3 text-right font-medium"
                    >
                      Calls
                    </th>
                    <th scope="col" className="pb-3 text-right font-medium">
                      Counted time
                    </th>
                    <th
                      scope="col"
                      className="hidden w-1/3 pb-3 pl-5 font-medium sm:table-cell"
                    >
                      <span className="sr-only">Relative daily duration</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.usage.daily.map((day) => (
                    <tr
                      key={day.date}
                      className="border-b border-border last:border-0"
                    >
                      <th
                        scope="row"
                        className="py-3 pr-3 text-left font-normal"
                      >
                        {new Intl.DateTimeFormat(undefined, {
                          month: "short",
                          day: "numeric",
                          timeZone: "UTC",
                        }).format(new Date(`${day.date}T00:00:00Z`))}
                      </th>
                      <td className="py-3 pr-3 text-right tabular-nums">
                        {day.calls}
                      </td>
                      <td className="py-3 text-right tabular-nums">
                        {durationLabel(day.seconds)}
                      </td>
                      <td
                        className="hidden py-3 pl-5 sm:table-cell"
                        aria-hidden="true"
                      >
                        <div className="h-2 overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-primary"
                            style={{
                              width: `${(day.seconds / maxDaily) * 100}%`,
                            }}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              icon={Clock3}
              title="No calls this month"
              description="Daily activity will appear here after a test call or live call is received."
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
}
