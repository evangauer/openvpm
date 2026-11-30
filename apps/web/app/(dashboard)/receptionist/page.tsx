"use client";

import { useSession } from "next-auth/react";
import { Phone } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ReceptionistSettings } from "@/components/receptionist/settings";
import { ReceptionistInbox } from "@/components/receptionist/inbox";
import { ReceptionistError, ReceptionistLoading } from "@/components/receptionist/feedback";
import { trpc } from "@/lib/trpc";

export default function ReceptionistPage() {
  const { data: session, status } = useSession();
  if (status === "loading") return <ReceptionistLoading>Checking access…</ReceptionistLoading>;
  if (!session || !["admin", "veterinarian", "technician", "front_desk"].includes(session.user.role)) {
    return <EmptyState icon={Phone} title="Receptionist access is restricted" description="Ask a practice administrator for staff access to calls and messages." />;
  }
  return <ReceptionistWorkspace />;
}

function ReceptionistWorkspace() {
  const availability = trpc.receptionist.availability.useQuery(undefined, { retry: false });
  if (availability.isLoading) return <ReceptionistLoading>Loading receptionist…</ReceptionistLoading>;
  if (!availability.data || availability.error) return <ReceptionistError onRetry={() => void availability.refetch()} />;
  const state = availability.data;
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-semibold">AI Receptionist</h1>
          <p className="mt-1 text-sm text-muted-foreground">Practice calls, messages, and appointment requests in one place.</p>
        </div>
        <Badge variant="outline">{state.mode === "hosted" ? "Managed by OpenVPM" : "Your voice provider"}</Badge>
      </header>
      <Tabs defaultValue="calls">
        <TabsList aria-label="Receptionist workspace">
          <TabsTrigger value="calls">Calls &amp; messages</TabsTrigger>
          {state.canManage ? <TabsTrigger value="settings">Receptionist settings</TabsTrigger> : null}
        </TabsList>
        <TabsContent value="calls"><ReceptionistInbox /></TabsContent>
        {state.canManage ? <TabsContent value="settings" forceMount className="data-[state=inactive]:hidden"><ReceptionistSettings /></TabsContent> : null}
      </Tabs>
    </div>
  );
}
