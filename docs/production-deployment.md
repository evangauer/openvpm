# Running OpenVPM as a hosted service

This runbook is for operators who run OpenVPM as a hosted, multi-clinic
service: many clinics sign up on one deployment, pay a subscription, and share
one database cluster. A single clinic running its own copy should follow the
self-hosting guide in the [README](../README.md) instead and can skip
everything here that is marked hosted-only.

OpenVPM has two operating modes:

- **Self-host:** leave `HOSTED_BILLING_ENABLED` unset. Hosted billing gates and
  usage metering are disabled, and Stripe subscription variables are optional.
- **Hosted service:** set `HOSTED_BILLING_ENABLED=true`. Trials, the read-only
  lapsed state, usage metering, Stripe subscription management, and the hosted
  readiness checks in `/api/health` are active.

This boundary is intentional. Do not add hosted-only requirements to the
self-host path.

Examples below use `https://app.example.com` for the app and
`https://demo.example.com` for an optional public demo. Replace them with your
own origins.

Before a clinic moves real work onto the service, review the
[clinic readiness boundary](clinic-pilot-readiness.md) for what OpenVPM does
and does not support today.

## Tenant Database Model

A hosted deployment uses one Postgres database cluster, not one physical
database per clinic. A new clinic never has to create or configure a database.

On signup, the app creates:

- a `practices` row for the clinic tenant;
- a primary `locations` row;
- the owner `users` row with the admin role;
- default appointment types, rooms, and services;
- trial metadata; and
- sample clients, patients, and appointments for first-run exploration.

Every tenant-scoped table stores `practice_id`. Authenticated requests run
through `withTenant()`, which sets `app.current_practice_id` for that request.
Production should connect as the least-privilege `openpims_app` database role
and run:

```sh
pnpm db:migrate
OPENPIMS_APP_DB_PASSWORD='<strong-password>' pnpm db:rls
OPENPIMS_APP_DB_PASSWORD='<same-password>' pnpm db:rls:test
```

`pnpm db:migrate` applies the committed Drizzle migrations from
`packages/db/drizzle`. Do not use `pnpm db:push` in production; it is for
disposable local or demo databases where schema drift is acceptable.
`pnpm db:rls` then applies the Postgres row-level security policies from
`packages/db/rls/enable-rls.sql`. Application filters and RLS work together:
queries filter by `practiceId`, and RLS rejects cross-practice reads and writes
if a bug misses a filter. The RLS scripts trim `OPENPIMS_APP_DB_PASSWORD` and
reuse it for live verification, so a whitespace-only value fails closed and
`db:rls:test` connects with the same credential you put in `DATABASE_URL`.

`DATABASE_POOL_MAX` sets how many connections a server instance uses for
requests (10 by default). Set it on serverless platforms where many instances
share a connection pooler. Rate limits, usage records, and other work that must
be saved on its own while a request is still running get their own connections,
so that requests can't wait for each other forever: usually up to 3 more per
instance. Count those in when you compare with the pooler's limit. Pooled
connections (for example a transaction pooler on port 6543) automatically
disable prepared statements.

Always apply migrations before deploying the code that needs them.

## Required Hosted Env

Set these on the hosted app deployment. [`.env.example`](../.env.example)
describes every variable; the hosted-only growth and billing flags are grouped
at its end.

```env
HOSTED_BILLING_ENABLED=true
HOSTED_NO_CARD_TRIAL=false
NEXTAUTH_URL=https://app.example.com
NEXT_PUBLIC_APP_URL=https://app.example.com
NEXTAUTH_SECRET=... # `openssl rand -base64 32`; production refuses published or <32-char values
DATABASE_URL=...    # connects as openpims_app
# Release lock. Set only to the exact approved 40-character commit, redeploy
# that revision, then clear or rotate it. See "Release lock" below.
PRODUCTION_RELEASE_SHA=

STRIPE_SECRET_KEY=...
STRIPE_WEBHOOK_SECRET=...
STRIPE_CONNECT_WEBHOOK_SECRET=...
# Optional platform fee on clinic client payments, in basis points. Default 0.
STRIPE_CONNECT_APPLICATION_FEE_BPS=
STRIPE_SUBSCRIPTION_WEBHOOK_SECRET=...
STRIPE_PRICE_CLOUD_LOCATION=...
STRIPE_PRICE_CLOUD_LOCATION_ANNUAL=...
STRIPE_TAX_ENABLED=true

# Use either a complete S3-compatible group or a dedicated private Vercel Blob
# store. The primary and replica must never point to the same store.
FILE_STORAGE_PROVIDER=s3 # or vercel_blob
BLOB_READ_WRITE_TOKEN= # required only for vercel_blob
S3_ENDPOINT=...
S3_ACCESS_KEY=...
S3_SECRET_KEY=...
S3_BUCKET=...
S3_REGION=...

# Independent recovery storage. Stage a complete group with execution disabled,
# then enable a small set of practices once bucket controls pass.
FILE_REPLICA_REQUIRED=false
FILE_REPLICA_ENABLED=false
FILE_REPLICA_ALL_PRACTICES=false
FILE_REPLICA_PRACTICE_IDS=
FILE_REPLICA_PROVIDER=s3 # or vercel_blob
FILE_REPLICA_BLOB_READ_WRITE_TOKEN= # dedicated replica token for vercel_blob
FILE_REPLICA_S3_ENDPOINT=
FILE_REPLICA_S3_ACCESS_KEY=
FILE_REPLICA_S3_SECRET_KEY=
FILE_REPLICA_S3_BUCKET=
FILE_REPLICA_S3_REGION=

RESEND_API_KEY=...
RESEND_WEBHOOK_SECRET=...
EMAIL_PREFERENCE_IDENTITY_SECRET=... # current `openssl rand -base64 32` recipient-identity key
EMAIL_PREFERENCE_IDENTITY_SECRET_PREVIOUS= # exact former key only during a registered identity rotation
EMAIL_PREFERENCE_SIGNING_SECRET=... # rotatable `openssl rand -base64 32`; do not reuse another secret
EMAIL_PREFERENCE_SIGNING_SECRET_PREVIOUS= # comma-separated former signing keys retained for delivered links
EMAIL_PREFERENCE_BASE_URL=https://app.example.com
EMAIL_SUPPORT_ADDRESS=support@example.com
EMAIL_COMPANY_ADDRESS=...
MESSAGING_PROVIDER=telnyx
TELNYX_API_KEY=...
TELNYX_PUBLIC_KEY=...
MESSAGING_REGISTRATION_ENCRYPTION_KEY=... # openssl rand -base64 32
MESSAGING_PROVISIONING_ENABLED=false
MESSAGING_PROVISIONING_PRACTICE_IDS= # comma-separated approved practice UUIDs
MESSAGING_SENDING_ENABLED=false
MESSAGING_SENDING_PRACTICE_IDS= # comma-separated approved practice UUIDs
MESSAGING_SENDING_LOCATION_IDS= # comma-separated approved location UUIDs
AI_MODEL=gemini-3.5-flash
GOOGLE_VERTEX_PROJECT=...
GOOGLE_VERTEX_LOCATION=global
GCP_PROJECT_NUMBER=...
GCP_SERVICE_ACCOUNT_EMAIL=... # dedicated least-privilege Vertex caller
GCP_WORKLOAD_IDENTITY_POOL_ID=vercel
GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID=vercel
OPS_ALERT_WEBHOOK_URL=...
CRON_SECRET=...
CRON_HEARTBEAT_URL=...
CRON_HEARTBEAT_FILE_REPLICAS_URL=...
PLATFORM_ADMIN_EMAILS=... # operators allowed into the cross-tenant /admin dashboard, once each address is confirmed
```

