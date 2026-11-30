import WebSocket from "ws";

export type ProviderEvent = Record<string, unknown> & { type: string };
export interface VoiceConnection {
  send(value: Record<string, unknown>): void;
  close(): void;
}
export interface VoiceProvider {
  connect(callId: string, handlers: { event: (event: ProviderEvent) => void; closed: () => void; failed: () => void }): Promise<VoiceConnection>;
  hangup(callId: string): Promise<boolean>;
  transfer(callId: string, targetNumber: string): Promise<"connected" | "failed" | "unknown">;
}

/** Direct SIP owns audio transport; this sideband socket owns tools and records. */
export class XaiVoiceProvider implements VoiceProvider {
  constructor(private readonly apiKey: string, private readonly fetcher: typeof fetch = fetch) {}
  async connect(callId: string, handlers: { event: (event: ProviderEvent) => void; closed: () => void; failed: () => void }): Promise<VoiceConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://api.x.ai/v1/realtime?call_id=${encodeURIComponent(callId)}`, {
        headers: { Authorization: `Bearer ${this.apiKey}` }, handshakeTimeout: 8000, maxPayload: 1_048_576,
        perMessageDeflate: false, followRedirects: false,
      });
      let opened = false;
      ws.once("open", () => {
        opened = true;
        resolve({
          send: (value) => {
            if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 1_048_576) throw new Error("Provider socket unavailable");
            ws.send(JSON.stringify(value));
          },
          close: () => ws.terminate(),
        });
      });
      ws.on("message", (data, binary) => {
        // SIP audio is delivered by the provider, never persisted here.
        if (binary) return;
        try {
          const event: unknown = JSON.parse(data.toString());
          if (event && typeof event === "object" && "type" in event && typeof event.type === "string") handlers.event(event as ProviderEvent);
        } catch { handlers.failed(); }
      });
      ws.on("error", () => { if (!opened) reject(new Error("Provider connection failed")); else handlers.failed(); });
      ws.on("close", () => { if (!opened) reject(new Error("Provider connection closed")); else handlers.closed(); });
    });
  }
  async hangup(callId: string): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await this.fetcher(`https://api.x.ai/v1/realtime/calls/${encodeURIComponent(callId)}/hangup`, {
          method: "POST", headers: { Authorization: `Bearer ${this.apiKey}` }, redirect: "error", signal: AbortSignal.timeout(6000),
        });
        // No participant (404) is a terminal state; 401/403 are not.
        if (response.ok || response.status === 404) return true;
      } catch { /* Retry without logging provider payloads or credentials. */ }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
    return false;
  }
  async transfer(callId: string, targetNumber: string): Promise<"connected" | "failed" | "unknown"> {
    if (!/^\+[1-9]\d{7,14}$/.test(targetNumber)) throw new Error("Invalid staff transfer destination");
    try {
      // Never automatically retry REFER: a timeout can mask a completed handoff.
      const response = await this.fetcher(`https://api.x.ai/v1/realtime/calls/${encodeURIComponent(callId)}/refer`, {
        method: "POST", headers: { Authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ target_uri: `tel:${targetNumber}` }), redirect: "error", signal: AbortSignal.timeout(45000),
      });
      if (response.status === 200) return "connected";
      if ([400, 404, 502].includes(response.status)) return "failed";
      return "unknown";
    } catch { return "unknown"; }
  }
}
