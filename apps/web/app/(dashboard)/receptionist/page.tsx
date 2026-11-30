"use client";

import { Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import { Phone } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { Badge } from "@/components/ui/badge";
import { ReceptionistSettings } from "@/components/receptionist/settings";
import { ReceptionistInbox } from "@/components/receptionist/inbox";
import {
  ReceptionistOverview,
  ReceptionistUsage,
} from "@/components/receptionist/overview";
import {
  ReceptionistError,
  ReceptionistLoading,
  ReceptionistRefreshWarning,
} from "@/components/receptionist/feedback";
import { trpc } from "@/lib/trpc";

export default function ReceptionistPage() {
  const { data: session, status } = useSession();
  if (status === "loading")
    return <ReceptionistLoading>Checking access…</ReceptionistLoading>;
  if (
    !session ||
    !["admin", "veterinarian", "technician", "front_desk"].includes(
      session.user.role,
    )
  )
    return (
      <EmptyState
        icon={Phone}
        title="Receptionist access is restricted"
        description="Ask a practice administrator for staff access to calls and messages."
      />
    );
  return (
    <Suspense
      fallback={
        <ReceptionistLoading>Loading receptionist…</ReceptionistLoading>
      }
    >
      <ReceptionistWorkspace />
    </Suspense>
  );
}
function ReceptionistWorkspace() {
  const params = useSearchParams();
  const availability = trpc.receptionist.availability.useQuery(undefined, {
    retry: false,
    refetchInterval: 30000,
  });
  if (availability.isLoading)
    return <ReceptionistLoading>Loading receptionist…</ReceptionistLoading>;
  if (!availability.data)
    return <ReceptionistError onRetry={() => void availability.refetch()} />;
  const state = availability.data;
  const requested =
    params.get("tab") || (params.get("call") ? "calls" : "overview");
  const tab = ["overview", "calls", "usage", "settings"].includes(requested)
    ? requested
    : "overview";
  const tabs = [
    { id: "overview", label: "Overview" },
    { id: "calls", label: "Calls & messages" },
    { id: "usage", label: "Usage" },
    ...(state.canManage ? [{ id: "settings", label: "Setup & settings" }] : []),
  ];
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-6 pb-8">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-semibold">
            AI Receptionist
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            A front desk that answers calls and keeps your team in the loop.
          </p>
        </div>
        <Badge variant="outline">
          {state.mode === "hosted"
            ? "Managed by OpenVPM"
            : "Your voice provider"}
        </Badge>
      </header>
      {availability.error ? (
        <ReceptionistRefreshWarning
          resource="receptionist status"
          isRetrying={availability.isFetching}
          onRetry={() => void availability.refetch()}
        />
      ) : null}
      <nav
        aria-label="Receptionist workspace"
        className="flex flex-wrap gap-1 border-b border-border"
      >
        {tabs.map((item) => (
          <Link
            key={item.id}
            href={`/receptionist?tab=${item.id}`}
            aria-current={tab === item.id ? "page" : undefined}
            className={`border-b-2 px-3 py-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${tab === item.id ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:border-border hover:text-foreground"}`}
          >
            {item.label}
          </Link>
        ))}
      </nav>
      {tab === "overview" ? <ReceptionistOverview /> : null}
      {tab === "calls" ? <ReceptionistInbox /> : null}
      {tab === "usage" ? <ReceptionistUsage /> : null}
      {tab === "settings" ? (
        state.canManage ? (
          <ReceptionistSettings />
        ) : (
          <p className="text-sm text-muted-foreground">
            Only a practice administrator can change receptionist settings.
          </p>
        )
      ) : null}
    </div>
  );
}