`STRIPE_PRICE_CLOUD_USER` and `STRIPE_PRICE_CLOUD` are legacy-only. They must
not be used for new checkout or required hosted readiness.

### Origins built into the code

A few hosted behaviors still name the reference deployment's origins in code.
If you run your own hosted service, change these to your origins before you
deploy:

- `CANONICAL_EMAIL_PREFERENCE_BASE_URL` in `apps/web/lib/email-preferences.ts`
  (hosted readiness requires `EMAIL_PREFERENCE_BASE_URL` to equal it);
- the `connect-src` list in `apps/web/lib/security-headers.js`;
- the demo-to-app funnel origins in `apps/web/lib/track-funnel-event.ts`,
  `apps/web/app/api/demo-access/route.ts`, and
  `apps/web/app/api/funnel-event/route.ts` (or set
  `NEXT_PUBLIC_FUNNEL_ENDPOINT`);
- the newsletter origins in `apps/web/lib/growth/newsletter-http.ts`; and
- the email brand defaults in `packages/email/src/brand.ts` (or set
  `EMAIL_COMPANY_NAME`, `EMAIL_SUPPORT_ADDRESS`, `EMAIL_LOGO_URL`, and
  `NEXT_PUBLIC_APP_URL`).

### Plan and pricing

The plan copy, prices, and included monthly allowances that clinics see are
defined in `apps/web/lib/billing/catalog.ts` and `apps/web/lib/billing/plans.ts`
(by default a flat monthly or annual price per active location with unlimited
staff, including 300 AI actions, 300 Scribe minutes, and 1,000 outbound text segments per location per month). Create Stripe prices
that match what those files show, or change both together.

For each subscription account, keep the old monthly price ID in
`STRIPE_PRICE_CLOUD_LOCATION_PREVIOUS` for webhook and quantity sync. Set
`STRIPE_PRICE_CLOUD_LOCATION` to a new USD $99 monthly licensed price and
`STRIPE_COUPON_FIRST_MONTH` to a 99% off coupon with duration `once` covering
the Cloud product. Use the `STRIPE_OPENVPM_` prefix for the dedicated account.
Keep `HOSTED_NO_CARD_TRIAL=false`. Leave existing subscriptions in place.
Verify in a sandbox that the first monthly invoice is $0.99 per location
before tax and the renewal is $99. Annual checkout charges $790 up front.
Canceled signups can resume in Settings → Plan & Billing.

The first-month price is for a clinic's first subscription: a new clinic, or one
whose free trial ended without one. `firstMonthOfferAvailable` in
`apps/web/lib/billing/first-month-offer.ts` holds that rule for both Checkout and
the billing page. Checkout marks these subscriptions with `offer: first_month` in
their Stripe metadata. While that first month runs:

- The daily `billing-lifecycle` job emails the clinic twice before the first
  regular charge, a little over a week ahead and again three to four days
  ahead, with the date, the amount, and how to cancel. If a location is added
  or closed after a notice, the next run sends the new amount. Visa and
  Mastercard require notice before a low first period renews at a higher price,
  so keep this job and email delivery running.
- The first receipt states the next charge.
- A location added before the renewal joins the bill at the renewal, with no
  prorated charge at the regular price.

After any price change, check `/api/health` on the new build before promoting
it. Billing fails there while a setting signup needs is missing, or while the
current and previous monthly prices are the same.

### Release lock

