import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { appRouter } from "@/server/routers/_app";
import { createTRPCContext } from "@/server/trpc";
import { captureTrpcError } from "@/lib/error-tracking";

/** The busiest screens bundle a little over twenty calls into one request. */
const MAX_BATCHED_CALLS = 50;

function batchedCalls(req: Request): number {
  const path = new URL(req.url).pathname;
  return decodeURIComponent(path).split(",").length;
}

function handler(req: Request) {
  let calls: number;
  try {
    calls = batchedCalls(req);
  } catch {
    return Response.json({ error: "Malformed request." }, { status: 400 });
  }
  if (calls > MAX_BATCHED_CALLS) {
    return Response.json(
      { error: `At most ${MAX_BATCHED_CALLS} calls fit in one request.` },
      { status: 413 },
    );
  }

  return fetchRequestHandler({
    endpoint: "/api/trpc",
    req,
    router: appRouter,
    createContext: createTRPCContext,
    // Only queries may be method-overridden; mutations remain POST-only.
    // The history-search client uses this to keep clinical terms out of URLs.
    allowMethodOverride: true,
    onError({ error, path, type }) {
      captureTrpcError({ error, path, type });
    },
  });
}

export { handler as GET, handler as POST };
