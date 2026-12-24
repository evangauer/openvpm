import { lookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import {
  isPublicWebhookAddress,
  parseWebhookDeliveryUrl,
} from "./webhook-urls";

// Check every answer inside the socket's lookup. The connector receives only
// those exact addresses, without resolving the hostname again. Keeping the URL
// intact preserves the Host header, TLS server name and certificate checks.
const publicLookup: LookupFunction = (host, options, done) => {
  lookup(host, { all: true }, (error, answers) => {
    if (error) return done(error, "");
    const first = answers[0];
    if (
      !first ||
      !answers.every(({ address }) => isPublicWebhookAddress(address))
    ) {
      return done(new Error("Webhook destination unavailable"), "");
    }
    if (options.all) return done(null, answers);
    done(null, first.address, first.family);
  });
};

export async function postWebhook(
  destination: string,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
): Promise<void> {
  const url = parseWebhookDeliveryUrl(destination);
  if (!url) throw new Error("Invalid webhook destination");
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  // A fresh connection enforces the policy for each delivery. Core requests
  // never follow redirects. Only the status is needed, even for large bodies.
  await new Promise<void>((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
        agent: false,
        lookup: publicLookup,
        signal,
      },
      (response) => {
        response.destroy();
        const status = response.statusCode ?? 0;
        if (status >= 200 && status < 300) resolve();
        else reject(new Error("Webhook delivery rejected"));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