Every Vercel Production build fails closed unless `PRODUCTION_RELEASE_SHA`
exactly matches `VERCEL_GIT_COMMIT_SHA` (see `apps/web/scripts/vercel-build.sh`),
and then waits until the database schema matches the revision. A merge to the
production branch creates a candidate; it is not an approval.

Keep **Automatically expose System Environment Variables** enabled so
`VERCEL_GIT_COMMIT_SHA` is available. Changing a Vercel environment variable
does not alter an existing deployment; the lock is evaluated only in a new or
redeployed build.

1. Apply migrations for the exact commit you intend to release, followed by
   `pnpm db:rls` and a drift check (`pnpm db:drift`). The repository's
   **Apply migrations** workflow does this for a named commit.
2. Set `PRODUCTION_RELEASE_SHA` to that commit on each production project and
   redeploy that exact commit.
3. Verify `/api/health` and a short smoke test before recording the release.
4. Clear or rotate the value so the approval cannot apply to a later commit.

See [repository-governance.md](repository-governance.md) for the review and
promotion model.

### NEXTAUTH_SECRET strength and rotation

Production refuses to sign anyone in when `NEXTAUTH_SECRET` is missing, is a
placeholder published in this repository, or is shorter than 32 characters:
pages show a setup notice, session-backed APIs return `503`, and `/api/health`
fails the `authSecret` check. Stripe, Telnyx, and Resend webhooks, cron jobs,
`/api/v1` API-key routes, calendar feeds, unsubscribe links, and the SMS program
pages keep running, because they authenticate with their own credentials.

**Temporary override for a short secret.** If a deployment already runs on a
private secret shorter than 32 characters, set
`OPENVPM_ALLOW_SHORT_AUTH_SECRET=1` so sign-in keeps working while a rotation is
scheduled. It never excuses a missing or published secret, one shorter than 10
characters, or an obvious word like `secret`. While it is active the app logs
the reason at startup and `/api/health` reports `authSecret` as an advisory
check. Treat it as a short-lived exception: anyone can test guesses against a
short secret offline.

To rotate:

1. Generate a new secret: `openssl rand -base64 32`.
2. Set it as `NEXTAUTH_SECRET` on every production project (app and demo), and
   remove `OPENVPM_ALLOW_SHORT_AUTH_SECRET`.
