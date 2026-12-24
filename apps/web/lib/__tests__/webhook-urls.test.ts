import { describe, expect, it } from "vitest";
import { WEBHOOK_URL_MAX_LENGTH, isWebhookDeliveryUrl } from "../webhook-urls";

describe("webhook URL validation", () => {
  it.each([
    "https://example.com/openvpm",
    "http://hooks.example.com:8080/hook",
    "https://8.8.8.8/hook",
    "https://[2606:4700:4700::1111]/hook",
  ])("allows public HTTP and HTTPS destinations (%s)", (url) => {
    expect(isWebhookDeliveryUrl(url)).toBe(true);
  });

  it.each([
    "ftp://example.com/openvpm",
    "mailto:ops@example.com",
    "https://user:password@example.com/",
    "http://localhost:3001/webhook",
    "http://host.localhost./",
    "http://printer.local/",
    "https://intranet/",
    "http://0.0.0.0/",
    "http://127.1/",
    "https://10.0.1.1/",
    "https://100.64.0.1/",
    "http://169.254.1.1/",
    "http://172.31.0.2/",
    "https://192.168.1.1/",
    "http://198.18.1.1/",
    "https://224.1.2.3/",
    "http://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[fc00::10]/",
    "http://[fe80::1]/",
    "https://[2001:db8::1]/",
    "https://[2002::1]/",
  ])("rejects non-public or invalid destinations (%s)", (url) => {
    expect(isWebhookDeliveryUrl(url)).toBe(false);
  });

  it("uses the storage limit for webhook URLs", () => {
    expect(WEBHOOK_URL_MAX_LENGTH).toBe(512);
    const atLimit = "https://example.com/".padEnd(WEBHOOK_URL_MAX_LENGTH, "a");
    expect(isWebhookDeliveryUrl(atLimit)).toBe(true);
    expect(isWebhookDeliveryUrl(atLimit + "a")).toBe(false);
  });
});
