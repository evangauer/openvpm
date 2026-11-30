import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { RuntimeEnvironment } from "./config.js";
import type { CallSupervisor } from "./supervisor.js";
import { verifyIncomingCall } from "./webhook.js";

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const raw of req) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    bytes += chunk.length;
    if (bytes > 65536) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function respond(res: ServerResponse, status: number, value: Record<string, unknown>): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(value));
}

export function createReceptionistServer(config: RuntimeEnvironment, supervisor: CallSupervisor, isReady: () => boolean = () => false) {
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") { respond(res, 200, { status: "ok" }); return; }
    if (req.method === "GET" && req.url === "/readyz") { const ready = isReady(); respond(res, ready ? 200 : 503, { status: ready ? "ready" : "unavailable" }); return; }
    if (req.method !== "POST" || req.url !== "/webhooks/xai") { respond(res, 404, { error: "Not found" }); return; }
    if (!req.headers["content-type"]?.split(";")[0].trim().match(/^application\/json$/i)) { respond(res, 415, { error: "JSON required" }); return; }
    const header = (name: string) => typeof req.headers[name] === "string" ? req.headers[name] as string : "";
    let call;
    try {
      call = verifyIncomingCall(await readBody(req), { id: header("webhook-id"), timestamp: header("webhook-timestamp"), signature: header("webhook-signature") }, config.webhookSecrets);
    } catch { respond(res, 400, { error: "Invalid webhook" }); return; }
    try {
      await supervisor.receive(call);
      respond(res, 200, { received: true });
    } catch { respond(res, 503, { error: "Call admission unavailable" }); }
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.maxConnections = 100;
  return server;
}
