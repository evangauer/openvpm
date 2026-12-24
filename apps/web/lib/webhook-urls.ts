import { BlockList, isIP } from "node:net";

// Match the webhooks.url column so invalid input fails before DNS or storage.
export const WEBHOOK_URL_MAX_LENGTH = 512;

// Customer-defined destinations must be public on every deployment. Exclude
// special-use space as well as private networks and cloud platform services.
const specialV4 = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  specialV4.addSubnet(network, bits);
}
specialV4.addAddress("168.63.129.16"); // Azure platform virtual IP

// Only global unicast. This also excludes mapped IPv4, local and translation
// addresses. Remove protocol assignments, documentation and 6to4 space.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const specialV6 = new BlockList();
specialV6.addSubnet("2001::", 23, "ipv6");
specialV6.addSubnet("2001:db8::", 32, "ipv6");
specialV6.addSubnet("2002::", 16, "ipv6");
specialV6.addSubnet("3fff::", 20, "ipv6");

export function isPublicWebhookAddress(address: string): boolean {
  if (address.includes("%")) return false;
  switch (isIP(address)) {
    case 4:
      return !specialV4.check(address);
    case 6:
      return (
        globalV6.check(address, "ipv6") && !specialV6.check(address, "ipv6")
      );
    default:
      return false;
  }
}

export function parseWebhookDeliveryUrl(value: string): URL | null {
  if (!value || value.length > WEBHOOK_URL_MAX_LENGTH) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password || url.port === "0") return null;

    // WHATWG parsing canonicalizes numeric hosts. Node skips DNS lookup for
    // literals, so check those here even when delivering an old subscription.
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host)) return isPublicWebhookAddress(host) ? url : null;

    const name = host.replace(/\.$/, "");
    if (
      !name.includes(".") ||
      /(^|\.)(localhost|local|internal|home\.arpa)$/.test(name)
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

export function isWebhookDeliveryUrl(value: string): boolean {
  return parseWebhookDeliveryUrl(value) !== null;
}
