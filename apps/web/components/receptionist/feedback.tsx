import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

export function ReceptionistLoading({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div
      role="status"
      className="flex items-center gap-2 p-6 text-sm text-muted-foreground"
    >
      <Loader2 className="size-4 animate-spin" aria-hidden="true" />
      {children}
    </div>
  );
}

export function ReceptionistError({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-col items-start gap-3 rounded-lg border border-destructive p-6"
    >
      <p className="text-sm">
        We couldn&apos;t load the receptionist. Your saved settings and calls
        have not changed.
      </p>
      <Button variant="outline" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

/** A failed background refresh must not replace an editor with an error page. */
export function ReceptionistRefreshWarning({
  resource,
  onRetry,
  isRetrying,
}: {
  resource: string;
  onRetry: () => void;
  isRetrying: boolean;
}) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-950 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
    >
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">
          We couldn&apos;t refresh {resource}.
        </p>
        <p className="mt-1 text-sm">
          Showing the last loaded information. Your unsaved edits are still
          here.
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`Retry ${resource}`}
        onClick={onRetry}
        disabled={isRetrying}
      >
        {isRetrying ? "Retrying…" : "Retry connection"}
      </Button>
    </div>
  );
}
