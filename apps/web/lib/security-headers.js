const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  [
    "script-src 'self' 'unsafe-inline'",
    process.env.NODE_ENV === "development" ? "'unsafe-eval'" : null,
    "https://va.vercel-scripts.com",
  ]
    .filter(Boolean)
    .join(" "),
  "connect-src 'self' https://app.openvpm.com https://vitals.vercel-insights.com https://va.vercel-scripts.com",
  "worker-src 'self' blob:",
  process.env.NODE_ENV === "production" ? "upgrade-insecure-requests" : null,
]
  .filter(Boolean)
  .join("; ");

// The microphone stays off for the whole app unless Scribe is switched on for
// this deployment. Scribe records the visit from the clinic's own origin only.
const microphonePolicy =
  process.env.NEXT_PUBLIC_SCRIBE_ENABLED?.trim() === "true"
    ? "microphone=(self)"
    : "microphone=()";

const securityHeaders = [
  {
    key: "Content-Security-Policy",
    value: contentSecurityPolicy,
  },
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    key: "X-Frame-Options",
    value: "DENY",
  },
  {
    key: "X-XSS-Protection",
    value: "1; mode=block",
  },
  {
    key: "Referrer-Policy",
    value: "strict-origin-when-cross-origin",
  },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  {
    key: "Permissions-Policy",
    value: `camera=(), ${microphonePolicy}, geolocation=(), payment=(), usb=(), interest-cohort=()`,
  },
];

const capabilityHeaders = [
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
  { key: "Cache-Control", value: "private, no-store, max-age=0" },
];

// Public visit forms (/f/<link>) are meant to be embedded in a clinic's own
// website, so they alone may be framed by any site. Everything else keeps
// frame-ancestors 'none' and X-Frame-Options: DENY. The forms take no
// session cookie and show nothing but the clinic's questions.
const embeddableContentSecurityPolicy = contentSecurityPolicy.replace(
  "frame-ancestors 'none'",
  "frame-ancestors *",
);

const embeddableFormHeaders = [
  ...securityHeaders
    .filter(({ key }) => key !== "X-Frame-Options")
    .map((header) =>
      header.key === "Content-Security-Policy"
        ? { key: header.key, value: embeddableContentSecurityPolicy }
        : header,
    ),
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
];

function applyHeaders(response, headers) {
  for (const { key, value } of headers) {
    response.headers.set(key, value);
  }
  return response;
}

function applySecurityHeaders(response) {
  return applyHeaders(response, securityHeaders);
}

function applyCapabilitySecurityHeaders(response) {
  applySecurityHeaders(response);
  return applyHeaders(response, capabilityHeaders);
}

function applyEmbeddableFormHeaders(response) {
  response.headers.delete("X-Frame-Options");
  return applyHeaders(response, embeddableFormHeaders);
}

module.exports = {
  applyCapabilitySecurityHeaders,
  applyEmbeddableFormHeaders,
  embeddableFormHeaders,
  capabilityHeaders,
  contentSecurityPolicy,
  securityHeaders,
  applySecurityHeaders,
};
