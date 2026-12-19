"use client";

import { useState } from "react";
import {
  ShieldAlert,
  Building2,
  DollarSign,
  Clock,
  CheckCircle,
  AlertTriangle,
  TrendingUp,
  MessageSquare,
  RefreshCw,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import { EmptyState } from "@/components/common/empty-state";
import { PageLoading } from "@/components/common/loading";
import { SmsRecoveryConsole } from "@/components/admin/sms-recovery-console";
import { ClinicPilotConsole } from "@/components/admin/clinic-pilot-console";
import { PlatformActivityPanel } from "@/components/admin/platform-activity-panel";
import { SelfHostedInstancesPanel } from "@/components/admin/self-hosted-instances-panel";
import { UsageBillingPanel } from "@/components/admin/usage-billing-panel";
import { BUILD_SCENE_LABELS } from "@/lib/build/catalog";
import { DEMO_DISCLOSURE_FOLLOWUP_V2 } from "@/lib/growth/demo-disclosure";

const EMPTY_UUID = "00000000-0000-4000-8000-000000000000";
const MESSAGING_HISTORY_LIMIT = 50;

const TELNYX_ACCESS_MESSAGES = {
  connected: "Connected. This key can read the Telnyx phone number inventory.",
  missing_key: "Set TELNYX_API_KEY on this deployment, then check again.",
  invalid_key: "Telnyx rejected this API key. Check that it is active.",
  permission_denied:
    "Telnyx denied access to the phone number inventory. Check the key’s permissions.",
  rate_limited: "Telnyx rate-limited the request. Try again later.",
  provider_error: "Telnyx returned an unexpected response. Try again later.",
  unreachable: "The connection to Telnyx failed or timed out. Try again.",
};

function formatUsd(n: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(n);
}

function formatDate(d: Date | string | null, timeZone?: string | null) {
  if (!d) return "—";
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return "—";
  const options: Intl.DateTimeFormatOptions = {
    timeZone: timeZone?.trim() || "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  };
  try {
    return date.toLocaleDateString("en-US", options);
  } catch {
    return date.toLocaleDateString("en-US", { ...options, timeZone: "UTC" });
  }
}

function formatPct(rate: number) {
  return `${Math.round(rate * 100)}%`;
}

function formatAgeMinutes(minutes: number | null) {
  if (minutes === null) return "Current state";
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))}m`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / (24 * 60))}d`;
}

function formatDateTime(value: Date | string | null) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

const statusStyles: Record<string, string> = {
  active: "bg-green-100 text-green-700",
  trialing: "bg-blue-100 text-blue-700",
  past_due: "bg-red-100 text-red-700",
  canceled: "bg-gray-100 text-gray-500",
  none: "bg-gray-100 text-gray-500",
};

const recoveryTrialStyles: Record<string, string> = {
  active: "bg-green-100 text-green-700",
  ending_soon: "bg-amber-100 text-amber-800",
  expired: "bg-red-100 text-red-700",
  no_trial: "bg-gray-100 text-gray-600",
};

const leadTierStyles: Record<string, string> = {
  hot: "bg-red-100 text-red-700",
  warm: "bg-amber-100 text-amber-800",
  nurture: "bg-gray-100 text-gray-600",
  self_host: "bg-indigo-100 text-indigo-700",
  customer: "bg-green-100 text-green-700",
};

function recoveryLabel(value: string) {
  return value.replaceAll("_", " ");
}

