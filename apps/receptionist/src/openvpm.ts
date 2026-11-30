import { internalRequestSchema, internalResponseSchema, type InternalRequest, type InternalResponse } from "@openpims/receptionist";

export interface OpenVpmClient { request(payload: InternalRequest): Promise<InternalResponse> }

/** Bounded requests. Retries preserve exactly the same event/admission identity. */
export class HttpOpenVpmClient implements OpenVpmClient {
  constructor(private readonly origin: string, private readonly token: string, private readonly fetcher: typeof fetch = fetch) {}

  async request(payload: InternalRequest): Promise<InternalResponse> {
    const body = JSON.stringify(internalRequestSchema.parse(payload));
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await this.fetcher(`${this.origin}/api/internal/receptionist`, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(6000),
          headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` }, body,
        });
        if (response.status >= 500 || response.status === 429) throw new Error("OpenVPM temporarily unavailable");
        if (!response.ok) throw new PermanentDeliveryError();
        const text = await response.text();
        if (text.length > 100000) throw new PermanentDeliveryError();
        const result = internalResponseSchema.safeParse(JSON.parse(text));
        if (!result.success) throw new PermanentDeliveryError();
        return result.data;
      } catch (error) {
        if (error instanceof PermanentDeliveryError || attempt === 2) throw new Error("OpenVPM delivery failed");
        await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      }
    }
    throw new Error("OpenVPM delivery failed");
  }
}
class PermanentDeliveryError extends Error {}
