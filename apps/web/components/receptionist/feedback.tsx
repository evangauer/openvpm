import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

export function ReceptionistLoading({ children }: { children: React.ReactNode }) {
  return (
    <div role="status" className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" aria-hidden="true" />
      {children}
    </div>
  );
}

export function ReceptionistError({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-start gap-3 rounded-lg border border-destructive p-6">
      <p className="text-sm">We couldn&apos;t load the receptionist. Your saved settings and calls have not changed.</p>
      <Button variant="outline" onClick={onRetry}>Try again</Button>
    </div>
  );
}
