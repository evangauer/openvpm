"use client";

import { useState } from "react";
import {
  Check,
  CheckCircle2,
  Circle,
  Copy,
  Pause,
  Phone,
  Play,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { FormField } from "@/components/ui/form-field";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { EmptyState } from "@/components/common/empty-state";
import {
  ReceptionistError,
  ReceptionistLoading,
  ReceptionistRefreshWarning,
} from "./feedback";
import { ReceptionistPracticeEditor } from "./practice-editor";
import { ReceptionistTestCall } from "./test-call";
import { receptionistSelectClass, type ReceptionistSetup } from "./setup-types";

const steps = [
  { id: "connect", label: "Connect your line" },
  { id: "practice", label: "Practice information" },
  { id: "test", label: "Make a test call" },
  { id: "activate", label: "Review & activate" },
] as const;
type Step = (typeof steps)[number]["id"];

export function ReceptionistSettings({
  onDirtyChanged,
}: {
  onDirtyChanged?: (dirty: boolean) => void;
}) {
  const [selectedLocation, setSelectedLocation] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const locations = trpc.receptionist.listLocations.useQuery(undefined, {
    retry: false,
  });
  const availability = trpc.receptionist.availability.useQuery(undefined, {
    retry: false,
  });
  const locationId = selectedLocation || locations.data?.[0]?.id || "";
  const changeDirty = (value: boolean) => {
    setDirty(value);
    onDirtyChanged?.(value);
  };
  if (locations.isLoading || availability.isLoading)
    return <ReceptionistLoading>Loading setup…</ReceptionistLoading>;
  if (!locations.data || !availability.data)
    return (
      <ReceptionistError
        onRetry={() => {
          void locations.refetch();
          void availability.refetch();
        }}
      />
    );
  if (!availability.data.canManage)
    return (
      <p className="p-6 text-sm text-muted-foreground">
        A practice administrator can set up and manage the receptionist.
      </p>
    );
  if (!locationId)
    return (
      <EmptyState
        icon={Phone}
        title="Add a practice location first"
        description="The receptionist connects calls to a location and its team."
        action={{
          label: "Open practice settings",
          onClick: () => window.location.assign("/settings"),
        }}
      />
    );
  return (
    <div className="flex flex-col gap-5">
      {locations.error ? (
        <ReceptionistRefreshWarning
          resource="practice locations"
          isRetrying={locations.isFetching}
          onRetry={() => void locations.refetch()}
        />
      ) : null}
      <div className="max-w-sm">
        <FormField label="Practice location" htmlFor="receptionist-location">
          <select
            id="receptionist-location"
            className={receptionistSelectClass}
            value={locationId}
            disabled={saving}
            onChange={(e) => {
              if (
                dirty &&
                !window.confirm(
                  "Discard unsaved receptionist settings for this location?",
                )
              )
                return;
              changeDirty(false);
              setSelectedLocation(e.target.value);
            }}
          >
            {locations.data?.map((location) => (
              <option key={location.id} value={location.id}>
                {location.name}
              </option>
            ))}
          </select>
        </FormField>
      </div>
      <LocationSetup
        key={locationId}
        locationId={locationId}
        mode={availability.data.mode}
        onDirtyChanged={changeDirty}
        onSavingChanged={setSaving}
      />
    </div>
  );
}

function LocationSetup({
  locationId,
  mode,
  onDirtyChanged,
  onSavingChanged,
}: {
  locationId: string;
  mode: "hosted" | "self_hosted";
  onDirtyChanged: (dirty: boolean) => void;
  onSavingChanged: (saving: boolean) => void;
}) {
  const utils = trpc.useUtils();
  const [chosenStep, setStep] = useState<Step | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const result = trpc.receptionist.getConfig.useQuery(
    { locationId },
    { retry: false, refetchOnWindowFocus: false, refetchInterval: 10000 },
  );
  const refresh = async () => {
    await Promise.all([
      utils.receptionist.getConfig.invalidate({ locationId }),
      utils.receptionist.availability.invalidate(),
    ]);
  };
  const pause = trpc.receptionist.pause.useMutation({
    onSuccess: async () => {
      await refresh();
      toast.success("Receptionist paused");
    },
    onError: (e) => toast.error(e.message),
  });
  const publish = trpc.receptionist.publish.useMutation({
    onSuccess: async () => {
      await refresh();
      toast.success("Receptionist activated");
    },
    onError: (e) => toast.error(e.message),
  });
  if (result.isLoading)
    return <ReceptionistLoading>Loading this location…</ReceptionistLoading>;
  if (!result.data)
    return <ReceptionistError onRetry={() => void result.refetch()} />;
  const data = result.data;
  const step = chosenStep ?? (data.config.enabled ? "activate" : "connect");
  const complete = {
    connect: data.phoneNumbers.length > 0 && data.service.status === "online",
    practice: Boolean(
      data.config.hours &&
      data.config.emergencyInstructions &&
      (data.config.instructions || data.config.faqs.length),
    ),
    test: data.approvedTest?.revision === data.revision,
    activate:
      data.config.enabled &&
      !data.needsRetest &&
      data.publishedRevision === data.revision,
  };
  function choose(next: Step) {
    if (saving) return;
    if (dirty && !window.confirm("Discard the unsaved changes to this draft?"))
      return;
    setDirty(false);
    onDirtyChanged(false);
    setStep(next);
  }
  return (
    <div className="flex flex-col gap-5">
      {result.error ? (
        <ReceptionistRefreshWarning
          resource="location setup"
          isRetrying={result.isFetching}
          onRetry={() => void result.refetch()}
        />
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-5">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-semibold">{data.locationName}</h2>
            <Badge
              variant={
                data.needsRetest
                  ? "warning"
                  : data.config.enabled
                    ? "default"
                    : "secondary"
              }
            >
              {data.needsRetest
                ? "Retest required"
                : data.config.enabled
                  ? "Answering enabled"
                  : data.publishedRevision
                    ? "Paused"
                    : "Not activated"}
            </Badge>
            {data.hasUnpublishedChanges ? (
              <Badge variant="outline">Unpublished changes</Badge>
            ) : null}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {data.phoneNumbers.join(" · ") || "No phone number connected"}
            {data.publishedRevision
              ? ` · Published version ${data.publishedRevision}`
              : ""}
          </p>
        </div>
        {data.config.enabled ? (
          <Button
            variant="outline"
            disabled={pause.isPending}
            onClick={() => pause.mutate({ locationId })}
          >
            <Pause className="mr-2 size-4" aria-hidden="true" />
            {pause.isPending ? "Pausing…" : "Pause receptionist"}
          </Button>
        ) : null}
      </div>
      {data.needsRetest ? (
        <p
          role="status"
          className="rounded-md border border-amber-500/40 bg-amber-500/5 p-4 text-sm"
        >
          Phone assignments changed after this version was published. Calls are
          paused until you test the current connection and publish again.
        </p>
      ) : null}
      <nav aria-label="Receptionist setup steps">
        <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {steps.map((item, index) => (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => choose(item.id)}
                disabled={saving}
                aria-current={step === item.id ? "step" : undefined}
                className={`flex min-h-14 w-full items-center gap-3 rounded-md border px-4 py-3 text-left text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${step === item.id ? "border-primary bg-primary/5 text-primary" : "border-border bg-card hover:bg-accent"}`}
              >
                <span
                  className={`flex size-7 shrink-0 items-center justify-center rounded-full text-xs ${step === item.id ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}
                >
                  {complete[item.id] ? (
                    <Check className="size-4" aria-label="Complete" />
                  ) : (
                    index + 1
                  )}
                </span>
                {item.label}
              </button>
            </li>
          ))}
        </ol>
      </nav>
      {step === "connect" ? (
        <ConnectionStep
          data={data}
          mode={mode}
          onContinue={() => choose("practice")}
        />
      ) : null}
      {step === "practice" ? (
        <ReceptionistPracticeEditor
          key={locationId}
          data={data}
          onDirtyChanged={(value) => {
            setDirty(value);
            onDirtyChanged(value);
          }}
          onSavingChanged={(value) => {
            setSaving(value);
            onSavingChanged(value);
          }}
          onSaved={() => setStep("test")}
        />
      ) : null}
      {step === "test" ? (
        <ReceptionistTestCall
          key={data.revision}
          data={data}
          onApproved={() => setStep("activate")}
        />
      ) : null}
      {step === "activate" ? (
        <Card>
          <CardHeader>
            <CardTitle>
              {data.config.enabled
                ? "Manage your published receptionist"
                : "Ready to answer for your practice?"}
            </CardTitle>
            <CardDescription>
              Activation publishes this tested draft. Caller requests arrive in
              your practice inbox for staff follow-up.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            <ReadinessChecks data={data} />
            <dl className="grid gap-4 rounded-md bg-muted p-4 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">Version to publish</dt>
                <dd className="mt-1 font-medium">Draft {data.revision}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Human handoff</dt>
                <dd className="mt-1 font-medium">
                  {data.config.transferNumber || "Messages for staff follow-up"}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Call limits</dt>
                <dd className="mt-1 font-medium">
                  {data.config.maxCallSeconds / 60} minutes ·{" "}
                  {data.config.maxConcurrentCalls} simultaneous calls
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Test review</dt>
                <dd className="mt-1 font-medium">
                  {data.approvedTest?.revision === data.revision
                    ? "Approved for this draft"
                    : "A completed test needs review"}
                </dd>
              </div>
            </dl>
            <p className="text-sm text-muted-foreground">
              Keep your carrier&apos;s staff or voicemail fallback configured
              for paused, unavailable, and over-limit calls. Activation does not
              change your carrier settings.
            </p>
          </CardContent>
          <CardFooter>
            <Button
              disabled={
                publish.isPending ||
                !data.readiness.canPublish ||
                Boolean(data.config.enabled && !data.hasUnpublishedChanges)
              }
              onClick={() =>
                publish.mutate({ locationId, expectedRevision: data.revision })
              }
            >
              <Play className="mr-2 size-4" aria-hidden="true" />
              {publish.isPending
                ? "Activating…"
                : data.config.enabled
                  ? "Publish tested changes"
                  : "Activate receptionist"}
            </Button>
          </CardFooter>
        </Card>
      ) : null}
    </div>
  );
}

function ReadinessChecks({ data }: { data: ReceptionistSetup }) {
  return (
    <ul className="divide-y divide-border rounded-md border border-border px-4">
      {data.readiness.checks.map((check) => (
        <li key={check.id} className="flex items-start gap-3 py-4">
          {check.status === "ready" ? (
            <CheckCircle2
              className="mt-0.5 size-5 shrink-0 text-primary"
              aria-hidden="true"
            />
          ) : (
            <Circle
              className="mt-0.5 size-5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          )}
          <div>
            <p className="text-sm font-medium">
              {check.label}
              <span className="sr-only">: {check.status}</span>
            </p>
            <p className="mt-1 text-sm text-muted-foreground">{check.detail}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

function ConnectionStep({
  data,
  mode,
  onContinue,
}: {
  data: ReceptionistSetup;
  mode: "hosted" | "self_hosted";
  onContinue: () => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Connect a number to {data.locationName}</CardTitle>
        <CardDescription>
          {mode === "hosted"
            ? "Your OpenVPM operator connects your phone service and configures your practice's voice allowance."
            : "Connect your own xAI account and phone carrier to the voice worker. Credentials stay on your server."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-muted p-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Receptionist number
            </p>
            <p className="mt-1 text-xl font-semibold">
              {data.phoneNumbers.join(" · ") || "Waiting for a connected line"}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              {data.service.status === "online"
                ? "Voice worker online · persistent storage checked"
                : data.service.status === "offline"
                  ? "Voice worker unavailable · check the service before testing"
                  : "Waiting for the voice worker to connect"}
            </p>
          </div>
          {data.phoneNumbers[0] ? (
            <Button
              variant="outline"
              size="sm"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(data.phoneNumbers[0]!);
                  toast.success("Phone number copied");
                } catch {
                  toast.error(
                    "Could not copy the number. Select it above to copy.",
                  );
                }
              }}
            >
              <Copy className="mr-2 size-4" aria-hidden="true" />
              Copy number
            </Button>
          ) : null}
        </div>
        <ReadinessChecks data={data} />
        <p className="text-sm text-muted-foreground">
          An online worker confirms the connection to OpenVPM. Your test call
          will verify the carrier, voice provider, and staff handoff together.
        </p>
        <a
          href="https://docs.openvpm.com/guides/ai-receptionist"
          target="_blank"
          rel="noreferrer"
          className="text-sm font-medium text-primary underline underline-offset-4"
        >
          Read the connection guide
        </a>
      </CardContent>
      <CardFooter>
        <Button onClick={onContinue}>Continue to practice information</Button>
      </CardFooter>
    </Card>
  );
}
