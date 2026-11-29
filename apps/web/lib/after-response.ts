import { after } from "next/server";

/**
 * Run best-effort bookkeeping once the response has been sent. Inside a
 * Next.js request this uses `after()`, which keeps a serverless function
 * alive until the task settles; elsewhere (scripts, tests) it simply starts
 * the task without awaiting it. Failures are logged by label only and never
 * reach the caller.
 */
export function runAfterResponse(
  label: string,
  task: () => Promise<void>,
): void {
  const guarded = async () => {
    try {
      await task();
    } catch {
      // Never log the thrown value: it can carry SQL parameters.
      console.error(`[${label}] background task failed`);
    }
  };
  try {
    after(guarded);
  } catch {
    void guarded();
  }
}