export default function AdminPage() {
  const utils = trpc.useUtils();
  const [messagingHistorySelection, setMessagingHistorySelection] = useState<{
    practiceId: string;
    practiceName: string;
  } | null>(null);
  const { data, isLoading, error, refetch } = trpc.admin.overview.useQuery(
    undefined,
    {
      retry: false,
    },
  );
  const { data: funnel, error: funnelError } =
    trpc.admin.activationFunnel.useQuery({ days: 30 }, { retry: false });
  const { data: recoveryQueue, error: recoveryError } =
    trpc.admin.activationRecovery.useQuery(undefined, { retry: false });
  const { data: demoLeads, error: demoLeadsError } =
    trpc.admin.demoLeads.useQuery(undefined, { retry: false });
  const { data: nps } = trpc.admin.nps.useQuery(undefined, { retry: false });
  const { data: buildFunnel } = trpc.admin.buildFunnel.useQuery(undefined, {
    retry: false,
  });
  const { data: previewExperiment } = trpc.admin.previewExperiment.useQuery(
    undefined,
    { retry: false },
  );
  const setDemoLeadPaused = trpc.admin.setDemoLeadPaused.useMutation({
    onSuccess: () => utils.admin.demoLeads.invalidate(),
  });
  const { data: journey, error: journeyError } =
    trpc.admin.journeyFunnel.useQuery({ days: 30 }, { retry: false });
  const { data: messagingQueue, error: messagingQueueError } =
    trpc.admin.messagingRegistrationQueue.useQuery(undefined, { retry: false });
  const {
    data: messagingHistory,
    error: messagingHistoryError,
    isFetching: messagingHistoryFetching,
  } = trpc.admin.messagingRegistrationHistory.useQuery(
    {
      practiceId: messagingHistorySelection?.practiceId ?? EMPTY_UUID,
      limit: MESSAGING_HISTORY_LIMIT,
    },
    { enabled: Boolean(messagingHistorySelection), retry: false },
  );
  const { data: smsOperations, error: smsOperationsError } =
    trpc.admin.smsOperationsHealth.useQuery(undefined, { retry: false });
  const { data: smsConfiguration, error: smsConfigurationError } =
    trpc.admin.hostedSmsConfiguration.useQuery(undefined, { retry: false });
  const telnyxAccess = trpc.admin.checkTelnyxAccountAccess.useQuery(undefined, {
    enabled: false,
    retry: false,
    gcTime: 0,
  });
  const telnyxAccessMessage = telnyxAccess.isError
    ? "OpenVPM could not run the connection check. Try again."
    : telnyxAccess.data && TELNYX_ACCESS_MESSAGES[telnyxAccess.data];
  const [extendTrialError, setExtendTrialError] = useState<string | null>(null);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);
  const [messagingError, setMessagingError] = useState<string | null>(null);
  const extendTrial = trpc.admin.extendTrial.useMutation({
    onSuccess: () => {
      setExtendTrialError(null);
      utils.admin.overview.invalidate();
    },
    onError: (err) => setExtendTrialError(err.message),
  });
  const setAnalyticsExcluded = trpc.admin.setAnalyticsExcluded.useMutation({
    onSuccess: () => {
      setAnalyticsError(null);
      utils.admin.overview.invalidate();
      utils.admin.activationFunnel.invalidate();
      utils.admin.activationRecovery.invalidate();
    },
    onError: (err) => setAnalyticsError(err.message),
  });
  const refreshMessagingQueue = () =>
    utils.admin.messagingRegistrationQueue.invalidate();
  const submitMessagingBrand = trpc.admin.submitMessagingBrand.useMutation({
    onSuccess: () => {
      setMessagingError(null);
      refreshMessagingQueue();
    },
    onError: (err) => setMessagingError(err.message),
  });
  const submitMessagingCampaign =
    trpc.admin.submitMessagingCampaign.useMutation({
      onSuccess: () => {
        setMessagingError(null);
        refreshMessagingQueue();
      },
      onError: (err) => setMessagingError(err.message),
    });
  const assignMessagingNumbers = trpc.admin.assignMessagingNumbers.useMutation({
    onSuccess: () => {
      setMessagingError(null);
      refreshMessagingQueue();
    },
    onError: (err) => setMessagingError(err.message),
  });
  const inspectMessagingProfile =
    trpc.admin.inspectMessagingProfile.useMutation({
      onSuccess: (result) => {
        setMessagingError(
          result.blockers.length > 0
            ? `Provider profile is not ready: ${result.blockers.join("; ")}.`
            : null,
        );
        refreshMessagingQueue();
      },
      onError: (err) => setMessagingError(err.message),
    });
  const setMessagingProfileEnabled =
    trpc.admin.setMessagingProfileEnabled.useMutation({
      onSuccess: () => {
        setMessagingError(null);
        refreshMessagingQueue();
      },
      onError: (err) => setMessagingError(err.message),
    });
  const attachMessagingProviderIds =
    trpc.admin.attachMessagingProviderIds.useMutation({
      onSuccess: () => {
        setMessagingError(null);
        refreshMessagingQueue();
      },
      onError: (err) => setMessagingError(err.message),
    });
  const clearStaleMessagingSubmissionLock =
    trpc.admin.clearStaleMessagingSubmissionLock.useMutation({
      onSuccess: () => {
        setMessagingError(null);
        refreshMessagingQueue();
      },
      onError: (err) => setMessagingError(err.message),
    });
  const reconcileMessagingRegistration =
    trpc.admin.reconcileMessagingRegistration.useMutation({
      onSuccess: () => {
        setMessagingError(null);
        refreshMessagingQueue();
      },
      onError: (err) => setMessagingError(err.message),
    });

  if (error?.data?.code === "FORBIDDEN") {
    return (
      <div className="flex flex-col items-center justify-center py-24 text-center">
        <ShieldAlert className="h-12 w-12 text-muted-foreground mb-4" />
        <h2 className="font-heading text-xl font-semibold">Access Denied</h2>
        <p className="text-sm text-muted-foreground mt-1">
          This area is for OpenVPM platform operators only.
        </p>
      </div>
    );
  }

  if (error) {
    return (
      <EmptyState
        icon={AlertTriangle}
        title="Unable to load platform admin"
        description={error.message}
        action={{ label: "Retry", onClick: () => refetch() }}
        className="border-destructive/30 bg-destructive/5"
      />
    );
  }

  if (isLoading) return <PageLoading className="py-24" />;

  if (!data) {
    return (
      <EmptyState
        icon={AlertTriangle}
        title="Unable to load platform admin"
        description="The admin overview finished without returning data. Try loading it again."
        action={{ label: "Retry", onClick: () => refetch() }}
        className="border-destructive/30 bg-destructive/5"
      />
    );
  }

  const kpis = [
    {
      label: "Practices",
      value: String(data.totals.practices),
      icon: Building2,
    },
    {
      label: "Est. MRR",
      value: formatUsd(data.totals.estimatedMrr),
      icon: DollarSign,
    },
    {
      label: "Active trials",
      value: String(data.totals.activeTrials),
      icon: Clock,
    },
    { label: "Active", value: String(data.totals.active), icon: CheckCircle },
    {
      label: "Past due",
      value: String(data.totals.pastDue),
      icon: AlertTriangle,
    },
  ];

  return (
    <div>
      <div>
        <h2 className="font-heading text-xl font-semibold">Platform Admin</h2>
        <p className="text-sm text-muted-foreground">
          Cross-tenant operations overview
        </p>
      </div>

      {/* KPIs */}
      <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {kpis.map((k) => {
          const Icon = k.icon;
          return (
            <div
              key={k.label}
              className="rounded-lg border border-border bg-card p-5"
            >
              <div className="flex items-center gap-2 text-muted-foreground">
                <Icon className="h-4 w-4" />
                <span className="text-sm">{k.label}</span>
              </div>
              <p className="mt-2 font-heading text-2xl font-bold">{k.value}</p>
            </div>
          );
        })}
      </div>

      <PlatformActivityPanel />
      <SelfHostedInstancesPanel />
      <UsageBillingPanel />

      <ClinicPilotConsole practices={data.practices} />

      {/* SMS operations health */}
      <div className="mt-6 rounded-lg border border-border bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-muted-foreground">
              <MessageSquare className="h-4 w-4" />
              <span className="text-sm">SMS operations health</span>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Read-only carrier, provider-profile, provider-event, send-attempt,
              and delivery evidence. This monitor never enables sending or
              changes provider state.
            </p>
          </div>
          {smsOperations ? (
            <span
              className={`rounded-full px-2.5 py-1 text-xs font-semibold capitalize ${
                smsOperations.status === "critical"
                  ? "bg-red-100 text-red-800"
                  : smsOperations.status === "attention"
                    ? "bg-amber-100 text-amber-800"
                    : "bg-green-100 text-green-800"
              }`}
            >
              {smsOperations.status}
            </span>
          ) : null}
        </div>
        {smsConfiguration ? (
          <div className="mt-4 rounded-md border border-border bg-muted/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium">Hosted SMS configuration</p>
              <span className="text-xs text-muted-foreground">
                {smsConfiguration.rolloutIntended
                  ? smsConfiguration.providerIsTelnyx &&
                    smsConfiguration.apiKeyShapeValid &&
                    smsConfiguration.webhookPublicKeyShapeValid &&
                    smsConfiguration.registrationEncryptionKeyShapeValid &&
                    smsConfiguration.provisioningScopeExact &&
                    smsConfiguration.sendingScopeExact &&
                    smsConfiguration.staffPilotHandsetsConfigured !== false &&
                    smsConfiguration.inboundEnabled
                    ? "Rollout configured"
                    : "Needs attention"
                  : "Safely deferred"}
              </span>
            </div>
            <div className="mt-2 grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
              {[
                ["Telnyx provider", smsConfiguration.providerIsTelnyx],
                ["API key shape", smsConfiguration.apiKeyShapeValid],
                [
                  "Webhook key shape",
                  smsConfiguration.webhookPublicKeyShapeValid,
                ],
                [
                  "Registration key shape",
                  smsConfiguration.registrationEncryptionKeyShapeValid,
                ],
                [
                  "Provisioning scope exact",
                  smsConfiguration.provisioningScopeExact,
                ],
                ["Sending scope exact", smsConfiguration.sendingScopeExact],
                ["Inbound gate enabled", smsConfiguration.inboundEnabled],
                ...(smsConfiguration.staffPilotHandsetsConfigured === null
                  ? []
                  : [
                      [
                        "Staff pilot handset roster",
                        smsConfiguration.staffPilotHandsetsConfigured,
                      ],
                    ]),
              ].map(([label, valid]) => (
                <div
                  key={String(label)}
                  className="flex items-center justify-between rounded border border-border bg-background px-2 py-1.5"
                >
                  <span>{label}</span>
                  <span
                    className={
                      valid
                        ? "font-medium text-green-700"
                        : "font-medium text-red-700"
                    }
                  >
                    {valid ? "Valid" : "Fix"}
                  </span>
                </div>
              ))}
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Provisioning {smsConfiguration.provisioningEnabled ? "on" : "off"}
              {" · "}sending {smsConfiguration.sendingEnabled ? "on" : "off"}
              {" · "}scopes {smsConfiguration.provisioningPracticeScopeCount}/
              {smsConfiguration.sendingPracticeScopeCount}/
              {smsConfiguration.sendingLocationScopeCount} (provisioning /
              sending practice / sending location). No secret values are shown.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                disabled={telnyxAccess.isFetching}
                onClick={() => void telnyxAccess.refetch()}
              >
                {telnyxAccess.isFetching
                  ? "Checking Telnyx…"
                  : "Check Telnyx connection"}
              </button>
              <span role="status" className="text-xs text-muted-foreground">
                {telnyxAccess.isFetching ? "" : telnyxAccessMessage}
              </span>
            </div>
          </div>
        ) : smsConfigurationError ? (
          <p className="mt-3 text-sm text-red-700">
            Could not load hosted SMS configuration diagnostics.
          </p>
        ) : null}
        {smsOperations ? (
          <>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              {[
                ["Critical", smsOperations.counts.critical, "text-red-700"],
                ["Attention", smsOperations.counts.attention, "text-amber-700"],
                [
                  "Send exceptions",
                  smsOperations.counts.sendAttempts,
                  "text-foreground",
                ],
                [
                  "Delivery exceptions",
                  smsOperations.counts.deliveryEvents +
                    smsOperations.counts.staleWithoutFinal,
                  "text-foreground",
                ],
                [
                  "Provider events",
                  smsOperations.counts.providerEvents,
                  smsOperations.counts.providerEventsQuarantined > 0 ||
                  smsOperations.counts.providerEventConflicts > 0
                    ? "text-red-700"
                    : "text-foreground",
                ],
              ].map(([label, value, tone]) => (
                <div
                  key={String(label)}
                  className="rounded-md border border-border p-3"
                >
                  <p className="text-xs text-muted-foreground">{label}</p>
                  <p
                    className={`mt-1 text-xl font-semibold tabular-nums ${tone}`}
                  >
                    {value}
                  </p>
                </div>
              ))}
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              Carrier {smsOperations.counts.carrier} · Profile{" "}
              {smsOperations.counts.profile} · Provider audit failures{" "}
              {smsOperations.counts.providerAuditFailures} · Generated{" "}
              {new Date(smsOperations.generatedAt).toLocaleString()}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Provider events: {smsOperations.counts.providerEventsPending}{" "}
              pending · {smsOperations.counts.providerEventsRetry} retry ·{" "}
              {smsOperations.counts.providerEventsBlockedRecovery}{" "}
              recovery-blocked ·{" "}
              {smsOperations.counts.providerEventsQuarantined} quarantined ·{" "}
              {smsOperations.counts.providerEventConflicts} identity conflicts ·{" "}
              {smsOperations.counts.providerEventsStale} stale
            </p>
            {smsOperations.items.length > 0 ? (
              <div className="mt-4 overflow-x-auto rounded-md border border-border">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border bg-muted/30 text-left text-muted-foreground">
                      <th className="px-3 py-2 font-medium">Priority</th>
                      <th className="px-3 py-2 font-medium">
                        Clinic / location
                      </th>
                      <th className="px-3 py-2 font-medium">Category</th>
                      <th className="px-3 py-2 font-medium">Age</th>
                      <th className="px-3 py-2 font-medium">Reason</th>
                      <th className="px-3 py-2 font-medium">Next action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {smsOperations.items.map((item, index) => (
                      <tr
                        key={`${item.severity}-${item.category}-${item.practiceName}-${item.locationName ?? "practice"}-${index}`}
                        className="align-top"
                      >
                        <td className="px-3 py-2">
                          <span
                            className={`rounded-full px-2 py-0.5 text-xs font-semibold uppercase ${
                              item.severity === "p0"
                                ? "bg-red-100 text-red-800"
                                : "bg-amber-100 text-amber-800"
                            }`}
                          >
                            {item.severity}
                          </span>
                        </td>
                        <td className="px-3 py-2">
                          <p className="font-medium">{item.practiceName}</p>
                          <p className="text-xs text-muted-foreground">
                            {item.locationName ?? "Practice-wide"}
                          </p>
                        </td>
                        <td className="px-3 py-2 capitalize text-muted-foreground">
                          {item.category.replaceAll("_", " ")}
                        </td>
                        <td className="px-3 py-2 tabular-nums text-muted-foreground">
                          {formatAgeMinutes(item.ageMinutes)}
                        </td>
                        <td className="px-3 py-2">{item.reason}</td>
                        <td className="px-3 py-2 font-medium">
                          {item.nextAction}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="mt-4 rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-900">
                No SMS operational exceptions need attention.
              </div>
            )}
            {smsOperations.truncated ? (
              <p className="mt-2 text-xs font-medium text-amber-700">
                Results are bounded. Resolve the oldest items, then refresh for
                the remaining queue.
              </p>
            ) : null}
          </>
        ) : (
          <p className="mt-3 text-sm text-muted-foreground">
            {smsOperationsError
              ? "Could not load SMS operations health."
              : "Loading SMS operations health…"}
          </p>
        )}
      </div>

      <SmsRecoveryConsole />

      {/* Activation recovery queue */}
      <div className="mt-6 rounded-lg border border-border bg-card p-5">
        <div className="flex items-center gap-2 text-muted-foreground">
          <TrendingUp className="h-4 w-4" />
          <span className="text-sm">Clinic activation recovery</span>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          Ranked by the next operator action, then by lead score, then by days
          since a real clinic milestone. Lead score is fit (clinic type and
          goal) plus intent (what they did); hover a score for its reasons.
          Internal/test workspaces and sample data are excluded.
        </p>
        {recoveryQueue ? (
          <div className="mt-4 overflow-x-auto rounded-md border border-border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/30 text-left text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Rank</th>
                  <th className="px-3 py-2 font-medium">Clinic contact</th>
                  <th className="px-3 py-2 font-medium">Lead</th>
                  <th className="px-3 py-2 font-medium">Trial</th>
                  <th className="px-3 py-2 font-medium">Setup</th>
                  <th className="px-3 py-2 font-medium">Real activity</th>
                  <th className="px-3 py-2 font-medium">Stage</th>
                  <th className="px-3 py-2 font-medium">Next action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {recoveryQueue.map((clinic) => (
                  <tr
                    key={clinic.practiceId}
                    className="align-top hover:bg-muted/20"
                  >
                    <td className="px-3 py-2 font-medium tabular-nums">
                      {clinic.queueRank}
                    </td>
                    <td className="px-3 py-2">
                      <p className="font-medium">{clinic.practiceName}</p>
                      {clinic.verifiedAdminEmail &&
                      clinic.verifiedAdminEmailAt ? (
                        <a
                          href={`mailto:${clinic.verifiedAdminEmail}`}
                          className="mt-0.5 block text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                        >
                          {clinic.verifiedAdminName
                            ? `${clinic.verifiedAdminName} · `
                            : ""}
                          {clinic.verifiedAdminEmail}
                        </a>
                      ) : (
                        <p className="mt-0.5 text-xs font-medium text-amber-700">
                          No verified admin contact
                        </p>
                      )}
                    </td>
                    <td
                      className="px-3 py-2"
                      title={clinic.lead.reasons.join("\n")}
                    >
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-medium capitalize ${
                          leadTierStyles[clinic.lead.tier] ??
                          leadTierStyles.nurture
                        }`}
                      >
                        {recoveryLabel(clinic.lead.tier)}
                      </span>
                      <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                        {clinic.lead.total} · fit {clinic.lead.fit} · intent{" "}
                        {clinic.lead.intent}
                      </p>
                      {clinic.lead.reasons[0] ? (
                        <p className="mt-0.5 max-w-[14rem] text-xs text-muted-foreground">
                          {clinic.lead.reasons[0]}
                        </p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2">
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-medium capitalize ${
                          recoveryTrialStyles[clinic.trialState] ??
                          recoveryTrialStyles.no_trial
                        }`}
                      >
                        {recoveryLabel(clinic.trialState)}
                      </span>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {clinic.trialEndsAt
                          ? `Ends ${formatDate(clinic.trialEndsAt, clinic.timezone)}`
                          : "No trial end"}
                      </p>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      <p>{clinic.setupStage}</p>
                      {clinic.previewArm ? (
                        <p className="mt-0.5 text-xs">
                          {clinic.previewArm === "preview"
                            ? "Signup: preview before card"
                            : "Signup: card first"}
                        </p>
                      ) : null}
                      {clinic.setupHelpRequestedAt ? (
                        <p className="mt-0.5 text-xs font-medium text-emerald-700">
                          Help requested{" "}
                          {formatDate(
                            clinic.setupHelpRequestedAt,
                            clinic.timezone,
                          )}
                        </p>
                      ) : null}
                      {clinic.stopReason ? (
                        <p className="mt-0.5 max-w-[16rem] text-xs font-medium text-emerald-700">
                          Stopped: {recoveryLabel(clinic.stopReason)}
                          {clinic.stopReasonNote
                            ? ` — “${clinic.stopReasonNote}”`
                            : ""}
                        </p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2">
                      <p className="tabular-nums">
                        {clinic.realClientCount} clients ·{" "}
                        {clinic.realAppointmentCount} visits
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Last{" "}
                        {formatDate(
                          clinic.lastMeaningfulActivityAt,
                          clinic.timezone,
                        )}{" "}
                        · stalled {clinic.stallAgeDays}d
                      </p>
                    </td>
                    <td className="px-3 py-2 capitalize text-muted-foreground">
                      {recoveryLabel(clinic.authoritativeStage)}
                    </td>
                    <td className="px-3 py-2">
                      <p className="font-medium">{clinic.nextAction}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Priority {clinic.nextActionPriority}
                      </p>
                    </td>
                  </tr>
                ))}
                {recoveryQueue.length === 0 ? (
                  <tr>
                    <td
                      colSpan={8}
                      className="px-3 py-6 text-center text-muted-foreground"
                    >
                      No clinic workspaces need activation recovery.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="mt-3 text-sm text-muted-foreground">
            {recoveryError
              ? "Could not load activation recovery."
              : "Loading activation recovery…"}
          </p>
        )}
      </div>

      {/* Build your clinic: where visitors leave */}
      {buildFunnel && buildFunnel.scenes[0]!.reached > 0 ? (
        <div className="mt-6 rounded-lg border border-border bg-card p-5">
          <div className="flex items-center gap-2 text-muted-foreground">
            <TrendingUp className="h-4 w-4" />
            <span className="text-sm">Build your clinic</span>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Visitors who reached each scene in the last 30 days, with the median
            time spent before continuing.
          </p>
          <div className="mt-4 space-y-1.5">
            {buildFunnel.scenes.map((step) => {
              const first = buildFunnel.scenes[0]!.reached || 1;
              const share = Math.round((step.reached / first) * 100);
              return (
                <div
                  key={step.scene}
                  className="grid grid-cols-[110px_1fr_110px] items-center gap-3 text-sm"
                >
                  <span className="text-muted-foreground">
                    {BUILD_SCENE_LABELS[step.scene]}
                  </span>
                  <div className="h-2.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-primary"
                      style={{ width: `${share}%` }}
                    />
                  </div>
                  <span className="tabular-nums">
                    {step.reached}{" "}
                    <span className="text-xs text-muted-foreground">
                      {share}%
                      {step.medianSeconds != null
                        ? ` · ${step.medianSeconds}s`
                        : ""}
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
          <p className="mt-3 text-sm tabular-nums">
            {buildFunnel.submitted} submitted the card step ·{" "}
            {buildFunnel.addedCard} added a card
          </p>
        </div>
      ) : null}

      {/* Net Promoter Score */}
      {nps && nps.responses > 0 ? (
        <div className="mt-6 rounded-lg border border-border bg-card p-5">
          <div className="flex items-center gap-2 text-muted-foreground">
            <TrendingUp className="h-4 w-4" />
            <span className="text-sm">Net Promoter Score</span>
          </div>
          <div className="mt-3 flex flex-wrap items-baseline gap-x-6 gap-y-1">
            <p className="font-heading text-3xl font-semibold tabular-nums">
              {nps.score}
            </p>
            <p className="text-sm text-muted-foreground tabular-nums">
              {nps.responses} clinic{nps.responses === 1 ? "" : "s"} ·{" "}
              {nps.promoters} promoter{nps.promoters === 1 ? "" : "s"} ·{" "}
              {nps.passives} passive · {nps.detractors} detractor
              {nps.detractors === 1 ? "" : "s"} (latest answer per clinic, 180
              days)
            </p>
          </div>
          <ul className="mt-4 divide-y divide-border rounded-md border border-border text-sm">
            {nps.recent.map((response) => (
              <li key={response.practiceId} className="flex gap-3 px-3 py-2">
                <span
                  className={`w-7 shrink-0 text-center font-semibold tabular-nums ${
                    response.category === "promoter"
                      ? "text-emerald-700"
                      : response.category === "detractor"
                        ? "text-destructive"
                        : "text-muted-foreground"
                  }`}
                >
                  {response.score}
                </span>
                <div className="min-w-0">
                  <p className="font-medium">
                    {response.practiceName}
                    <span className="ml-2 text-xs font-normal text-muted-foreground">
                      {formatDate(response.answeredAt)}
                    </span>
                  </p>
                  {response.comment ? (
                    <p className="mt-0.5 text-muted-foreground">
                      “{response.comment}”
                    </p>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Preview before card experiment */}
      {previewExperiment?.some((arm) => arm.registered > 0) ? (
        <div className="mt-6 rounded-lg border border-border bg-card p-5">
          <div className="flex items-center gap-2 text-muted-foreground">
            <TrendingUp className="h-4 w-4" />
            <span className="text-sm">Preview before card</span>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Card-required signups split between exploring a preview first and
            adding a card first. Card and payment come from Stripe webhooks.
          </p>
          <div className="mt-4 overflow-x-auto rounded-md border border-border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/30 text-left text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Signup</th>
                  <th className="px-3 py-2 font-medium">Registered</th>
                  <th className="px-3 py-2 font-medium">Finished setup</th>
                  <th className="px-3 py-2 font-medium">Added card</th>
                  <th className="px-3 py-2 font-medium">Paying</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border tabular-nums">
                {previewExperiment.map((arm) => (
                  <tr key={arm.arm}>
                    <td className="px-3 py-2 font-medium">
                      {arm.arm === "preview" ? "Preview first" : "Card first"}
                    </td>
                    <td className="px-3 py-2">{arm.registered}</td>
                    {[arm.finishedSetup, arm.addedCard, arm.paying].map(
                      (count, i) => (
                        <td key={i} className="px-3 py-2">
                          {count}
                          <span className="ml-1 text-xs text-muted-foreground">
                            {arm.registered
                              ? `${Math.round((count / arm.registered) * 100)}%`
                              : ""}
                          </span>
                        </td>
                      ),
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {/* Demo leads */}
      <div className="mt-6 rounded-lg border border-border bg-card p-5">
        <div className="flex items-center gap-2 text-muted-foreground">
          <TrendingUp className="h-4 w-4" />
          <span className="text-sm">Demo leads</span>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          People who passed the hosted-demo email gate, most recent first.
          Follow-up stops when they create an account or when you pause them
          here to reply personally.
        </p>
        {demoLeads ? (
          <div className="mt-4 overflow-x-auto rounded-md border border-border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/30 text-left text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Email</th>
                  <th className="px-3 py-2 font-medium">Seen</th>
                  <th className="px-3 py-2 font-medium">Explored</th>
                  <th className="px-3 py-2 font-medium">Follow-up</th>
                  <th className="px-3 py-2 font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {demoLeads.map((lead) => (
                  <tr key={lead.leadId} className="align-top hover:bg-muted/20">
                    <td className="px-3 py-2">
                      <a
                        href={`mailto:${lead.email}`}
                        className="font-medium underline-offset-2 hover:underline"
                      >
                        {lead.email}
                      </a>
                      {lead.registered ? (
                        <p className="mt-0.5 text-xs font-medium text-emerald-700">
                          Created an account
                        </p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">
                      <p>First {formatDate(lead.firstSeenAt)}</p>
                      <p>
                        Last {formatDate(lead.lastSeenAt)} · {lead.seenCount}{" "}
                        visit{lead.seenCount === 1 ? "" : "s"}
                      </p>
                    </td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">
                      <p className="tabular-nums">
                        {lead.toolCount} tool{lead.toolCount === 1 ? "" : "s"}
                      </p>
                      {lead.firstTool ? (
                        <p>First: {recoveryLabel(lead.firstTool)}</p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">
                      <p className="tabular-nums">
                        {lead.emailsSent} sent
                        {lead.lastEmailAt
                          ? ` · last ${formatDate(lead.lastEmailAt)}`
                          : ""}
                      </p>
                      <p>
                        {lead.disclosureVersion === DEMO_DISCLOSURE_FOLLOWUP_V2
                          ? "Getting-started series"
                          : "One feedback email"}
                      </p>
                    </td>
                    <td className="px-3 py-2 text-right">
                      {lead.registered ? null : (
                        <button
                          type="button"
                          disabled={setDemoLeadPaused.isPending}
                          onClick={() =>
                            setDemoLeadPaused.mutate({
                              leadId: lead.leadId,
                              paused: !lead.pausedAt,
                            })
                          }
                          className="rounded-md border border-border px-2 py-1 text-xs font-medium hover:bg-muted/40 disabled:opacity-50"
                        >
                          {lead.pausedAt ? "Resume" : "Pause"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {demoLeads.length === 0 ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="px-3 py-6 text-center text-muted-foreground"
                    >
                      No demo leads yet.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="mt-3 text-sm text-muted-foreground">
            {demoLeadsError
              ? "Could not load demo leads."
              : "Loading demo leads…"}
          </p>
        )}
      </div>

      {/* Messaging carrier operations */}
      <div className="mt-6 rounded-lg border border-border bg-card p-5">
        <div className="flex items-center gap-2 text-muted-foreground">
          <MessageSquare className="h-4 w-4" />
          <span className="text-sm">Messaging carrier registrations</span>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          Brand and campaign submissions incur Telnyx charges and require an
          explicit confirmation. Refresh is read-only. Assignment never enables
          sending.
        </p>
        {messagingError ? (
          <div className="mt-3 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            {messagingError}
          </div>
        ) : null}
        {messagingQueue ? (
          <div className="mt-4 overflow-x-auto rounded-md border border-border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/30 text-left text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Clinic</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Brand</th>
                  <th className="px-3 py-2 font-medium">Campaign</th>
                  <th className="px-3 py-2 font-medium">Numbers</th>
                  <th className="px-3 py-2 font-medium">Operator action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {messagingQueue.map((registration) => {
                  const busy = Boolean(registration.submissionLockAt);
                  const lockIsStale =
                    registration.submissionLockAt != null &&
                    Date.now() -
                      new Date(registration.submissionLockAt).getTime() >=
                      15 * 60 * 1000;
                  const anyMutationPending =
                    submitMessagingBrand.isPending ||
                    submitMessagingCampaign.isPending ||
                    assignMessagingNumbers.isPending ||
                    inspectMessagingProfile.isPending ||
                    setMessagingProfileEnabled.isPending ||
                    attachMessagingProviderIds.isPending ||
                    clearStaleMessagingSubmissionLock.isPending ||
                    reconcileMessagingRegistration.isPending;
                  return (
                    <tr key={registration.id}>
                      <td className="px-3 py-2">
                        <p className="font-medium">
                          {registration.practiceName}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {registration.programKind === "staff_pilot"
                            ? "Internal staff test accounts · Technology · Account notifications"
                            : "Veterinary clinic · Healthcare · Mixed use"}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {registration.legalName} · EIN ••••
                          {registration.taxIdLast4}
                        </p>
                        {registration.lastError ? (
                          <p className="mt-1 max-w-xs text-xs text-destructive">
                            {registration.lastError}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-3 py-2 capitalize">
                        {registration.status.replace("_", " ")}
                      </td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">
                        {registration.providerBrandStatus ?? "Not submitted"}
                      </td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">
                        {registration.providerCampaignStatus ?? "Not submitted"}
                      </td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">
                        {registration.senders.length === 0
                          ? "No number"
                          : registration.senders
                              .map(
                                (sender) =>
                                  `${
                                    sender.senderLast4
                                      ? `Number ••••${sender.senderLast4}`
                                      : "Number not assigned"
                                  } (${sender.registrationStatus}; ${
                                    sender.providerProfileReady
                                      ? "provider ready"
                                      : "provider not verified"
                                  })${
                                    sender.registrationDetail
                                      ? ` — ${sender.registrationDetail}`
                                      : ""
                                  }`,
                              )
                              .join(", ")}
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            className="rounded border border-border px-2 py-1 text-xs font-medium hover:bg-muted"
                            onClick={() =>
                              setMessagingHistorySelection({
                                practiceId: registration.practiceId,
                                practiceName: registration.practiceName,
                              })
                            }
                          >
                            History
                          </button>
                          {!registration.providerBrandId ? (
                            <button
                              type="button"
                              disabled={busy || anyMutationPending}
                              className="rounded border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                              onClick={() => {
                                if (
                                  window.confirm(
                                    registration.lastError
                                      ? `Retry ${registration.practiceName}'s brand only after confirming in the Telnyx portal that no brand was created. This can incur another non-refundable charge. Continue?`
                                      : `Submit ${registration.practiceName}'s legal brand to Telnyx? This incurs a non-refundable provider charge.`,
                                  )
                                ) {
                                  submitMessagingBrand.mutate({
                                    practiceId: registration.practiceId,
                                    confirmProviderCharges: true,
                                    retryAfterProviderReview: Boolean(
                                      registration.lastError,
                                    ),
                                  });
                                }
                              }}
                            >
                              {registration.lastError
                                ? "Retry reviewed brand"
                                : "Submit brand"}
                            </button>
                          ) : null}
                          {registration.providerBrandId &&
                          !registration.providerCampaignId ? (
                            <button
                              type="button"
                              disabled={busy || anyMutationPending}
                              className="rounded border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                              onClick={() => {
                                if (
                                  window.confirm(
                                    registration.lastError
                                      ? `Retry ${registration.practiceName}'s campaign only after confirming in the Telnyx portal that no matching campaign exists. This can incur another non-refundable charge. Continue?`
                                      : `Submit ${registration.practiceName}'s campaign to Telnyx? This incurs non-refundable provider charges.`,
                                  )
                                ) {
                                  submitMessagingCampaign.mutate({
                                    practiceId: registration.practiceId,
                                    confirmProviderCharges: true,
                                    retryAfterProviderReview: Boolean(
                                      registration.lastError,
                                    ),
                                  });
                                }
                              }}
                            >
                              {registration.lastError
                                ? "Retry reviewed campaign"
                                : "Submit campaign"}
                            </button>
                          ) : null}
                          {registration.providerCampaignId ? (
                            <button
                              type="button"
                              disabled={busy || anyMutationPending}
                              className="rounded border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                              onClick={() => {
                                if (
                                  window.confirm(
                                    `Assign ${registration.practiceName}'s texting numbers to its approved campaign? Sending will remain disabled.`,
                                  )
                                ) {
                                  assignMessagingNumbers.mutate({
                                    practiceId: registration.practiceId,
                                    confirmProviderMutation: true,
                                  });
                                }
                              }}
                            >
                              Assign numbers
                            </button>
                          ) : null}
                          {registration.senders.map((sender) =>
                            sender.messagingProfileId ? (
                              <span
                                key={sender.locationId}
                                className="contents"
                              >
                                <button
                                  type="button"
                                  disabled={anyMutationPending}
                                  className="rounded border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                                  onClick={() =>
                                    inspectMessagingProfile.mutate({
                                      practiceId: registration.practiceId,
                                      locationId: sender.locationId,
                                    })
                                  }
                                >
                                  Inspect profile
                                </button>
                                {!sender.providerProfileReady &&
                                registration.status === "active" &&
                                sender.registrationStatus === "active" ? (
                                  <button
                                    type="button"
                                    disabled={anyMutationPending}
                                    className="rounded border border-green-300 bg-green-50 px-2 py-1 text-xs font-medium text-green-900 hover:bg-green-100 disabled:opacity-50"
                                    onClick={() => {
                                      if (
                                        window.confirm(
                                          `Install ${registration.practiceName}'s exact clinic-branded START, STOP, and HELP rules, then enable its Telnyx profile only after OpenVPM verifies the webhook, US-only destination list, $10 daily cap, active campaign, and assigned number? Clinic sending will remain off.`,
                                        )
                                      ) {
                                        setMessagingProfileEnabled.mutate({
                                          practiceId: registration.practiceId,
                                          locationId: sender.locationId,
                                          enabled: true,
                                          confirmProviderMutation: true,
                                        });
                                      }
                                    }}
                                  >
                                    Enable provider profile
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  disabled={anyMutationPending}
                                  className="rounded border border-destructive/40 px-2 py-1 text-xs font-medium text-destructive hover:bg-destructive/5 disabled:opacity-50"
                                  onClick={() => {
                                    if (
                                      window.confirm(
                                        `Disable ${registration.practiceName}'s Telnyx profile and keep clinic sending off?`,
                                      )
                                    ) {
                                      setMessagingProfileEnabled.mutate({
                                        practiceId: registration.practiceId,
                                        locationId: sender.locationId,
                                        enabled: false,
                                        confirmProviderMutation: true,
                                      });
                                    }
                                  }}
                                >
                                  Disable provider profile
                                </button>
                              </span>
                            ) : null,
                          )}
                          {registration.providerBrandId ? (
                            <button
                              type="button"
                              title="Read current carrier status"
                              disabled={anyMutationPending}
                              className="inline-flex items-center rounded border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                              onClick={() =>
                                reconcileMessagingRegistration.mutate({
                                  practiceId: registration.practiceId,
                                })
                              }
                            >
                              <RefreshCw className="mr-1 h-3 w-3" /> Refresh
                            </button>
                          ) : null}
                          {busy ? (
                            <>
                              <button
                                type="button"
                                disabled={anyMutationPending}
                                className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
                                onClick={() => {
                                  const brandId = window.prompt(
                                    "After reviewing the Telnyx portal, enter the existing brand ID. Cancel if no provider object exists.",
                                  );
                                  if (!brandId) return;
                                  const campaignId = window.prompt(
                                    "Optional: enter the existing campaign ID, or leave blank.",
                                  );
                                  attachMessagingProviderIds.mutate({
                                    practiceId: registration.practiceId,
                                    providerBrandId: brandId.trim(),
                                    providerCampaignId:
                                      campaignId?.trim() || undefined,
                                    confirmProviderPortalReviewed: true,
                                  });
                                }}
                              >
                                Recover provider IDs
                              </button>
                              <button
                                type="button"
                                disabled={!lockIsStale || anyMutationPending}
                                title={
                                  lockIsStale
                                    ? "Use only after confirming no matching object exists in Telnyx"
                                    : "Available after the 15-minute safety window"
                                }
                                className="rounded border border-destructive/40 px-2 py-1 text-xs font-medium text-destructive hover:bg-destructive/5 disabled:opacity-50"
                                onClick={() => {
                                  const providerObject =
                                    registration.providerBrandId
                                      ? "campaign"
                                      : "brand";
                                  if (
                                    window.confirm(
                                      `I reviewed the Telnyx portal and confirmed NO matching ${providerObject} exists. Clear the stale lock and keep all sending disabled?`,
                                    )
                                  ) {
                                    clearStaleMessagingSubmissionLock.mutate({
                                      practiceId: registration.practiceId,
                                      providerObject,
                                      confirmProviderPortalReviewed: true,
                                      confirmNoProviderObjectExists:
                                        "NO_PROVIDER_OBJECT",
                                    });
                                  }
                                }}
                              >
                                No object — clear stale lock
                              </button>
                            </>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {messagingQueue.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-3 py-6 text-center text-muted-foreground"
                    >
                      No clinics have submitted carrier details yet.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="mt-3 text-sm text-muted-foreground">
            {messagingQueueError
              ? "Could not load messaging registrations."
              : "Loading messaging registrations…"}
          </p>
        )}
      </div>

      {/* Messaging carrier history */}
      {messagingHistorySelection ? (
        <div className="mt-4 rounded-lg border border-border bg-card p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-sm font-semibold">Carrier lifecycle history</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {messagingHistorySelection.practiceName} · newest first · at
                most {MESSAGING_HISTORY_LIMIT} redacted operational events
              </p>
            </div>
            <button
              type="button"
              className="rounded border border-border px-2 py-1 text-xs font-medium hover:bg-muted"
              onClick={() => setMessagingHistorySelection(null)}
            >
              Close history
            </button>
          </div>
          {messagingHistoryError ? (
            <p className="mt-3 text-sm text-destructive">
              Could not load carrier lifecycle history.
            </p>
          ) : messagingHistory ? (
            <>
              <div className="mt-4 overflow-x-auto rounded-md border border-border">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted/30 text-left text-muted-foreground">
                      <th className="px-3 py-2 font-medium">Recorded</th>
                      <th className="px-3 py-2 font-medium">Lifecycle event</th>
                      <th className="px-3 py-2 font-medium">Status</th>
                      <th className="px-3 py-2 font-medium">
                        Operational evidence
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {messagingHistory.events.map((event) => (
                      <tr key={event.id} className="align-top">
                        <td className="px-3 py-2">
                          {formatDateTime(event.createdAt)}
                        </td>
                        <td className="px-3 py-2 capitalize">
                          <p>{recoveryLabel(event.eventType)}</p>
                          <p className="mt-1 text-muted-foreground">
                            {recoveryLabel(event.operation)} · {event.provider}
                          </p>
                        </td>
                        <td className="px-3 py-2 capitalize">
                          <p>
                            {recoveryLabel(
                              event.statusBefore ?? "not recorded",
                            )}{" "}
                            →{" "}
                            {recoveryLabel(event.statusAfter ?? "not recorded")}
                          </p>
                          <p className="mt-1 text-muted-foreground">
                            Brand {event.providerBrandStatus ?? "—"} · campaign{" "}
                            {event.providerCampaignStatus ?? "—"}
                          </p>
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px]">
                          <p className="break-all">event {event.id}</p>
                          <p className="mt-1 break-all text-muted-foreground">
                            operation {event.operationId}
                          </p>
                          <p className="mt-1 break-all text-muted-foreground">
                            registration {event.registrationId} · location{" "}
                            {event.locationId ?? "—"}
                          </p>
                          <p className="mt-1 capitalize text-muted-foreground">
                            reason {recoveryLabel(event.reasonCode)}
                          </p>
                          <p className="mt-1 text-muted-foreground">
                            actor {event.actorLabel}
                          </p>
                        </td>
                      </tr>
                    ))}
                    {messagingHistory.events.length === 0 ? (
                      <tr>
                        <td
                          colSpan={4}
                          className="px-3 py-6 text-center text-muted-foreground"
                        >
                          No carrier lifecycle evidence has been recorded.
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
              {messagingHistory.truncated ? (
                <p className="mt-2 text-xs font-medium text-amber-700">
                  History is truncated at {MESSAGING_HISTORY_LIMIT} events.
                  Review the newest evidence before taking any separate operator
                  action.
                </p>
              ) : null}
            </>
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">
              {messagingHistoryFetching
                ? "Loading redacted carrier history…"
                : "Select History again to load carrier evidence."}
            </p>
          )}
        </div>
      ) : null}

      {/* Trial funnel */}
      <div className="mt-6 rounded-lg border border-border bg-card p-5">
        <div className="flex items-center gap-2 text-muted-foreground">
          <TrendingUp className="h-4 w-4" />
          <span className="text-sm">Production journey cohorts (30 days)</span>
        </div>
        {journey ? (
          <>
            <div className="mt-3 grid gap-4 sm:grid-cols-3 xl:grid-cols-5">
              {[
                ["Visit", journey.totals.visitors, null],
                ["Demo", journey.totals.demos, journey.totals.demoRate],
                [
                  "Registration plan started",
                  journey.totals.signupProfileViewed,
                  journey.totals.profileViewRate,
                ],
                [
                  "Registration plan built",
                  journey.totals.signupProfileCompleted,
                  journey.totals.profileCompletionRate,
                ],
                [
                  "Registration form",
                  journey.totals.signupAccountViewed,
                  journey.totals.accountViewRate,
                ],
                [
                  "Registration attempts (tagged)", journey.totals.registerSubmitted, null,
                ],
                ["Builder opened", journey.totals.builderViewed, null],
                ["Builder attempts", journey.totals.builderSubmitted, null],
                [
                  "All signup attempts",
                  journey.totals.signupSubmitted,
                  journey.totals.signupSubmitRate,
                ],
                [
                  "Registered",
                  journey.totals.registrations,
                  journey.totals.registrationRate,
                ],
                [
                  "Activated",
                  journey.totals.activated,
                  journey.totals.activationRate,
                ],
                [
                  "Payment method",
                  journey.totals.paymentMethodCollected,
                  journey.totals.paymentMethodRate,
                ],
                [
                  "First positive payment",
                  journey.totals.firstPositivePayment,
                  journey.totals.positivePaymentRate,
                ],
              ].map(([label, value, rate]) => (
                <div key={String(label)}>
                  <p className="text-sm text-muted-foreground">{label}</p>
                  <p className="mt-1 font-heading text-2xl font-bold tabular-nums">
                    {value}
                    {typeof rate === "number" ? (
                      <span className="ml-2 text-sm font-normal text-muted-foreground">
                        {formatPct(rate)}
                      </span>
                    ) : null}
                  </p>
                </div>
              ))}
            </div>

            <div className="mt-5 grid gap-2 text-sm text-muted-foreground sm:grid-cols-2 xl:grid-cols-6">
              <p>Left before trying (7d+): {journey.totals.leftBeforeTrying}</p>
              <p>Demo without signup (7d+): {journey.totals.demoAbandoned}</p>
              <p>
                Signup stalled (7d+): {journey.totals.registrationAbandoned}
              </p>
              <p>
                Activation stalled (7d+): {journey.totals.activationAbandoned}
              </p>
              <p>
                Payment method without positive payment after trial (7d+):{" "}
                {journey.totals.paymentAbandoned}
              </p>
              <p>Client errors: {journey.totals.clientErrors}</p>
            </div>

            <div className="mt-5 overflow-x-auto rounded-md border border-border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/30 text-left text-muted-foreground">
                    <th className="px-3 py-2 font-medium">Cohort week</th>
                    <th className="px-3 py-2 font-medium">Visit</th>
                    <th className="px-3 py-2 font-medium">Demo</th>
                    <th className="px-3 py-2 font-medium">Registered</th>
                    <th className="px-3 py-2 font-medium">Activated</th>
                    <th className="px-3 py-2 font-medium">Payment method</th>
                    <th className="px-3 py-2 font-medium">Positive payment</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {journey.weeks.map((week) => (
                    <tr key={week.weekStart}>
                      <td className="px-3 py-2 font-medium">
                        {week.weekStart}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {week.visitors}
                      </td>
                      <td className="px-3 py-2 tabular-nums">{week.demos}</td>
                      <td className="px-3 py-2 tabular-nums">
                        {week.registrations}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {week.activated}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {week.paymentMethodCollected}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {week.firstPositivePayment}
                      </td>
                    </tr>
                  ))}
                  {journey.weeks.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-3 py-6 text-center text-muted-foreground"
                      >
                        No first-party journey cohorts recorded yet.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              Anonymous first touch is carried across openvpm.com, demo, and
              signup. Each visitor can try both routes. Older attempts may lack a route tag.
              Demo, combined attempts and registration rates use visitors as the denominator.
              Stalls require seven full days. An active trial with
              a collected payment method is not treated as payment-abandoned.
              {journey.totals.historicalUnattributedRegistrations > 0
                ? ` ${journey.totals.historicalUnattributedRegistrations} historical registration(s) have no captured journey ID and remain explicitly unknown.`
                : ""}
              {journey.totals.repairableAttributionGaps > 0
                ? ` ${journey.totals.repairableAttributionGaps} registration(s) have a journey ID but are missing a first touch; reconciliation will repair them.`
                : ""}
            </p>
          </>
        ) : (
          <p className="mt-3 text-sm text-muted-foreground">
            {journeyError
              ? "Could not load journey cohorts."
              : "Loading journey cohorts..."}
          </p>
        )}
      </div>

      <div className="mt-6 rounded-lg border border-border bg-card p-5">
        <div className="flex items-center gap-2 text-muted-foreground">
          <TrendingUp className="h-4 w-4" />
          <span className="text-sm">Trial funnel (30 days)</span>
        </div>
        {funnel ? (
          <>
            <div className="mt-3 grid gap-4 sm:grid-cols-3 xl:grid-cols-8">
              <div>
                <p className="text-sm text-muted-foreground">Signups</p>
                <p className="mt-1 font-heading text-2xl font-bold tabular-nums">
                  {funnel.totals.signups}
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">
                  Reached workspace
                </p>
                <p className="mt-1 font-heading text-2xl font-bold tabular-nums">
                  {funnel.totals.reachedWorkspace}
                  <span className="ml-2 text-sm font-normal text-muted-foreground">
                    {formatPct(funnel.totals.reachedWorkspaceRate)}
                  </span>
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Setup complete</p>
                <p className="mt-1 font-heading text-2xl font-bold tabular-nums">
                  {funnel.totals.setupCompleted}
                  <span className="ml-2 text-sm font-normal text-muted-foreground">
                    {formatPct(funnel.totals.setupCompletionRate)}
                  </span>
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Activated</p>
                <p className="mt-1 font-heading text-2xl font-bold tabular-nums">
                  {funnel.totals.activated}
                  <span className="ml-2 text-sm font-normal text-muted-foreground">
                    {formatPct(funnel.totals.activationRate)}
                  </span>
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">
                  First visit done
                </p>
                <p className="mt-1 font-heading text-2xl font-bold tabular-nums">
                  {funnel.totals.firstVisitCompleted}
                  <span className="ml-2 text-sm font-normal text-muted-foreground">
                    {formatPct(funnel.totals.firstVisitCompletionRate)}
                  </span>
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Payment method</p>
                <p className="mt-1 font-heading text-2xl font-bold tabular-nums">
                  {funnel.totals.paymentMethodCollected}
                  <span className="ml-2 text-sm font-normal text-muted-foreground">
                    {formatPct(funnel.totals.paymentMethodRate)}
                  </span>
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">
                  First positive payment
                </p>
                <p className="mt-1 font-heading text-2xl font-bold tabular-nums">
                  {funnel.totals.firstPositivePayment}
                  <span className="ml-2 text-sm font-normal text-muted-foreground">
                    {formatPct(funnel.totals.positivePaymentRate)}
                  </span>
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">
                  Currently active
                </p>
                <p className="mt-1 font-heading text-2xl font-bold tabular-nums">
                  {funnel.totals.currentlyActive}
                  <span className="ml-2 text-sm font-normal text-muted-foreground">
                    {formatPct(funnel.totals.currentlyActiveRate)}
                  </span>
                </p>
              </div>
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              {funnel.totals.signups - funnel.totals.reachedWorkspace} signup(s)
              never reached their workspace (they stopped at the card or never
              signed in) ·{" "}
              {funnel.totals.reachedWorkspace - funnel.totals.activated} reached
              it but have not booked a real visit yet.
            </p>
            <p className="mt-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">
                Preview before card:
              </span>{" "}
              preview {funnel.signupArms.preview.signups} signup(s) →{" "}
              {funnel.signupArms.preview.reachedWorkspace} reached workspace →{" "}
              {funnel.signupArms.preview.activated} activated (
              {formatPct(funnel.signupArms.preview.activationRate)}) →{" "}
              {funnel.signupArms.preview.paymentMethodCollected} payment method
              · card first {funnel.signupArms.control.signups} →{" "}
              {funnel.signupArms.control.reachedWorkspace} →{" "}
              {funnel.signupArms.control.activated} (
              {formatPct(funnel.signupArms.control.activationRate)}) →{" "}
              {funnel.signupArms.control.paymentMethodCollected} · not in the
              experiment {funnel.signupArms.unassigned.signups}.
            </p>
            <p className="mt-3 text-xs text-muted-foreground">
              Reached workspace = the clinic used its workspace with a trial,
              subscription, or preview (first open, finished setup, or
              activation); registering alone does not count. Activated =
              added a real client and booked a real visit. First visit done
              requires a completed clinical and billing closeout; its rate is
              measured from activated clinics. Payment method = a signed
              subscription Checkout completed with collection required. First
              positive payment = a signed, positive subscription invoice
              payment. Currently active is current billing state, not a
              historical conversion milestone.
            </p>

            <div className="mt-4 rounded-lg border border-primary/15 bg-primary/5 p-4">
              <p className="text-sm font-medium">
                First real visit → billing setup
              </p>
              <div className="mt-3 grid gap-3 sm:grid-cols-3">
                <div>
                  <p className="text-xs text-muted-foreground">
                    Conversion opportunities
                  </p>
                  <p className="mt-1 font-heading text-xl font-bold tabular-nums">
                    {funnel.firstVisitBillingConversion.opportunities}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Within 24h</p>
                  <p className="mt-1 font-heading text-xl font-bold tabular-nums">
                    {funnel.firstVisitBillingConversion.convertedWithin24Hours}
                    <span className="ml-2 text-sm font-normal text-muted-foreground">
                      {formatPct(
                        funnel.firstVisitBillingConversion
                          .conversionWithin24HoursRate,
                      )}
                    </span>
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Within 72h</p>
                  <p className="mt-1 font-heading text-xl font-bold tabular-nums">
                    {funnel.firstVisitBillingConversion.convertedWithin72Hours}
                    <span className="ml-2 text-sm font-normal text-muted-foreground">
                      {formatPct(
                        funnel.firstVisitBillingConversion
                          .conversionWithin72HoursRate,
                      )}
                    </span>
                  </p>
                </div>
              </div>
              <p className="mt-2 text-xs text-muted-foreground">
                Uses only first real visits at least 72 hours old. Clinics that
                connected billing before that visit are reported separately (
                {funnel.firstVisitBillingConversion.alreadyConnectedAtVisit})
                and are not in the opportunity denominator.
              </p>
            </div>
            <div className="mt-4 rounded-md border border-amber-300/60 bg-amber-50/50 p-3 text-xs text-muted-foreground dark:bg-amber-950/10">
              <p className="font-medium text-foreground">
                Conversion evidence quality
              </p>
              <p className="mt-1">
                Legacy business-stage rows are excluded; unknown evidence is
                never counted as zero or assigned a synthetic date.
              </p>
              <p className="mt-2 font-medium text-foreground">
                Jurisdiction cohorts: US{" "}
                {funnel.jurisdictionCohorts.confirmedUs.signups}
                {" → "}
                {funnel.jurisdictionCohorts.confirmedUs.activated} activated (
                {formatPct(
                  funnel.jurisdictionCohorts.confirmedUs.activationRate,
                )}
                ) · non-US {funnel.jurisdictionCohorts.confirmedNonUs.signups}
                {" → "}
                {funnel.jurisdictionCohorts.confirmedNonUs.activated} (
                {formatPct(
                  funnel.jurisdictionCohorts.confirmedNonUs.activationRate,
                )}
                ) · historical unknown{" "}
                {funnel.jurisdictionCohorts.unknown.signups}
                {" → "}
                {funnel.jurisdictionCohorts.unknown.activated} (
                {formatPct(funnel.jurisdictionCohorts.unknown.activationRate)})
              </p>
              <p className="mt-2">
                Legacy rows: {funnel.dataQuality.legacyBusinessStageRows} ·
                Unknown payment method:{" "}
                {funnel.dataQuality.unknownPaymentMethodPractices} · Unknown
                positive payment:{" "}
                {funnel.dataQuality.unknownPositivePaymentPractices}
                {" · "}Missing registrations:{" "}
                {funnel.dataQuality.missingRegistrationMilestones}
                {" · "}Missing activations:{" "}
                {funnel.dataQuality.missingActivationMilestones}
                {" · "}Unprojected Stripe evidence:{" "}
                {funnel.dataQuality.unprojectedStripeEvidence}
                {" · "}Unmapped Stripe evidence:{" "}
                {funnel.dataQuality.unmappedStripeEvidence}
              </p>
            </div>
          </>
        ) : (
          <p className="mt-3 text-sm text-muted-foreground">
            {funnelError ? "Could not load the funnel." : "Loading funnel..."}
          </p>
        )}
      </div>

      {/* Practices table */}
      {extendTrialError && (
        <div className="mt-6 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          Could not extend the trial: {extendTrialError}
        </div>
      )}
      {analyticsError && (
        <div className="mt-6 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          Could not update funnel inclusion: {analyticsError}
        </div>
      )}
      <div className="mt-8 overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border bg-muted/30 text-left text-muted-foreground">
              <th className="px-4 py-2.5 font-medium">Practice</th>
              <th className="px-4 py-2.5 font-medium">Plan</th>
              <th className="px-4 py-2.5 font-medium">Status</th>
              <th className="px-4 py-2.5 font-medium">Source</th>
              <th className="px-4 py-2.5 font-medium">Intent</th>
              <th className="px-4 py-2.5 font-medium">Setup</th>
              <th className="px-4 py-2.5 font-medium">Metrics</th>
              <th className="px-4 py-2.5 font-medium">Trial ends</th>
              <th className="px-4 py-2.5 font-medium text-right">Locations</th>
              <th className="px-4 py-2.5 font-medium text-right">Staff</th>
              <th className="px-4 py-2.5 font-medium text-right">Base MRR</th>
              <th className="px-4 py-2.5 font-medium text-right">Clients</th>
              <th className="px-4 py-2.5 font-medium text-right">Patients</th>
              <th className="px-4 py-2.5 font-medium">Country</th>
              <th className="px-4 py-2.5 font-medium">Joined</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {data.practices.map((p) => (
              <tr key={p.id} className="hover:bg-muted/20">
                <td className="px-4 py-2.5">
                  <p className="font-medium">{p.name}</p>
                  {p.adminEmail ? (
                    <a
                      href={`mailto:${p.adminEmail}`}
                      className="mt-0.5 block text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    >
                      {p.adminName ? `${p.adminName} · ` : ""}
                      {p.adminEmail}
                      {!p.adminEmailVerifiedAt ? " · unverified" : ""}
                    </a>
                  ) : (
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      No active admin contact
                    </p>
                  )}
                </td>
                <td className="px-4 py-2.5 capitalize">{p.tier}</td>
                <td className="px-4 py-2.5">
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-medium capitalize ${
                      statusStyles[p.billingStatus] ||
                      "bg-gray-100 text-gray-500"
                    }`}
                  >
                    {p.billingStatus.replace("_", " ")}
                  </span>
                </td>
                <td className="px-4 py-2.5 text-muted-foreground">
                  {p.acquisitionSource}
                </td>
                <td className="px-4 py-2.5 text-muted-foreground">
                  {p.onboardingIntent}
                </td>
                <td className="px-4 py-2.5 text-muted-foreground">
                  <p>{p.setupStage}</p>
                  {p.setupHelpRequestedAt ? (
                    <p className="mt-0.5 text-xs font-medium text-emerald-700">
                      Help requested{" "}
                      {formatDate(p.setupHelpRequestedAt, p.timezone)}
                    </p>
                  ) : null}
                </td>
                <td className="px-4 py-2.5">
                  <button
                    type="button"
                    title={
                      p.analyticsExcluded
                        ? "Include this practice in conversion reporting"
                        : "Exclude this internal or test practice from conversion reporting"
                    }
                    aria-pressed={p.analyticsExcluded}
                    disabled={setAnalyticsExcluded.isPending}
                    onClick={() =>
                      setAnalyticsExcluded.mutate({
                        practiceId: p.id,
                        excluded: !p.analyticsExcluded,
                      })
                    }
                    className={`rounded border px-1.5 py-0.5 text-xs font-medium disabled:opacity-50 ${
                      p.analyticsExcluded
                        ? "border-amber-300 bg-amber-50 text-amber-800"
                        : "border-border text-muted-foreground hover:bg-muted"
                    }`}
                  >
                    {p.analyticsExcluded ? "Excluded" : "Exclude"}
                  </button>
                </td>
                <td className="px-4 py-2.5 text-muted-foreground">
                  <span className="inline-flex items-center gap-2">
                    {formatDate(p.trialEndsAt, p.timezone)}
                    {p.billingStatus === "trialing" && (
                      <button
                        type="button"
                        title="Give this trial 14 more days"
                        disabled={extendTrial.isPending}
                        onClick={() =>
                          extendTrial.mutate({ practiceId: p.id, days: 14 })
                        }
                        className="rounded border border-border px-1.5 py-0.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
                      >
                        +14d
                      </button>
                    )}
                  </span>
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums">
                  {p.locationCount}
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums">
                  {p.userCount}
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums">
                  {formatUsd(p.estimatedMrr)}
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums">
                  {p.clientCount}
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums">
                  {p.patientCount}
                </td>
                <td className="px-4 py-2.5 text-muted-foreground">
                  {p.country}
                </td>
                <td className="px-4 py-2.5 text-muted-foreground">
                  {formatDate(p.createdAt, p.timezone)}
                </td>
              </tr>
            ))}
            {data.practices.length === 0 && (
              <tr>
                <td
                  colSpan={15}
                  className="px-4 py-8 text-center text-muted-foreground"
                >
                  No practices yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
