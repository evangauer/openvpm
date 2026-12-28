import { lookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIPv4, type LookupFunction } from "node:net";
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

// Give the admin feedback before saving or re-enabling a subscription. Never
// send a test payload or reuse these DNS answers for a later delivery.
export async function canEnableWebhook(destination: string): Promise<boolean> {
  const url = parseWebhookDeliveryUrl(destination);
  if (!url) return false;
  // URL parsing already checked IP literals (IPv6 hostnames include brackets).
  if (isIPv4(url.hostname) || url.hostname.startsWith("[")) return true;

  // Bound the wait inside the admin transaction. Late DNS results have no
  // side effects and cannot enable a subscription after the timeout.
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(false), 2500);
    publicLookup(url.hostname, { all: true }, (error) => {
      clearTimeout(timeout);
      resolve(!error);
    });
  });
}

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
