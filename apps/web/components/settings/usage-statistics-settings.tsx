"use client";

import { BarChart3, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Checkbox } from "@/components/ui/checkbox";
import { trpc } from "@/lib/trpc";

const TELEMETRY_DOCS_URL =
  "https://github.com/evangauer/openvpm/blob/main/docs/telemetry.md";

function formatWhen(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString();
}

/**
 * Self-hosted only: opt in to one anonymous ping a day. Shows the exact JSON
 * that would be sent. Renders nothing on OpenVPM Cloud.
 */
export function UsageStatisticsSettings() {
  const utils = trpc.useUtils();
  const { data, error, isLoading } = trpc.telemetry.settings.useQuery(
    undefined,
    { retry: false },
  );
  const setEnabled = trpc.telemetry.setEnabled.useMutation({
    onSuccess: async ({ enabled }) => {
      await utils.telemetry.settings.invalidate();
      toast.success(
        enabled
          ? "Thank you. Anonymous usage statistics are on."
          : "Anonymous usage statistics are off.",
      );
    },
    onError: (mutationError) => toast.error(mutationError.message),
  });

  if (data && !data.available && data.reason === "cloud") return null;
  if (data && !data.available && data.reason === "demo") return null;

  const lastSent = data?.available ? formatWhen(data.lastSentAt) : null;

  return (
    <section className="space-y-4 rounded-lg border border-border bg-card p-6">
      <div className="flex items-start gap-3">
        <div className="rounded-md bg-primary/10 p-2 text-primary">
          <BarChart3 className="h-5 w-5" />
        </div>
        <div>
          <h3 className="text-sm font-semibold">
            Share anonymous usage statistics
          </h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            Help the OpenVPM project see how many installations are in use,
            where, and which tools they rely on. When on, this installation
            sends one small report a day: a random installation id, the
            OpenVPM and Node.js versions, your clinic&apos;s country, rough
            counts in ranges (such as 6–20 staff), and which tools are in use.
            It never includes names, emails, addresses, IP-based location,
            free text, or any client, patient, or medical record.{" "}
            <a
              href={TELEMETRY_DOCS_URL}
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              What is sent and how to turn it off
            </a>
            .
          </p>
        </div>
      </div>

      {isLoading ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </p>
      ) : error ? (
        <p className="text-sm text-destructive">
          Could not load this setting: {error.message}
        </p>
      ) : !data ? null : !data.available ? (
        <p className="text-sm text-muted-foreground">
          {data.reason === "disabled"
            ? "Turned off for this installation by TELEMETRY_DISABLED. Nothing is sent."
            : "TELEMETRY_ENDPOINT is not a valid https address, so nothing can be sent."}
        </p>
      ) : (
        <>
          <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3">
            <Checkbox
              checked={data.enabled}
              disabled={setEnabled.isPending}
              onChange={(event) =>
                setEnabled.mutate({ enabled: event.currentTarget.checked })
              }
            />
            <span>
              <span className="block text-sm font-medium">
                Share anonymous usage statistics
              </span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                Off by default. Applies to this whole installation.
                {data.enabled
                  ? lastSent
                    ? ` Last sent ${lastSent}.`
                    : " The first report goes out within a day of activity."
                  : ""}
                {data.enabled && data.lastStatus === "failed"
                  ? " The last attempt did not get through; it will try again tomorrow."
                  : ""}
              </span>
            </span>
          </label>
          <div>
            <p className="text-xs font-medium">
              Exactly what would be sent to {data.endpoint}
            </p>
            <pre className="mt-2 max-h-80 overflow-auto rounded-md border border-border bg-muted/30 p-3 text-xs leading-5">
              {JSON.stringify(data.preview, null, 2)}
            </pre>
          </div>
        </>
      )}
    </section>
  );
}
