import { after } from "next/server";

async function guarded(label: string, task: () => Promise<void>) {
  try {
    await task();
  } catch {
    // Never log the thrown value: it can carry SQL parameters.
    console.error(`[${label}] background task failed`);
  }
}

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
  try {
    after(() => guarded(label, task));
  } catch {
    void guarded(label, task);
  }
}

/**
 * Start something that must not be skipped, such as an activity log entry,
 * without making anyone wait for it. What `runAfterResponse` puts off only
 * runs when the response closes, and that moment has passed already if the
 * browser left before the answer was ready. This starts the task at once and
 * only asks a serverless function to stay alive until it settles.
 */
export function runWithoutWaiting(
  label: string,
  task: () => Promise<void>,
): void {
  const running = guarded(label, task);
  try {
    after(running);
  } catch {
    // Outside a request there is nothing to keep alive.
  }
}
