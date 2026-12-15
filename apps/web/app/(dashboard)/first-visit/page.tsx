"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";

export default function FirstVisitPage() {
  const router = useRouter();
  const progress = trpc.settings.firstVisit.useQuery(
    {},
    {
      staleTime: 0,
      refetchOnMount: "always",
      retry: false,
    },
  );
  useEffect(() => {
    if (!progress.data || progress.isFetching || progress.isError) return;
    const step = progress.data;
    if (step.kind === "booked") router.replace("/schedule");
    else if (step.kind === "owner")
      router.replace("/clients/new?setup=first-visit");
    else if (step.kind === "pet") {
      router.replace(
        "/patients/new?setup=first-visit" +
          (step.ownerId ? "&clientId=" + step.ownerId : ""),
      );
    } else {
      const ids = step.patient
        ? "&patientId=" + step.patient.id + "&clientId=" + step.patient.clientId
        : "";
      router.replace("/schedule?setup=first-visit" + ids);
    }
  }, [progress.data, progress.isFetching, progress.isError, router]);

  if (progress.isError)
    return (
      <div role="alert" className="space-y-3 p-6">
        <p>
          We couldn’t check your first visit. Try again or open the schedule.
        </p>
        <Button onClick={() => void progress.refetch()}>Try again</Button>
        <Button variant="ghost" onClick={() => router.replace("/schedule")}>
          Open schedule
        </Button>
      </div>
    );
  return (
    <p role="status" className="p-6">
      Checking your clinic’s progress…
    </p>
  );
}