3. Redeploy through the [release lock](#release-lock).
4. Confirm `/api/health` no longer lists `authSecret`.
5. Expect every staff member to be signed out once.
6. Re-send outstanding invoice payment links and demo access links; they are
   signed with this secret. Patient-portal sign-in links and sessions are stored
   tokens and are not affected.

`PORTAL_SESSION_SECRET` is optional and keys client-portal request metadata. If
it is set but short or a published placeholder, production ignores it, uses
`NEXTAUTH_SECRET` instead, logs a warning, and reports a `portalSessionSecret`
advisory in `/api/health`. Replace it with `openssl rand -base64 32` or remove
it.

### File storage and replicas

Any nonblank `FILE_REPLICA_*` value starts the replica readiness gate. Partial
storage configuration makes `/api/health` fail, and a complete configuration
must point to a different endpoint and bucket from primary storage. Credentials
alone do not copy data. `FILE_REPLICA_ENABLED=true` additionally requires either
an exact comma-separated UUID list in `FILE_REPLICA_PRACTICE_IDS` or
`FILE_REPLICA_ALL_PRACTICES=true`, never both. Start with a few practices and
expand after a recovery drill. Follow
[file-object-recovery-runbook.md](file-object-recovery-runbook.md) for bucket
controls, backfill, alert thresholds, and the destructive drill required before
setting `FILE_REPLICA_REQUIRED=true`.

### Texting (SMS)

Telnyx is the hosted SMS default. `TELNYX_PUBLIC_KEY` is required for the public
webhook to verify inbound SMS and delivery-status callbacks. Set a dedicated
32-byte `MESSAGING_REGISTRATION_ENCRYPTION_KEY` before collecting clinic A2P
registration details. Clinic sends use the per-location profile and number
stored after the location completes texting setup. `TELNYX_MESSAGING_PROFILE_ID`
and `TELNYX_FROM_NUMBER` are optional fallbacks for development calls that do
not specify a location; do not point them at an individual clinic to satisfy
readiness checks. The platform-admin SMS configuration card identifies which
credential shape is invalid without returning any secret value.

Texting has three independent, default-off switches:

- `MESSAGING_PROVISIONING_ENABLED` opens the fee-bearing number and carrier
  registration actions. Hosted number orders also require the clinic's practice
  UUID in `MESSAGING_PROVISIONING_PRACTICE_IDS`. Messaging profiles created by
  OpenVPM enforce a $10.00 daily Telnyx spend limit and smart encoding; review
  that cap before expanding.
- `MESSAGING_INBOUND_ENABLED` lets signed provider callbacks project into clinic
  records. Keep it off until the durable inbound event inbox and its recovery
  drill have been validated on your deployment.
- `MESSAGING_SENDING_ENABLED` allows outbound sends. A hosted send also requires
  the practice UUID in `MESSAGING_SENDING_PRACTICE_IDS` and the exact location
  UUID in `MESSAGING_SENDING_LOCATION_IDS`; one enabled location per practice is
  permitted. Missing, ambiguous, inactive, or partial state makes no provider
  call.

These are hosted-only and do not gate intentional self-host messaging. While
all three are off and the allowlists are empty, the SMS entry in `/api/health`
is advisory. The first rollout signal makes the provider selection, API key,
webhook key, registration encryption key, and a single-clinic scope
release-blocking, and health rejects placeholder credentials (the Telnyx v2 key
must use the `KEY_` format; the Ed25519 webhook key and registration key must
decode to 32 bytes). Use the Telnyx connection check in the platform-admin SMS configuration
card to verify that the deployed key can read phone-number inventory.

**Internal staff pilot.** Dedicate one hosted practice and location to the
business that owns the staff test program. Before saving its registration, set
`OPENVPM_SMS_STAFF_PILOT_PRACTICE_ID` to that practice UUID. Keep
`OPENVPM_SMS_STAFF_PILOT_RECIPIENTS` private and list only explicitly
designated test handsets, comma-separated in full +1 format. Create one
synthetic contact per handset. Save the business’s own carrier registration.
The program type is fixed when the record is first saved.

After carrier approval, number assignment and the usual launch checks, open
the practice’s public SMS opt-in page. Each participating staff member reads
the disclosure and texts START from their designated handset to the published
sender. The Inbox offers three fixed test-account messages. Each send checks
the current roster, verified sender, template, handset consent and opt-out
state. Existing clinic consent, free-form replies, reminders and operator
resends cannot authorize a pilot message. Removing a handset from the roster
blocks subsequent sends. STOP remains effective for every handset.

**Activating a clinic.** Provider profiles are created disabled. In the
platform-admin queue:

1. Reconcile the brand as `VERIFIED` or `VETTED_VERIFIED`, the campaign as
   `MNO_PROVISIONED`, and the number assignment as `ASSIGNED`. Telnyx sets the
   separate campaign lifecycle field to `ACTIVE` when a campaign is created.
2. Select **Inspect profile**. OpenVPM reads the exact profile, number, brand,
   campaign, and assignment; the profile must have the canonical v2 webhook, a
   US-only destination allowlist, smart encoding, and the enforced daily cap.
3. Confirm the every-five-minute `sms-provider-events` heartbeat, an empty
   provider-event queue, and a healthy `sms-operations` heartbeat. Set
   `MESSAGING_INBOUND_ENABLED=true`, select **Enable provider profile**, and
   confirm. OpenVPM installs and reads back the clinic-branded START, STOP, and
   HELP rules, then reads every prerequisite back and leaves the clinic sender
   off. Unreviewed provider-event evidence blocks activation.
4. Add exactly one practice and location to the sending allowlists and set
   `MESSAGING_SENDING_ENABLED=true`.
5. Within 15 minutes of the provider readback, a clinic admin enables the
   location sender. An expired attestation blocks the switch; inspect the
   profile again rather than bypassing the gate.
6. Validate with a current, consented client workflow: delivered outbound
   message, an inbound reply, HELP, STOP plus a blocked resend, START plus
   restored consent, one reminder, usage metering, and empty reconciliation
   queues.

To stop texting, turn global sending off first, clear both sending allowlists,
disable the clinic sender, and finally select **Disable provider profile**.
Provider deactivation closes the database gate before contacting Telnyx.

Telnyx callbacks acknowledge signed events after the database commits them.
The app then applies them to the inbox, consent records, or delivery history.
A pending STOP immediately blocks sends to that recipient. If a function exits
after acknowledgement, the scheduled worker picks up the committed event.

**Monitoring.** `/api/cron/sms-provider-events` (every five minutes) is the only
scheduled writer of provider-event projections; it never sends a message or
changes a provider profile. `/api/cron/sms-operations` (every 15 minutes) is
read-only and sends one bounded, PHI-free alert only when it finds an exception:

- **P0, enabled but unsafe:** an enabled location with missing or inactive
  registration or provider state, identity drift, more than one enabled location
  for a practice, unsafe provider inspection results, or a quarantined provider
  event or unreviewed identity conflict. Turn sending off, clear the
  allowlists, disable the sender, and investigate before reactivating.
- **P1, carrier or profile attention:** failed, suspended, or action-required
  registration; a submission lock older than 15 minutes; carrier work idle for
  24 hours; an expired activation attestation or drifted provider state.
- **P1, send and delivery operations:** send-attempt exceptions after 15
  minutes, delivery exceptions or accepted sends without final provider evidence
  after 60 minutes, and provider-event work pending for more than 15 minutes.

Use the platform-admin queues and the **SMS evidence recovery** console to
resolve each item with the action its durable evidence supports. Every
resolution appends an immutable row; provider evidence is never edited.
Alerts contain only counts and reason codes, never phone numbers, message
bodies, names, or raw provider payloads. Authenticated delivery callbacks are
stored in the append-only `sms_delivery_events` ledger with normalized fields
only. When an account closes, the closure procedure purges its SMS history after
the export period; see [backup-restore-runbook.md](backup-restore-runbook.md).

For a Twilio fallback deployment, set `MESSAGING_PROVIDER=twilio` and provide
`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_PHONE_NUMBER` instead of
the Telnyx variables. Every Twilio send uses the canonical
`/api/webhooks/twilio` status callback.

Self-hosted external SMS must set `MESSAGING_REGISTERED_DISPLAY_NAME` to the
clinic name approved on the provider's active campaign. Hosted sends instead
require an active, provider-matching `messaging_registrations` row.

### AI

Hosted AI defaults to stable `gemini-3.5-flash` through Google Cloud Vertex AI.
Set the project and workload-identity values shown above; `/api/health` fails
closed when any one is absent. On Vercel, configure the team's OIDC issuer in
Google Cloud workload identity federation and bind only your production
deployment's subject (`owner:<team>:project:<project>:environment:production`)
to a dedicated service account with the Vertex AI invocation role. The app
exchanges Vercel's signed runtime token for short-lived Google credentials;
do not create or store a Google private key in Vercel. Configure the Google Cloud
data-governance controls your clinic-data policy requires before enabling AI.
Do not substitute an AI Studio / Gemini Developer API key: OpenVPM sends
veterinary chart context, and that API's terms do not permit use in clinical
practice. If you explicitly select a Claude `AI_MODEL`, `ANTHROPIC_API_KEY`
remains supported.

### Scribe

Scribe (visit recording to a SOAP draft) stays off until all of these are true.
See [scribe.md](scribe.md) for what it stores.

1. The speech-to-text and drafting providers' data terms allow clinic audio and
   transcripts (no training, no retention).
2. Migrations are applied before the build that contains Scribe is deployed.
3. `SCRIBE_PRACTICE_IDS` lists the first clinics (start with a test clinic).
   Then set `NEXT_PUBLIC_SCRIBE_ENABLED=true` and the speech-to-text settings,
   and redeploy: the switch is read at build time.
4. An administrator of each listed clinic turns Scribe on under **All tools**.

To roll back, set `NEXT_PUBLIC_SCRIBE_ENABLED=false` and redeploy. The daily
`rate-limit-cleanup` job deletes remaining transcripts within two days.

For local or staging signup tests without real email delivery, set
`OPENVPM_EXPOSE_AUTH_LINKS=true`. This shows the verification link after signup.
Never enable it in production.

## Email Setup

Resend sends transactional email and posts delivery callbacks back to OpenVPM so
bounces, spam complaints, and provider suppressions can fail closed before
future client email sends.

`EMAIL_SUPPORT_ADDRESS` is used as lifecycle email Reply-To and footer contact
address. `EMAIL_COMPANY_ADDRESS` is rendered in hosted email footers. Both gate
hosted readiness so production emails do not fall back to local/dev defaults.
`EMAIL_COMPANY_NAME` and `EMAIL_LOGO_URL` optionally brand the footer and header.
`EMAIL_FROM` overrides the sender address.

`EMAIL_PREFERENCE_IDENTITY_SECRET` is the current HMAC identity key for PII-free
recipient hashes. `EMAIL_PREFERENCE_SIGNING_SECRET` signs new durable
unsubscribe links. To rotate the signing key, move the former key into the
comma-separated `EMAIL_PREFERENCE_SIGNING_SECRET_PREVIOUS` list before
installing the new key, and keep former keys for as long as delivered links must
work. Keep both kinds of key separate from each other and from
`NEXTAUTH_SECRET`.

#### Diagnose a deployment before changing email settings

If readiness reports a mismatched identity key, keep optional sends paused.
From `apps/web`, set `DIAGNOSE_DATABASE_URL` through your secret manager for
the intended database. Use an authorized connection with complete visibility
of the four platform email tables. Supply the known configurations in
environment variables. Pass **only their names** on the command line.

```sh
pnpm email-identity:diagnose --candidate CONFIG_A --candidate CONFIG_B
```

The command runs a read-only transaction. It never registers a key, changes
preferences or sends mail. It prints aggregate counts and the positions of
matching configurations, starting at 1. For example, `currentMatches: [2]`
identifies `CONFIG_B`. No key, fingerprint or recipient identifier is printed.
An active opt-out count includes delivery suppressions.

| Result | What to do |
| --- | --- |
| `candidate_matches` (exit 0) | Verify the deployment and configuration with the owner. Check readiness, unsubscribe handling and suppressions before resuming sends. A match alone does not establish delivery readiness. |
| `rotation_in_progress` (exit 2) | Compare both match lists with the registered rotation. Preserve both keys and consult the rotation owner. |
| `review_required` (exit 2) | Stop. Some history or configuration is inconsistent with the registry, even if a candidate matched. Preserve the data for review. |
| `registry_empty`, `no_match_no_history` or `no_match_with_history` (exit 2) | Verify the database and locate the registered configuration. An empty result does not authorize resetting a key or deleting records. |
| No report (exit 1) | Check the supplied names, database access and row visibility. Ask the database owner to run the check if row security is active. Leave policies intact. |

#### Rotate the identity key

Identity-key rotation is a separate, fail-closed operation. Deploy the
dual-key-capable schema and application while the existing key remains current
and `EMAIL_PREFERENCE_IDENTITY_SECRET_PREVIOUS` is unset. Prepare a deployment
with the new key as current and the exact former key as previous, but do not
promote it yet. Then, in one database-owner transaction, register the new
fingerprint:

```sql
BEGIN;
SELECT pg_advisory_xact_lock(
  hashtextextended('openvpm-platform-email-identity-rotation', 0)
);
UPDATE platform_email_identity
SET identity_key_fingerprint = '<new-fingerprint>',
    previous_identity_key_fingerprint = '<former-fingerprint>',
    rotation_started_at = now()
WHERE key_slot = 1
  AND identity_key_fingerprint = '<former-fingerprint>'
  AND previous_identity_key_fingerprint IS NULL
RETURNING key_slot, identity_key_fingerprint,
          previous_identity_key_fingerprint, rotation_started_at;
COMMIT;
```

Roll back unless the update returns slot 1 exactly once. Then promote the
prepared deployment and verify `/api/health`. Deployments whose keys do not
match the registry stop preference reads, sends, and writes. Keep the former key
configured until legacy links have expired and a reviewed retirement migration
is ready; deleting it early makes readiness fail closed.

`EMAIL_PREFERENCE_BASE_URL` must be the canonical HTTPS app origin in every
hosted deployment, including a demo, so recipient choices are written to one
database. See [Origins built into the code](#origins-built-into-the-code).
Optional platform email fails closed when preference configuration is missing
or invalid; security, receipt, and service email is unaffected.

Webhook endpoint:

```text
https://app.example.com/api/webhooks/resend
```

Subscribe to:

- `email.delivered`
- `email.bounced`
- `email.complained`
- `email.failed`
- `email.suppressed`

Store this endpoint secret as `RESEND_WEBHOOK_SECRET`.

### Optional hosted growth email

The hosted build includes several default-off email programs for clinics that
sign up but have not finished setting up. None run on self-hosted deployments.
All but the come-back offer and the tool update are prospective: set the `*_ENABLED` flag and an
exact ISO `*_ROLLOUT_AT` timestamp, and only clinics or leads whose trigger
happens after that time are eligible. Every send goes through the shared preference and
suppression gate with a versioned idempotency key, re-checks eligibility under
the send lock, and never includes patient data.

| Program | Variables | What it sends |
| --- | --- | --- |
| Setup recovery | always on when hosted | Up to two setup nudges to a stalled clinic's verified admin (`/api/cron/setup-recovery`, daily) |
| First clinic win | `FIRST_CLINIC_WIN_ENABLED`, `FIRST_CLINIC_WIN_ROLLOUT_AT` | A note after the clinic's first real completed visit |
| Checkout recovery | `CHECKOUT_RECOVERY_ENABLED`, `CHECKOUT_RECOVERY_ROLLOUT_AT` | Up to four plain-text follow-ups to registrations that never started a trial; unverified addresses get two |
| Customer lifecycle | `CUSTOMER_LIFECYCLE_ENABLED`, `CUSTOMER_LIFECYCLE_ROLLOUT_AT` | Team-invite nudge, trial win-back, adoption tips, and a periodic Net Promoter question |
| Come-back offer | `COMEBACK_OFFER_ACTIVE_AT`, `COMEBACK_OFFER_OTHERS_AT` | One email, once, to clinics that left without subscribing before the first-month price existed; sent by the customer lifecycle job |
| Demo follow-up | `DEMO_FOLLOWUP_ENABLED`, `DEMO_FOLLOWUP_ROLLOUT_AT`, `LEAD_CAPTURE_SECRET` | Up to four notes to demo visitors who gave an email, never more than the demo gate disclosed |
| Build follow-up | `BUILD_FOLLOWUP_ENABLED`, `BUILD_FOLLOWUP_ROLLOUT_AT` | A resume link and one offer of help after someone saves a guided signup by email |
| Newsletter | `NEWSLETTER_SIGNUP_ENABLED`, `NEWSLETTER_FOLLOWUP_ENABLED`, `NEWSLETTER_FOLLOWUP_ROLLOUT_AT` | Confirmed newsletter signup and paced welcome email; see [newsletter-subscriptions.md](newsletter-subscriptions.md) |
| Tool update | `TOOL_UPDATE_AT`, `TOOL_UPDATE_PREVIEW_TO`, `LEAD_CAPTURE_SECRET` | News of a new tool, once, to people who left their email on the website to hear about them |

The come-back offer looks back, so it starts on ISO dates you choose. From
`COMEBACK_OFFER_ACTIVE_AT` it goes to trial clinics that added their own clients
and visits, and from `COMEBACK_OFFER_OTHERS_AT` to the rest. Leave the first
blank to keep it off, or the second blank to hold the rest. Each group closes
two weeks after its date. At most 40 emails go out a day, so a longer list takes
several days. It leaves out clinics that were here in the 30 days before the
first date, chose to self-host, already said why they stopped, were told an
earlier email was the last one, or signed up with an address nobody confirmed.
Once the first date is set, every run logs a `[comeback-offer]` line with counts
of who is waiting, left out, emailed, and subscribed.

The tool update goes to people who asked for it. The website sends each address
to `/api/growth/leads` with `LEAD_CAPTURE_SECRET`, and the app keeps when they
asked and which promise they saw. Set `TOOL_UPDATE_AT` to the ISO time the email
should start going out. Everyone who asked before then gets it once, at most 40
a day, within two weeks. It leaves out anyone who unsubscribed or already has an
account. `TOOL_UPDATE_PREVIEW_TO` gets the same email within an hour of the
deployment, whatever the date. Every run logs a `[tool-update]` line with counts
of who is waiting and emailed. For the next tool, write its email in
`packages/email` and change the tool name in `apps/web/lib/growth/tool-update.ts`.

Personal follow-ups use `GROWTH_SENDER_NAME` as the display name and
`GROWTH_SENDER_REPLY_TO` as the reply inbox; `GROWTH_BOOKING_URL` adds an
optional scheduling link. Answers to the signed `/feedback/stop-reason` and
`/feedback/nps` pages, and other hand-raises, post to `LEAD_ALERT_WEBHOOK_URL`
when it is set. Feedback links are signed with `EMAIL_PREFERENCE_SIGNING_SECRET`
and only preselect an answer, so link scanners never submit one.

New visitors to `/register` and `/start` get the same single-page signup.
Hosted clinics can reopen a saved build or use `/start?walkthrough=1` for
the guided setup. The legacy `HOSTED_BUILDER_PERCENT` setting still affects
experiment reporting but no longer routes visitors.

`HOSTED_PREVIEW_PERCENT` defaults to 0 and assigns a stable share of
card-required signups to a 72-hour preview using the anonymous visitor ID.
Email, texting, AI, uploads, and payments wait for a card-backed trial.

## Stripe Setup

The server pins a Stripe API version (`apps/web/lib/stripe.ts`). Configure every
Dashboard webhook endpoint below to that same version before deploying an SDK
upgrade, then replay a signed test event for each subscribed event type.
Checkout uses Stripe's dynamic eligible payment methods; do not force a
card-only list. Invoice Checkout uses manual capture, so Stripe filters out
methods that cannot support authorization and capture.

Create one subscription product with these recurring prices:

- Location, monthly: env `STRIPE_PRICE_CLOUD_LOCATION` (flat per active
  location).
- Location, annual: env `STRIPE_PRICE_CLOUD_LOCATION_ANNUAL`. Annual billing is
  offered only when it is set.
- Three flat per-unit monthly overage prices, envs
  `STRIPE_PRICE_AI_ACTION_OVERAGE`, `STRIPE_PRICE_SCRIBE_MINUTE_OVERAGE` and
  `STRIPE_PRICE_TEXT_SEGMENT_OVERAGE`, each on its own meter.

`STRIPE_PRICE_AI_OVERAGE` and `STRIPE_PRICE_SMS_OVERAGE` are the earlier tiered
overage prices, kept only until subscription sync has replaced them.

### Included allowance and metered overage (Stripe Billing Meters)

Each location includes an allowance of AI actions, Scribe minutes and text
segments per usage period, on monthly and annual plans. The app computes the
allowance and reports only overage, to three Stripe meters. See
[usage-billing.md](usage-billing.md) for the rules, the exact meters and prices
to create, and the rollout from the earlier tiered prices.

Checkout shows one subscription item whose quantity is the number of active
locations, kept current by quantity sync. Subscription sync attaches the monthly
overage items after checkout, including on annual plans (flexible billing
mode). Leaving the overage price envs unset keeps usage and overage recorded
but unbilled.

Stripe Tax gates hosted readiness. Complete Stripe Tax registrations and the
origin address in Stripe, then set `STRIPE_TAX_ENABLED=true` so subscription
checkout collects billing address and tax IDs and Stripe calculates tax on the
subscription.
Client invoice payments stay on OpenVPM's already-totaled invoice amounts and
do not add Stripe Tax again.

Client invoice payment webhook endpoint:

```text
https://app.example.com/api/webhooks/stripe
```

Subscribe to:

- `checkout.session.completed`

Store this endpoint secret as `STRIPE_WEBHOOK_SECRET`.

### Stripe Connect for clinic-owned client payments

Clinics that bill pet owners by card use controller-configured connected
accounts with a full Stripe Dashboard. Stripe owns ongoing requirements
collection and negative-balance liability, and each clinic pays its own
processing fees. This is separate from the service subscription: subscription
charges settle to the operator's account, while client invoice payments are
created on the clinic's connected account after onboarding.

Enable Connect on the platform Stripe account, then add the Connect webhook:

```text
https://app.example.com/api/webhooks/stripe-connect
```

Subscribe to:

- `account.updated`
- `checkout.session.completed`

Store this endpoint secret as `STRIPE_CONNECT_WEBHOOK_SECRET`.

`STRIPE_CONNECT_APPLICATION_FEE_BPS` is optional and defaults to `0`. Leave it
unset if the service takes no percentage fee from clinic client payments.

Hosted subscription webhook endpoint:

```text
https://app.example.com/api/webhooks/stripe-subscription
```

Subscribe to:

- `checkout.session.completed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `invoice.payment_succeeded`
- `invoice.payment_failed`

Store this endpoint secret as `STRIPE_SUBSCRIPTION_WEBHOOK_SECRET`.

`checkout.session.completed` is shared by the invoice and subscription
endpoints. OpenVPM de-duplicates it per endpoint, so both endpoints must remain
configured; each handler ignores sessions that belong to the other surface.

### Moving new subscriptions to a second Stripe account

A deployment that started billing on one Stripe account can send new
subscriptions to a second account without moving existing clinics or
clinic-owned client payments. Configure the complete `STRIPE_OPENVPM_*` group
from `.env.example`, then check it with
`node apps/web/scripts/verify-openvpm-subscription-account.mjs`, which verifies
identity, the first-month coupon, prices, meter tiers, the customer portal, and
the registered webhook without creating a customer or subscription. The portal
must cancel at the end of the paid period and must not offer the previous
monthly price. Add an event destination at
`https://app.example.com/api/webhooks/stripe-openvpm-subscription` for the same
six subscription events listed above.

New registrations record the second account once `STRIPE_OPENVPM_ACCOUNT_ID` is
set. An existing clinic with no Stripe customer or subscription moves to it when
it opens Checkout; one that has been billed keeps the original key, prices,
portal, meters, and webhook. Each handler verifies its own secret and scopes
every clinic lookup to its account, and unknown account ownership fails closed.
Prices, meters, portal configuration, tax registrations, and payment-method
settings are account-specific; never copy IDs between accounts. Once any clinic
is assigned to the second account, keep its credentials, webhook, and the
account-routing code in place. To stop new assignments, unset
`STRIPE_OPENVPM_ACCOUNT_ID`.

## Scheduled Jobs

`apps/web/vercel.json` schedules every job under `/api/cron/*`. On other
platforms, call the same paths on the same schedule with
`Authorization: Bearer <CRON_SECRET>`. Without `CRON_SECRET` every cron route
refuses to run. Hosted-only jobs return early on self-hosted deployments.

| Job | Schedule (UTC) | Purpose |
| --- | --- | --- |
| `reminders` | hourly | Appointment reminders for clinics that enabled them |
| `backup` | 03:00 daily | Practice backups |
| `file-replicas` | every 5 minutes | Copy attachments to the replica store |
| `usage-reconcile` | hourly | Report usage that has not reached Stripe meters yet |
| `billing-lifecycle` | 14:00 daily | Trial reminders, lapsed-trial handling, and first-month renewal notices |
| `first-clinic-win` | hourly | First-real-visit email (hosted, default-off) |
| `setup-recovery` | 15:00 daily | Setup nudges during a preview, trial, or first paid month (hosted) |
| `checkout-recovery` | hourly | Checkout follow-up (hosted, default-off) |
| `demo-followup` | hourly | Demo visitor follow-up (hosted, default-off) |
| `build-followup` | hourly | Guided signup follow-up (hosted, default-off) |
| `customer-lifecycle` | 16:00 daily | Lifecycle email (hosted, default-off) |
| `newsletter-followup` | hourly | Newsletter welcome email (default-off) |
| `tool-update` | hourly | News of a new tool to people who asked (hosted, default-off) |
| `wellness-billing` | 05:00 daily | Wellness plan billing |
| `rate-limit-cleanup` | 04:30 daily | Expire rate-limit rows and Scribe transcripts, and delete form uploads never sent |
| `auth-cleanup` | 04:45 daily | Expire auth tokens |
| `prescription-expiry` | 10:30 daily | Prescription expiry handling |
| `activation-digest` | Mondays 13:00 | Weekly activation summary for operators |
| `conversion-reconcile` | hourly | Reconcile trial conversions |
| `sms-operations` | every 15 minutes | Read-only texting health monitor |
| `sms-provider-events` | every 5 minutes | Project provider events into clinic records |

## Health Check

Use:

```text
GET https://app.example.com/api/health
```

It checks database connectivity and schema, and in hosted mode the required
configuration for auth, app URLs, the RLS-safe database role, Stripe billing and
tax, storage and replicas, email, AI, ops alerting, and cron heartbeats. It
returns `503` when a required check fails and never returns secret values. SMS
provider setup is advisory until texting rollout begins.

Cron heartbeat monitoring gates hosted readiness: set one global
`CRON_HEARTBEAT_URL` to receive every cron completion as POST JSON, or set
job-specific URLs (`CRON_HEARTBEAT_REMINDERS_URL`,
`CRON_HEARTBEAT_BACKUP_URL`, `CRON_HEARTBEAT_FILE_REPLICAS_URL`,
`CRON_HEARTBEAT_USAGE_RECONCILE_URL`,
`CRON_HEARTBEAT_BILLING_LIFECYCLE_URL`,
`CRON_HEARTBEAT_FIRST_CLINIC_WIN_URL`,
`CRON_HEARTBEAT_SETUP_RECOVERY_URL`,
`CRON_HEARTBEAT_CHECKOUT_RECOVERY_URL`,
`CRON_HEARTBEAT_DEMO_FOLLOWUP_URL`,
`CRON_HEARTBEAT_CUSTOMER_LIFECYCLE_URL`,
`CRON_HEARTBEAT_BUILD_FOLLOWUP_URL`,
`CRON_HEARTBEAT_NEWSLETTER_FOLLOWUP_URL`,
`CRON_HEARTBEAT_TOOL_UPDATE_URL`,
`CRON_HEARTBEAT_WELLNESS_BILLING_URL`,
`CRON_HEARTBEAT_RATE_LIMIT_CLEANUP_URL`,
`CRON_HEARTBEAT_AUTH_CLEANUP_URL`,
`CRON_HEARTBEAT_ACTIVATION_DIGEST_URL`,
`CRON_HEARTBEAT_SMS_OPERATIONS_URL`,
`CRON_HEARTBEAT_SMS_PROVIDER_EVENTS_URL`,
`CRON_HEARTBEAT_CONVERSION_RECONCILE_URL`,
`CRON_HEARTBEAT_PRESCRIPTION_EXPIRY_URL`) when your monitor expects one URL per
job. URL templates may include `{job}` and `{status}` tokens.

`OPS_ALERT_WEBHOOK_URL` receives background-job failures (Slack-style incoming
webhook) and is required in hosted mode.

## Demo Mode

A public demo runs as a separate deployment with its own database:

```env
NEXT_PUBLIC_DEMO_MODE=true
HOSTED_BILLING_ENABLED=
```

Seed demo data with:

```sh
pnpm db:push
pnpm db:seed
```

The demo login shows one-click role buttons. Never give the demo production
Stripe, SMS, or email credentials. Visitors choose a role to enter the sample clinic.
The demo issues a signed cookie after rate limiting and sends no email leads.
`NEXT_PUBLIC_DEMO_URL` on the app points sign-up pages at the demo.

All visitors share the one sample clinic, so whatever they enter stays until you
clear it:

```sh
pnpm db:refresh-demo            # rehearse every step, then undo it
pnpm db:refresh-demo --apply    # keep the result
```

This deletes everything entered in the sample clinic for good and fills in the
sample data again, with visits from a week ago to a week ahead. It only touches
the clinic whose staff use the sample `@neighborhoodvet.example.com` addresses,
and refuses one with a subscription. Once the `DEMO_DATABASE_URL` repository
secret is set, the `Refresh demo` workflow does this every night.

## Keeping operator data out of the repository

Safe to commit: application code, hosted feature flags, generic billing
integration, environment variable names, and public documentation.

Do not commit real environment files or provider secrets, local agent or editor
configuration, deployment metadata, private notes, customer data, exports,
logs, or database snapshots. `.gitignore` covers the common cases (`.env*`,
`/private/`, `outputs/`), and `pnpm verify:oss-release` fails on tracked
environment files, archives, key material, team-scoped deployment URLs, private
tracker links, and private-file markers. Maintainers can add their own
identifiers through the `OSS_PRIVATE_DENYLIST` environment variable; see
[open-source-release-checklist.md](open-source-release-checklist.md).
