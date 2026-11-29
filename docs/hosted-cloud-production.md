# OpenVPM Cloud Production Runbook

Clinic onboarding and graduation are governed by the
[controlled clinic pilot operations runbook](clinic-pilot-operations.md) and
the [clinic readiness boundary](clinic-pilot-readiness.md).

OpenVPM has two operating modes:

- **Self-host / OSS:** leave `HOSTED_BILLING_ENABLED` unset. Hosted billing gates and usage metering are disabled, and Stripe subscription envs are optional.
- **OpenVPM Cloud:** set `HOSTED_BILLING_ENABLED=true`. Hosted billing, trials, read-only lapsed state, usage metering, and Stripe subscription management are active.

This boundary is intentional. Do not add hosted-only requirements to the self-host path.

## Public Website Flow

`openvpm.com` should route clinics clearly:

- `Start Cloud Trial` -> `${NEXT_PUBLIC_APP_URL}/register?intent=cloud`
- `Try the Live Demo` -> `${NEXT_PUBLIC_DEMO_URL}/login`
- `Self-host OpenVPM` -> `/install` and GitHub

Cloud signup creates a practice, a primary location, the owner admin user, default configuration, and hosted first-run demo data. By default, signup sends the owner to secure Stripe Checkout to collect payment details. The 14-day free trial starts only after Stripe confirms checkout through the signed subscription webhook. There is no subscription charge today; Stripe charges $79 USD/month per active location after the trial unless cancelled in Plan & Billing (plus applicable taxes and usage overages). Email verification remains a soft prompt. `HOSTED_NO_CARD_TRIAL=true` explicitly opts into the legacy immediate no-card trial. Existing trials keep their expiry; shared-demo access remains free.

After checkout, the owner signs in to their workspace. If checkout is cancelled,
the account is retained without a running trial. Sign in from the cancellation
page to resume from **Settings → Plan & Billing**, including monthly or annual
billing. The top trial badge and dashboard activation checklist route to this
same billing surface. Returning legacy trials preserve their original expiry.

First run greets the new admin (and every invited staff member, once) with the value-first welcome: Polaroid guide cards that walk a workflow on the seeded demo data before any setup is asked. The Make-it-yours wizard is offered right after the first completed guide and from the welcome's "Set up my clinic instead" link. Rollback lever: `NEXT_PUBLIC_FIRST_RUN_MODE=wizard` restores the auto-opening wizard exactly. `NEXT_PUBLIC_WELCOME_VARIANT=imagery` switches the cards to the layered-art look (reviewers can flip live with `?welcomeVariant=`).

Set the marketing deployment envs to:

```env
NEXT_PUBLIC_APP_URL=https://app.openvpm.com
NEXT_PUBLIC_DEMO_URL=https://demo.openvpm.com
```

## Tenant Database Model

OpenVPM Cloud uses one hosted Postgres database cluster, not one physical database per clinic. A fresh clinic never has to create or configure a database.

On signup, the app creates:

- A `practices` row for the clinic tenant
- A primary `locations` row
- The owner `users` row with admin role
- Default appointment types, rooms, and services
- Hosted trial metadata
- Hosted demo clients, patients, and appointments for first-run exploration

Every tenant-scoped table stores `practice_id`. Authenticated app requests run through `withTenant()`, which sets `app.current_practice_id` for that request. Hosted production should use the least-privilege `openpims_app` database role and run:

```sh
pnpm db:migrate
OPENPIMS_APP_DB_PASSWORD='<strong-password>' pnpm db:rls
OPENPIMS_APP_DB_PASSWORD='<same-password>' pnpm db:rls:test
```

`pnpm db:migrate` applies the committed Drizzle migrations from `packages/db/drizzle`. Hosted production should not use `pnpm db:push`; `db:push` is reserved for disposable local/demo databases where schema drift is acceptable. `pnpm db:rls` then applies Postgres Row-Level Security policies from `packages/db/rls/enable-rls.sql`. App-layer filters and RLS work together: normal queries filter by `practiceId`, and RLS rejects cross-practice reads/writes if a bug misses a filter.
The RLS scripts trim `OPENPIMS_APP_DB_PASSWORD` and reuse it for live verification,
so whitespace-only setup values fail closed and `db:rls:test` connects with the
same app-role credential you will put in hosted `DATABASE_URL`.

## Required Hosted Env

Set these on the hosted app deployment:

```env
HOSTED_BILLING_ENABLED=true
HOSTED_NO_CARD_TRIAL=false
# Default 0 (card first). See "Preview before card" below.
HOSTED_PREVIEW_PERCENT=0
# Default-off. Set both only after reviewing the verified-admin recipient
# cohort; the timestamp is the prospective closeout eligibility boundary.
FIRST_CLINIC_WIN_ENABLED=false
FIRST_CLINIC_WIN_ROLLOUT_AT=
# Default-off. The timestamp is the prospective registration boundary.
CHECKOUT_RECOVERY_ENABLED=false
CHECKOUT_RECOVERY_ROLLOUT_AT=
GROWTH_SENDER_NAME=        # signature + From display name for recovery email
GROWTH_SENDER_REPLY_TO=    # real inbox that receives replies
GROWTH_BOOKING_URL=        # optional https scheduling link
LEAD_ALERT_WEBHOOK_URL=    # optional Slack-style webhook for hand-raises
# Default-off. The timestamp is the prospective first-seen boundary.
DEMO_FOLLOWUP_ENABLED=false
DEMO_FOLLOWUP_ROLLOUT_AT=
LEAD_CAPTURE_SECRET=...    # same 32+ byte value on the app and demo projects
NEXTAUTH_URL=https://app.openvpm.com
NEXT_PUBLIC_APP_URL=https://app.openvpm.com
NEXTAUTH_SECRET=... # `openssl rand -base64 32`; production refuses published or <32-char values
DATABASE_URL=...
# Transitional production release lock. Set only to the exact approved
# 40-character commit, redeploy that revision, then clear or rotate it.
PRODUCTION_RELEASE_SHA=

STRIPE_SECRET_KEY=...
STRIPE_WEBHOOK_SECRET=...
STRIPE_CONNECT_WEBHOOK_SECRET=...
# Optional; leave unset/0 for v1 if OpenVPM does not take a fee on clinic client payments.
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
# then enable only an exact design-partner cohort after bucket controls pass.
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
EMAIL_PREFERENCE_BASE_URL=https://app.openvpm.com
EMAIL_SUPPORT_ADDRESS=support@openvpm.com
EMAIL_COMPANY_ADDRESS=...
MESSAGING_PROVIDER=telnyx
TELNYX_API_KEY=...
TELNYX_PUBLIC_KEY=...
MESSAGING_REGISTRATION_ENCRYPTION_KEY=... # openssl rand -base64 32
MESSAGING_PROVISIONING_ENABLED=false
MESSAGING_PROVISIONING_PRACTICE_IDS= # comma-separated approved pilot practice UUIDs
MESSAGING_SENDING_ENABLED=false
MESSAGING_SENDING_PRACTICE_IDS= # comma-separated approved pilot practice UUIDs
MESSAGING_SENDING_LOCATION_IDS= # comma-separated approved pilot location UUIDs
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
PLATFORM_ADMIN_EMAILS=...
```

### Transitional production release gate

Until staging can promote one immutable artifact, every Vercel Production build
fails closed unless `PRODUCTION_RELEASE_SHA` exactly matches
`VERCEL_GIT_COMMIT_SHA`. A merge to `main` creates a candidate; it is not an
approval.

Keep **Automatically expose System Environment Variables** enabled on the app
and demo Vercel projects so `VERCEL_GIT_COMMIT_SHA` is available. Changing or
clearing a Vercel environment variable does not alter an existing deployment;
the gate evaluates it only in a newly created or redeployed build.

1. Dispatch **Apply migrations** from `main` for `production`, enter the exact
   40-character `main` commit, and type `MIGRATE_PRODUCTION`.
2. Wait for the RLS ownership preflight, migration, RLS reapplication, and final
   drift check to pass.
3. Set `PRODUCTION_RELEASE_SHA` to that same commit in the app and demo Vercel
   projects, then redeploy the exact candidate in each project.
4. Verify `/api/health` and the release smoke path before recording success.
5. Clear or rotate the value so the approval cannot apply to a later commit.

The GitHub `Production` environment must have an independent required reviewer
before this is treated as two-person approval. See
[`repository-governance.md`](repository-governance.md) for the target promotion
model.

### NEXTAUTH_SECRET strength and rotation

Production refuses to sign anyone in when `NEXTAUTH_SECRET` is missing, is a
placeholder published in this repository, or is shorter than 32 characters:
pages show a setup notice, session-backed APIs return `503`, and
`/api/health` fails the `authSecret` check. Stripe, Telnyx, and Resend
webhooks, cron jobs, `/api/v1` API-key routes, calendar feeds, unsubscribe
links, and the SMS program pages keep running, because they authenticate with
their own credentials and never read the staff session.

**Temporary override for a short secret.** If a deployment already runs on a
secret that is private but shorter than 32 characters, set
`OPENVPM_ALLOW_SHORT_AUTH_SECRET=1` before releasing this check so sign-in keeps
working while a rotation is scheduled. It never excuses a missing or published
secret, nor one shorter than 10 characters or an obvious word like `secret`
or `changeme`. While it is active the app logs the reason at startup and
`/api/health` reports `authSecret` as a generic advisory (non-failing) check
that says to rotate, without revealing that the secret is short. Treat it as a
short-lived exception, not a configuration: anyone can test guesses against a
short secret offline, because NextAuth's CSRF cookie is keyed with it.

To rotate:

1. Generate a new secret: `openssl rand -base64 32`.
2. Set it as `NEXTAUTH_SECRET` (Production) in both the app and demo Vercel
   projects, and remove `OPENVPM_ALLOW_SHORT_AUTH_SECRET`.
3. Redeploy through the
   [transitional production release gate](#transitional-production-release-gate);
   a changed variable only takes effect in a new or redeployed build.
4. Confirm `/api/health` no longer lists `authSecret`.
5. Expect every staff member to be signed out once; they sign in again with
   their usual password.
6. Re-send any outstanding invoice payment links and demo access links, which
   are signed with this secret and stop verifying after rotation. Patient-portal
   sign-in links and portal sessions are stored tokens and are not affected;
   a client whose link expired can request a new one.

`PORTAL_SESSION_SECRET` is optional. If it is set but short or a published
placeholder, production ignores it, keys portal request metadata with
`NEXTAUTH_SECRET` instead, logs a warning, and reports a
`portalSessionSecret` advisory in `/api/health`. Replace it with
`openssl rand -base64 32` or remove it.

`STRIPE_PRICE_CLOUD_USER` and `STRIPE_PRICE_CLOUD` are legacy-only. They must not be used for new checkout or required hosted readiness.

Any nonblank `FILE_REPLICA_*` value starts the replica readiness gate. Partial
storage configuration makes `/api/health` fail, and a complete configuration
must point to a different endpoint/bucket identity from primary storage.
Credentials alone do not copy data. `FILE_REPLICA_ENABLED=true` additionally
requires either an exact comma-separated UUID cohort in
`FILE_REPLICA_PRACTICE_IDS` or `FILE_REPLICA_ALL_PRACTICES=true`, never both.
Begin with the design-partner cohort and expand only after its recovery drill.
Follow
[`file-object-recovery-runbook.md`](file-object-recovery-runbook.md) for bucket
controls, backfill, alert thresholds, and the required destructive drill before
setting `FILE_REPLICA_REQUIRED=true`.

Telnyx is the hosted SMS default. `TELNYX_PUBLIC_KEY` is required for the
public webhook to verify inbound SMS and delivery-status callbacks. For a
hosted Telnyx deployment, set a dedicated 32-byte
`MESSAGING_REGISTRATION_ENCRYPTION_KEY` before collecting clinic A2P details.
Normal clinic sends use the per-location profile and number stored after the
location completes texting setup. `TELNYX_MESSAGING_PROFILE_ID` and
`TELNYX_FROM_NUMBER` are optional platform fallback sender values for legacy or
development calls that do not specify a location; do not point them at an
individual clinic merely to satisfy readiness checks.
For production CLI work, run from the repository root and explicitly target
the `openvpm-app` Vercel project. Do not rely on a nested or cached `.vercel`
link when reading or changing SMS variables. The protected platform-admin SMS
configuration card identifies which credential shape is invalid without
returning any secret value.
Keep `MESSAGING_PROVISIONING_ENABLED=false` until the Telnyx account, webhook,
operator queue, and budget controls have been verified; changing it to `true`
opens the explicitly confirmed fee-bearing provisioning actions. Hosted
number orders additionally require the clinic's practice UUID in
`MESSAGING_PROVISIONING_PRACTICE_IDS`, so a controlled pilot does not expose
purchases to every clinic admin. New OpenVPM-created messaging profiles enforce
a `$10.00` daily Telnyx spend limit and smart encoding; review that cap before
expanding beyond a design-partner pilot.

Outbound sending has a separate, default-off launch interlock. Keep
`MESSAGING_SENDING_ENABLED=false` and both sending allowlists empty until one
Telnyx location has carrier-active registration, an explicitly activated and
read-back provider profile, and the clinic has passed pilot review. A hosted
send requires the practice UUID in `MESSAGING_SENDING_PRACTICE_IDS` and the
exact location UUID in `MESSAGING_SENDING_LOCATION_IDS`; the hosted pilot
permits only one enabled location per practice. Missing, ambiguous, Twilio,
inactive, or partially configured state makes no provider call. These
three variables are hosted-only and do not gate intentional self-host messaging
configuration. Arbitrary hosted test destinations remain disabled; validate
through a current, consented client workflow after approval.

While provisioning, sending, and all SMS allowlists remain off/empty, the
hosted SMS entry in `/api/health` is advisory. The first rollout signal —
enabling provisioning or sending, or staging any pilot allowlist — makes the
Telnyx provider selection, API key, webhook verification key, registration
encryption key, and exact single-clinic pilot scope release-blocking. A partial,
malformed, or multi-clinic pilot scope therefore returns `503` before a deploy
can appear healthy. Provisioning and sending scopes must name the same active
clinic. A sending location must belong to that clinic and have an active Telnyx
registration, sender identity, campaign assignment, and verified provider
profile in the production database. This health check complements the runtime
send gates; it does not enable provisioning or sending. Rollout health also rejects placeholder
credentials: the Telnyx v2 API key must use the provider's `KEY_` format, and
both the Ed25519 webhook public key and registration encryption key must decode
to 32 bytes. The same structural check remains visible as advisory health while
the rollout is deferred. A healthy shape is still not proof of account access;
verify the key with a read-only provider request and complete the live drill
below.

### Controlled texting pilot activation

Provider profiles are created disabled. Never enable one during number
purchase or carrier submission. Use the platform admin queue in this order:

> **Current release gate:** keep `MESSAGING_INBOUND_ENABLED=false`. Signed
> hosted callbacks are acknowledged without tenant projection, and provider
> profile activation is blocked, until the durable recovery-aware inbound event
> inbox is deployed. Provisioning and carrier review may be prepared, but do
> not proceed to provider activation or live SMS in this release.

1. Reconcile the brand as `VERIFIED` or `VETTED_VERIFIED`, the campaign as
   `ACTIVE` or `MNO_PROVISIONED`, and the exact number assignment as `ASSIGNED`.
2. Select **Inspect profile**. OpenVPM reads the exact profile, owned number,
   brand, campaign, and assignment. The profile must have the canonical v2
   webhook, a US-only destination allowlist, smart encoding, and the enforced
   `$10.00` daily cap. A new profile may still report its clinic-specific
   auto-response rules as missing at this read-only step.
3. After the durable inbound-event release is deployed and its recovery drill
   passes, confirm the every-five-minute `sms-provider-events` writer heartbeat,
   an empty redacted provider-event queue, and a healthy read-only
   `sms-operations` heartbeat. Then set `MESSAGING_INBOUND_ENABLED=true`, select
   **Enable provider profile**, and confirm the provider mutation. OpenVPM
   first installs and reads back the exact clinic-branded US START, STOP, and
   HELP rules using the registered clinic name and support phone. Missing,
   duplicate, wildcard, paginated, or changed rules block activation. OpenVPM
   then reads every provider prerequisite back after the update and deliberately
   leaves the clinic database sender off. Provider activation remains blocked
   if exact or identity-matched pending, retry, recovery-blocked, quarantined,
   or unreviewed identity-conflict evidence exists.
4. Add exactly one practice and location to the sending allowlists and set
   `MESSAGING_SENDING_ENABLED=true`.
5. Within 15 minutes of the provider readback, have the clinic admin enable the
   location sender. This transaction takes the practice row before reading the
   event queue and refuses to enable while relevant evidence remains. An expired
   or failed attestation blocks the database switch; inspect the profile again
   instead of bypassing the gate.
6. Validate only with a current, consented client workflow. Confirm outbound
   accepted-to-delivered evidence, an ordinary inbound reply, HELP, STOP plus a
   blocked resend, START plus restored consent, one reminder, usage metering,
   and empty reconciliation queues.

The kill sequence is global sending off first, then clear both sending
allowlists, disable the clinic database sender, and finally select **Disable
provider profile**. Provider deactivation always closes the database gate before
contacting Telnyx, so an uncertain carrier response cannot leave OpenVPM sending.

### Texting operations response

The every-five-minute `/api/cron/sms-provider-events` job is the only scheduled
provider-event projection writer. It claims a bounded batch, uses transactional
row locking and idempotent terminal states, retries failures, never sends an SMS
or mutates a provider profile, and reports a
dedicated `sms-provider-events` heartbeat. A crash leaves the durable event
queued. Keep this writer separate from the monitor below.

The every-15-minute `/api/cron/sms-operations` check is read-only. Its cadence
matches the shortest unresolved-send threshold. It does not enable a provider
profile, change a launch flag or allowlist, send or retry a message, or reconcile
evidence. It sends one bounded, PHI-free operations alert only when
the health computation finds an exception; a healthy run emits only its cron
heartbeat.

Use these fixed thresholds and responses:

- **P0 — enabled but unsafe:** an enabled location has missing or inactive
  registration/provider state, missing sender/profile identity, a failed-closed
  profile-readiness gate, registration/profile identity drift, more than one
  enabled hosted location for a practice, or read-only provider inspection finds
  unsafe profile, number, campaign, or assignment state. Turn global sending off,
  clear both sending allowlists, disable the clinic sender, and investigate the
  exact provider state before reactivation. Do not work around a failed gate.
- **P1 — carrier action:** registration or sender state is failed, suspended, or
  action-required; a submission lock is older than 15 minutes; or pending/not
  started carrier work has had no provider sync or activity for 24 hours. Review
  the carrier portal and immutable registration history before taking a bounded,
  explicit operator action.
- **P1 — profile attention:** a disabled clinic's provider-readiness attestation
  has passed its 15-minute activation window, current provider state has drifted,
  or a read-only provider inspection could not complete. Reinspect; do not infer
  readiness or automatically mutate the provider. An enabled sender is not
  classified as unsafe solely because its original activation attestation is
  older than 15 minutes; current provider inspection controls that decision.
- **P1 — send/delivery operations:** review send-attempt exceptions after 15
  minutes and delivery-event exceptions or accepted sends without final provider
  evidence after 60 minutes. Use the exact admin queues and their constrained
  review actions; never attach ambiguous evidence to an arbitrary clinic or
  retry an SMS from the monitoring job.
- **Provider-event projection:** pending/retry work older than 15 minutes and
  recovery-blocked work are P1. A quarantined event or unreviewed provider-event
  identity conflict is P0 and keeps activation closed. A conflict review clears
  only the identity-conflict alert; it never clears the incident by itself. Use
  the platform-admin **SMS evidence recovery** console to select the exact event
  and, when present, the exact conflict. The console offers only the resolution
  supported by durable evidence:
  - inbound projection repair must produce the exact communication and any
    required START/STOP consent event;
  - conflicting inbound evidence is resolved conservatively as a system-actor
    opt-out with an active suppression;
  - A2P evidence requires a current read-only carrier reconciliation and leaves
    every sender disabled and unready; and
  - delivery-only closure requires an explicit provider-support finding and a
    bounded reference containing no phone number, message, client name, or PHI.

  Each action uses a fresh operation UUID and appends an immutable resolution
  row; it never changes or deletes the terminal provider event. A later conflict
  reopens the gate until that new conflict has both review and resolution
  evidence. During practice recovery, audited remediation is serialized under
  the practice row lock and may append proof while the hold remains set. Recovery
  release, provider-profile activation, clinic sender enablement, and final SMS
  dispatch all remain blocked until the base incident and every conflict have
  their required evidence.

Alerts contain only bounded counts and reason codes. They must not contain phone
numbers, recipients, message bodies, clinic/patient/client names, raw provider
payloads, or full provider identifiers. Resolve every P0 before any pilot sends;
record and clear P1 items through the existing operator evidence workflow.

For a Twilio fallback deployment, set `MESSAGING_PROVIDER=twilio` and provide
`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_PHONE_NUMBER` instead of
the Telnyx send envs. Every Twilio send configures the canonical
`/api/webhooks/twilio` status callback with bounded connection-override retries;
do not replace it with a clinic-specific callback.

Authenticated Telnyx and Twilio delivery callbacks are inserted into the
append-only `sms_delivery_events` ledger before attribution. Only normalized
provider lifecycle fields are stored: provider/event/message ids, event type,
bounded status/error tokens, timestamps, classification, and a deterministic
redacted fingerprint. Raw callback payloads, sender/recipient phone numbers,
and message bodies are never stored in this delivery ledger. Attribution uses
only the exact provider plus provider message id from immutable accepted-send
evidence; sender number and messaging-profile hints are never authority. The
communication projection is monotone (`unknown < sent < failed < delivered`),
so late or duplicate callbacks cannot downgrade a delivered message and a
delivered callback can correct an earlier failure.

Platform operators review `admin.smsDeliveryEventQueue`. Its actionable event
items (unmatched, ambiguous identity, unknown status, projection miss) are
separate from monitor-only accepted sends that remain without a provider-final
state after the configured age threshold. An operator may retry exact
attribution, repair a projection, or record a provider-portal classification
only after one exact attempt exists. Truly unmatched/ambiguous evidence can
only receive an append-only quarantine review; it cannot be manually linked to
an arbitrary clinic or attempt. Provider evidence and every operator review
are immutable unless the database owner explicitly enables the maintenance
GUC. While an account is active there is no automated pruning job: append-only
provider evidence must remain complete for clinic audit and incident recovery.
Indefinite retention after account closure is not authorized. After the
promised 60-day export period, the account-closure owner-maintenance procedure
must purge the practice's SMS attempt/history rows and then any global delivery
events that have no remaining exact accepted-send match and no unresolved
identity incident. Missing attribution alone is not safe deletion authority;
another practice may share the provider/message identity under investigation.
Backups age out under the same closure policy. Provider identifiers and
platform-operator identities in these ledgers are part of that purge scope.

Self-hosted external SMS must also set `MESSAGING_REGISTERED_DISPLAY_NAME` to
the exact clinic name approved on that provider's active campaign. OpenVPM
snapshots that identity on every durable send attempt and adds the canonical
STOP/HELP footer. Hosted sends do not use this override: they require an active,
provider-matching `messaging_registrations` row. Console-only local testing may
use the practice name because it never contacts a carrier.

Hosted AI defaults to stable `gemini-3.5-flash` through Google Cloud Vertex AI.
Set the project and workload-identity values shown above; `/api/health` fails
closed when any one is absent. Configure Vercel's team-mode OIDC issuer and bind
only `owner:evangauers-projects:project:openvpm-app:environment:production` to a
dedicated service account with the Vertex AI invocation role. The app exchanges
Vercel's signed runtime token for short-lived Google credentials; do not create
or store a Google private key in Vercel. Configure the Google Cloud
data-governance controls required by the clinic-data policy before enabling AI.
Do not substitute an AI Studio / Gemini Developer API key: OpenVPM sends
veterinary chart context and that API's terms do not permit use in clinical
practice. If an operator explicitly selects a Claude `AI_MODEL`,
`ANTHROPIC_API_KEY` remains supported for self-hosted or separately approved
deployments.

For local or staging signup tests without real email delivery, set `OPENVPM_EXPOSE_AUTH_LINKS=true`. This exposes the verification link after signup so the full flow can be clicked through. Do not enable it in production.

## Email Setup

Resend sends transactional email and posts delivery lifecycle callbacks back to OpenVPM so bounces, spam complaints, and provider suppressions can fail closed before future client email sends.

`EMAIL_SUPPORT_ADDRESS` is used as lifecycle email Reply-To and footer contact
address. `EMAIL_COMPANY_ADDRESS` is rendered in hosted email footers. Both gate
hosted readiness so production emails do not fall back to local/dev defaults.
`EMAIL_PREFERENCE_IDENTITY_SECRET` is the current HMAC identity key for PII-free
recipient hashes. `EMAIL_PREFERENCE_SIGNING_SECRET` signs new durable
unsubscribe links. To rotate it safely, move the former current key into the
comma-separated `EMAIL_PREFERENCE_SIGNING_SECRET_PREVIOUS` key ring before
installing the new key; retain former keys for as long as delivered links must
continue working. Keep both kinds of key separate from each other and from
`NEXTAUTH_SECRET`.

Identity-key rotation is a separate, deliberately fail-closed operation. First
deploy the dual-key-capable schema and application while the existing identity
key remains current and `EMAIL_PREFERENCE_IDENTITY_SECRET_PREVIOUS` is unset.
Prepare a deployment with the new current key and the exact former key in
`EMAIL_PREFERENCE_IDENTITY_SECRET_PREVIOUS`, but do not promote it yet. In one
database-owner transaction, take the exclusive advisory transaction lock for
`openvpm-platform-email-identity-rotation`, verify slot 1 still contains the
former key fingerprint with no active previous fingerprint, and update slot 1
to the new fingerprint, former fingerprint, and `rotation_started_at = now()`.
Use a conditional update and require exactly one returned row; the transaction
contains fingerprints only, never either key:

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

Roll back unless the conditional update returns slot 1 exactly once.
Then promote the prepared deployment and verify `/api/health`. Runtime
preference operations take the corresponding shared lock, so the registry
change cannot race an in-flight write; deployments whose keys do not exactly
match the registry stop reads, sends, and writes. Do not store recipient email
addresses or either secret during this operation. Alias rows are created only
when a normal runtime call already has a recipient address and contain only
fingerprints and keyed hashes. Keep the former key configured until the legacy
link retention period is over and a separately reviewed retirement migration
is ready; simply deleting it causes readiness to fail closed.

#### Demo identity key recovery

A deployment whose configured identity key does not match the fingerprint in
its own database's `platform_email_identity` fails closed for optional
platform email and reports not ready. The demo has its own database, so this
happens when the demo's key was replaced or never matched the key that first
registered its database. Do not rotate or delete anything to clear it. First
find out which key the database was registered with:

```bash
cd apps/web
DIAGNOSE_DATABASE_URL='<demo database url>' \
DEMO_CURRENT='<demo key>' APP_CURRENT='<app key>' \
  pnpm email-identity:diagnose --candidate DEMO_CURRENT --candidate APP_CURRENT
```

Supply candidates through a private shell or secret manager, never shared
history. The command runs one read-only transaction and prints only key
fingerprints, record counts and the candidate's variable name. Act on the verdict:

- `candidate_matches`: set that key as `EMAIL_PREFERENCE_IDENTITY_SECRET` on
  the deployment, redeploy and confirm `/api/health`. No database change;
  every unsubscribe and suppression is preserved.
- `no_match_no_preferences`: the database holds no preference records, so
  nothing can be lost. Re-register slot 1 to the intended key's fingerprint
  in one transaction, then redeploy:

  ```sql
  BEGIN;
  SELECT pg_advisory_xact_lock(
    hashtextextended('openvpm-platform-email-identity-rotation', 0)
  );
  UPDATE platform_email_identity
  SET identity_key_fingerprint = '<intended-fingerprint>'
  WHERE key_slot = 1
    AND identity_key_fingerprint = '<registered-fingerprint>'
    AND previous_identity_key_fingerprint IS NULL
    AND NOT EXISTS (SELECT 1 FROM platform_email_preferences)
    AND NOT EXISTS (SELECT 1 FROM platform_email_preference_events)
    AND NOT EXISTS (SELECT 1 FROM platform_email_identity_aliases)
  RETURNING key_slot, identity_key_fingerprint;
  COMMIT;
  ```

  Roll back unless exactly one row is returned.
- `no_match_with_preferences` (exit code 2): stop. Records are keyed by a key
  no candidate matches. Keep looking for the original key in earlier
  deployments and secret-manager history, and do not re-register or delete
  records while recipients' choices could be lost.
- `rotation_in_progress`: follow the rotation procedure above instead.

`EMAIL_PREFERENCE_BASE_URL` must be the canonical HTTPS origin
`https://app.openvpm.com` in every hosted deployment. This ensures demo and
campaign email writes recipient choices to the canonical hosted database rather
than a deployment-local database. Optional platform email fails closed when the
required preference configuration is missing or invalid; security, receipt,
and service email is unaffected.

The daily `/api/cron/setup-recovery` sweep sends at most two optional setup
emails to the clinic's earliest verified admin. The first is eligible only after
24 hours without setup progress; the second requires at least 72 hours of both
continued inactivity and email cooldown. Completed or activated clinics,
self-host paths, clinics that requested human help, analytics-excluded rows,
recovery-held practices, expired trials, and trials with less than 48 hours
remaining are excluded. Every send uses the shared preference/suppression gate,
a campaign-versioned idempotency key, and the saved setup step. It never includes
patient data and never asks a clinic to email an export or make it public.

The hourly `/api/cron/checkout-recovery` sweep follows up with hosted clinics
that registered but never started a trial (billing status `none`, no Stripe
subscription, no trial end). It sends at most four personal, plain-text emails
at 1 hour, 1 day, 3 days, and 10 days after registration, with at least 20
hours between sends. An admin address that is not yet verified receives only
the first two, so registering someone else's address cannot trigger the full
run. Self-host paths, clinics that requested help, analytics-excluded rows,
recovery-held practices, and registrations older than 30 days or before
`CHECKOUT_RECOVERY_ROLLOUT_AT` are excluded, and eligibility is re-checked
under the send lock. The second email links to `/feedback/stop-reason`, a
signed, sign-in-free page where the clinic can say what stopped it. Links are
signed with `EMAIL_PREFERENCE_SIGNING_SECRET` (and verified against
`EMAIL_PREFERENCE_SIGNING_SECRET_PREVIOUS` after a rotation), so neither the
cron nor the page depends on `NEXTAUTH_SECRET`. Opening the
link only preselects an answer; saving needs a deliberate submit, so link
scanners never record one. A saved answer ends the automated emails, appears in
the platform-admin activation recovery queue, and posts to
`LEAD_ALERT_WEBHOOK_URL` when configured. The queue also ranks each workspace
by a transparent lead score (fit from clinic type and goal, intent from real
activity, halved after 14 quiet days) and shows the reasons behind it.

### Customer lifecycle email

Trial-ending reminders (7, 3, and 1 days before the end) include a recap of
what the clinic has really done: clients, appointments, invoices, and team
members, never counting sample data. A clinic with nothing real yet gets a
nudge to add one client and one visit.

The daily `/api/cron/customer-lifecycle` sweep (16:00 UTC) runs four
personal, plain-text campaigns from the named growth sender. It is default-off
and prospective: set `CUSTOMER_LIFECYCLE_ENABLED=true` and an exact
`CUSTOMER_LIFECYCLE_ROLLOUT_AT`, and each campaign only reaches clinics whose
trigger happened after it.

- **Team invite.** A trialing or paying clinic that is using OpenVPM for real
  (activated) but still has a single user, 3 to 21 days after its trial
  started, gets one note pointing to staff settings.
- **Trial win-back.** A trial that ended without billing gets up to three
  notes, 1, 7, and 21 days after it ended, at least 3 days apart, within 30
  days. The first recaps what is saved, the second offers one-click reasons
  through the signed `/feedback/stop-reason` page, and the third is the last.
  Reactivating or answering ends the run, and answers post to
  `LEAD_ALERT_WEBHOOK_URL`.
- **Adoption.** 14 to 45 days after the first payment, one note names what
  the clinic has not turned on yet (appointment reminders, a second team
  member, the client portal). A clinic using all three gets nothing.
- **NPS.** 30 days after the first payment and every 90 days after, within a
  two-week window per cycle, the verified admin is asked the Net Promoter
  question with eleven one-click scores. `/feedback/nps` preselects the score
  and saves only on a deliberate submit, so link scanners never answer. One
  answer per clinic per cycle is stored in the system-only
  `practice_nps_responses` table; detractors and comments post to
  `LEAD_ALERT_WEBHOOK_URL`, and platform admin shows the score and recent
  answers.

Every send uses the shared preference and suppression gate, a versioned
dedupe key, and an eligibility re-check under the send lock. Self-hosted
deployments never run these campaigns. Apply migration `0113_practice_nps`
and `pnpm db:rls` before enabling.

### Build your clinic

`/start` is a guided signup for the hosted service. The clinic picks how it
practices and the system it uses today, names the clinic, chooses a brand
color, and picks from recommended services or adds its own, with prices. It
then watches its own clinic in
action, in mockups that carry its name and color: a client booking online,
reminders going out, a visit with an AI-drafted note, and an invoice paid by
card. Each moment comes with a few lines on what it means for the clinic, its
team, and its clients. It sees what an import of its records looks like, and
how to ask for anything it is missing. Nothing is created
until the last step, the card gate: the clinic picks monthly or annual billing
(annual is offered only when `STRIPE_PRICE_CLOUD_LOCATION_ANNUAL` is set), and
email, password, and country create the account and send it to Stripe Checkout
for the 14-day trial on that plan. Choices are kept in the browser until then.

Every mockup is drawn on one fixed canvas that scales to the screen, so the
windows and phones keep the same size from step to step.

Story scenes run as a day at the clinic, with a clock and, at the end of each
moment, what the client gained and what the vet gained. The clinic can upload
its logo: it is resized in the browser, its main color becomes the brand
color, and it travels with the build. After checkout, the workspace uploads
it through the regular logo upload on the first visit with an active trial,
and never replaces a logo the clinic already has.

On the booking scene the clinic can save its build by email ("We'll send a
link to pick up where you left off. You'll only hear from us when it's worth
your time."). The field is focused on arrival on devices with a keyboard, an
address typed but not submitted is saved on Continue, and continuing with an
empty field asks once whether to skip saving. Saved
builds live in `growth_leads.build_progress` (migration `0114_build_progress`)
and stay current as the person moves through scenes. The hourly
`/api/cron/build-followup` sweep, default-off behind `BUILD_FOLLOWUP_ENABLED`
and a prospective `BUILD_FOLLOWUP_ROLLOUT_AT`, sends at most two personal notes
counted from the last save: a resume link after 2 hours and an offer of help
after 3 days. Each note shows the clinic's name in its color and links to
`/start?resume=<signed token>`, which restores the saved build in any browser.
Creating an account with that address, or pausing the lead, ends the notes.
An address already known from the demo keeps its demo consent and gains the
build alongside.

On registration the workspace opens built:

- the brand color is applied;
- the chosen services are added to the catalog at the chosen prices, or
  reprice matching starter services;
- an unpublished online booking page is created from the clinic's name, with
  every starter visit type bookable and the brand color, ready to review and
  publish from settings;
- guided setup starts at the import step for clinics moving from another
  system;
- the practice records `settings.buildFlow` and the experiment arm.

`HOSTED_BUILDER_PERCENT` (0-100, default 0) sends that share of card-required
visitors from `/register` to `/start`. Assignment is a stable hash of the
funnel visitor id, separate from the preview experiment. Builder signups always
gate on the card, even when `HOSTED_PREVIEW_PERCENT` is set. Self-hosted
deployments redirect `/start` to `/register`.

Each scene sends `build_scene_viewed` and `build_scene_completed` funnel events
(scene, practice type, current system, service count, and time on the scene;
no contact details), and the gate sends `build_gate_submitted`. The
platform-admin page shows how many visitors reached each scene in the last 30
days, the median time per scene, gate submissions, and cards added.

### Preview before card

`HOSTED_PREVIEW_PERCENT` (0-100, default 0) sends that share of card-required
signups into a 72-hour preview instead of Stripe Checkout. The clinic signs in
straight away, runs guided setup on its sample data, and the last setup step
asks for the card that starts the normal 14-day trial. The preview never starts
a trial or a Stripe subscription; it only sets `practices.preview_ends_at`.

During the preview the clinic can make in-app changes. Anything that reaches
people outside the clinic or costs money stays off until a card-backed trial
exists: client and staff email (including appointment reminders), texting and
number purchases, AI, file uploads, API keys, webhooks, and payment accounts.
When the window closes, the workspace becomes read-only like any signup that
skipped checkout, and the billing page explains that the setup is saved.

Assignment is a stable hash of the visitor's funnel id, so the register page
and the server agree and a refresh does not switch arms. Visitors without a
funnel id stay card first. Each assigned practice records its arm under
`settings.growthExperiments.previewBeforeCard`, and the platform-admin page
compares the arms: registered, finished setup, added card, and paying. Preview
clinics also receive the checkout-recovery emails above; the first one invites
them back into the workspace instead of to checkout.

Apply migration `0112_practice_preview` before setting a non-zero share.

### Demo lead follow-up

The demo deployment has its own database and no email credentials. When a
visitor passes the demo email gate, the demo server forwards the address, the
visitor's anonymous funnel id, and the disclosure version they saw to
`/api/growth/leads` on the app, authenticated with `LEAD_CAPTURE_SECRET`. The
app stores it in the system-only `growth_leads` table; no clinic session can
read it. Without the secret on both projects, nothing is forwarded.

The hourly `/api/cron/demo-followup` sweep (app only; it is a no-op wherever
hosted billing is off, including the demo) sends personal, plain-text email:

1. 3 hours after the first visit: "What did you think?", mentioning the first
   product tool they opened.
2. Day 2: that tool in their own clinic, with a signup link.
3. Day 5: an offer of a 15-minute setup call.
4. Day 9: answers to the questions clinics ask before switching.

What each lead receives never exceeds what the gate told them. Visitors who
saw the earlier "one brief email" wording (`demo-feedback-v1`) receive only the
first email. Visitors who saw the current wording (`demo-followup-v2`) receive
up to four, or two if they opened fewer than two product tools. Sends are at
least 20 hours apart, stop after 21 days, honor platform email preferences
before and under the send lock, and are recorded once per step in
`growth_lead_emails`. Creating an account with the same address, or pausing
the lead from the platform-admin "Demo leads" panel, ends the sequence. Signup
links carry the visitor's funnel id and `utm_campaign=demo_followup_<step>`,
so registrations are attributed to the email that produced them.

Webhook endpoint:

```text
https://app.openvpm.com/api/webhooks/resend
```

Subscribe to:

- `email.delivered`
- `email.bounced`
- `email.complained`
- `email.failed`
- `email.suppressed`

Store this endpoint secret as `RESEND_WEBHOOK_SECRET`.

### Scribe

Scribe (visit recording to a SOAP draft) is off on Cloud until all of these
are true. See [`scribe.md`](scribe.md) for what it stores.

1. The speech-to-text and drafting providers' data terms allow clinic audio
   and transcripts (no training, no retention).
2. Migration `0118_scribe_visit_transcripts` is applied (photo capture reads
   its new column, so apply it before deploying the build that contains it).
3. `SCRIBE_PRACTICE_IDS` lists the first clinics, starting with an internal
   clinic. Then set `NEXT_PUBLIC_SCRIBE_ENABLED=true` and the speech-to-text
   settings, and redeploy: the switch is read at build time.
4. An administrator of each listed clinic turns Scribe on under **All tools**.

To roll back, set `NEXT_PUBLIC_SCRIBE_ENABLED=false` and redeploy. The daily
`rate-limit-cleanup` job deletes the remaining transcripts within two days
(24 hours after the last recording, on its next daily run).

## Stripe Setup

The server pins Stripe API version `2026-07-29.dahlia`. Configure all three
Dashboard webhook endpoints below to that same version before deploying an SDK
upgrade, then replay a signed test event for every subscribed event type.
Checkout uses Stripe's dynamic eligible payment methods; do not force a
card-only method list in Dashboard rules. Invoice Checkout still uses manual
capture, so Stripe automatically filters out methods that cannot support the
authorization-and-capture flow.

Create one Stripe product for OpenVPM Cloud with these recurring prices:

- Cloud location: `$79/month`, env `STRIPE_PRICE_CLOUD_LOCATION` (flat per active location, unlimited staff).
- Cloud location annual: `$790/year`, env `STRIPE_PRICE_CLOUD_LOCATION_ANNUAL` (two months free, flat per active location, unlimited staff).
- Legacy `$0/month` seat price, env `STRIPE_PRICE_CLOUD_USER` — kept only so existing split-price subscriptions can still map to Cloud during webhook and quantity-sync processing. It is not added to new checkout and is not required by `/api/health`.
- AI overage metered price, env `STRIPE_PRICE_AI_OVERAGE`.
- SMS overage metered price, env `STRIPE_PRICE_SMS_OVERAGE`.

`STRIPE_PRICE_CLOUD` (legacy single price) is only kept for mapping existing subscriptions; new checkout never uses it. Set `STRIPE_PRICE_AI_OVERAGE` and `STRIPE_PRICE_SMS_OVERAGE` when overage billing should be active; if either is omitted, usage is still recorded locally and reconciliation can report it, but Stripe will not bill that overage line.

### Included allowance + metered overage (Stripe Billing Meters)

The Cloud plan includes **1,000 AI actions + 1,000 SMS per month**, then bills **$0.05/AI action** and **$0.03/SMS**. This is modeled with Stripe Billing Meters (the legacy usage-records API is gone as of API version 2025-03-31.basil):

1. Create two meters — `openvpm_ai_run` and `openvpm_sms` — with sum aggregation, value payload key `value`, and customer mapping by `stripe_customer_id`. The event names must match `lib/billing/stripe-meters.ts`.
2. Create a graduated metered price per meter with the included allowance as the $0 first tier: tiers `[{ up_to: 1000, unit_amount: 0 }, { up_to: inf, unit_amount: 5 }]` for AI (cents) and `… unit_amount: 3` for SMS, each with `recurring.usage_type=metered` and `recurring.meter=<meter id>`. Wire to `STRIPE_PRICE_AI_OVERAGE` / `STRIPE_PRICE_SMS_OVERAGE`.

Monthly and annual Checkout each show one customer-facing OpenVPM Cloud item (quantity = active non-deleted locations, kept current by quantity sync). Monthly subscription sync can attach configured quantity-less metered items after Checkout; annual founding subscriptions remain flat-rate so the first purchase and invoice stay simple. `recordUsage()` writes the local `usage_records` row (display/reconcile source of truth) and, once the practice has a Stripe customer, reports a meter event where metered billing is active. Before the conversion Stripe checkout completes, there is no customer to meter against, so any pre-checkout usage stays local. Leaving the overage price envs unset keeps usage recorded but unbilled.

Stripe Tax gates hosted readiness. Complete Stripe Tax registrations and origin-address setup in Stripe, then set `STRIPE_TAX_ENABLED=true` so subscription checkout collects billing address/tax IDs and lets Stripe calculate tax on the Cloud subscription. Client invoice payments stay on OpenVPM's already-totaled invoice amounts and do not add Stripe Tax again.

Client invoice payment webhook endpoint:

```text
https://app.openvpm.com/api/webhooks/stripe
```

Subscribe to:

- `checkout.session.completed`

Store this endpoint secret as `STRIPE_WEBHOOK_SECRET`.

### Stripe Connect for clinic-owned client payments

OpenVPM Cloud uses controller-configured connected accounts with a full Stripe
Dashboard for clinics that want to bill pet owners by card. Stripe owns ongoing
requirements collection and negative-balance liability, while each clinic pays
its processing fees. This is separate from the OpenVPM Cloud subscription
above: Cloud subscription charges settle to OpenVPM, while client invoice
payments are created on the clinic's connected account after onboarding is
complete.

Enable Connect in the platform Stripe account, then add the Connect webhook:

```text
https://app.openvpm.com/api/webhooks/stripe-connect
```

Subscribe to:

- `account.updated`
- `checkout.session.completed`

Store this endpoint secret as `STRIPE_CONNECT_WEBHOOK_SECRET`.

`STRIPE_CONNECT_APPLICATION_FEE_BPS` is optional and defaults to `0`. Leave it
unset for v1 if OpenVPM should not take a percentage fee from clinic client
payments.

Hosted subscription webhook endpoint:

```text
https://app.openvpm.com/api/webhooks/stripe-subscription
```

Subscribe to:

- `checkout.session.completed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `invoice.payment_succeeded`
- `invoice.payment_failed`

Store this endpoint secret as `STRIPE_SUBSCRIPTION_WEBHOOK_SECRET`.

`checkout.session.completed` is shared by the platform invoice and hosted
subscription endpoints. OpenVPM de-duplicates it per endpoint, so both webhook
endpoints must remain configured; each handler ignores sessions that belong to
the other billing surface.

## Health Check

Use:

```text
GET https://app.openvpm.com/api/health
```

It checks database connectivity and required hosted configuration for auth, Stripe billing, storage, email, AI, and ops hooks. It never returns secret values. SMS provider setup is reported as advisory until the active provider is provisioned.

Cron heartbeat/dead-man monitoring gates hosted readiness in `/api/health`: set
one global `CRON_HEARTBEAT_URL` to receive every cron completion as POST JSON, or
set job-specific URLs (`CRON_HEARTBEAT_REMINDERS_URL`,
`CRON_HEARTBEAT_BACKUP_URL`, `CRON_HEARTBEAT_USAGE_RECONCILE_URL`,
`CRON_HEARTBEAT_BILLING_LIFECYCLE_URL`,
`CRON_HEARTBEAT_FIRST_CLINIC_WIN_URL`,
`CRON_HEARTBEAT_SETUP_RECOVERY_URL`,
`CRON_HEARTBEAT_CHECKOUT_RECOVERY_URL`,
`CRON_HEARTBEAT_DEMO_FOLLOWUP_URL`,
`CRON_HEARTBEAT_CUSTOMER_LIFECYCLE_URL`,
`CRON_HEARTBEAT_BUILD_FOLLOWUP_URL`,
`CRON_HEARTBEAT_NEWSLETTER_FOLLOWUP_URL`,
`CRON_HEARTBEAT_WELLNESS_BILLING_URL`,
`CRON_HEARTBEAT_RATE_LIMIT_CLEANUP_URL`,
`CRON_HEARTBEAT_AUTH_CLEANUP_URL`,
`CRON_HEARTBEAT_ACTIVATION_DIGEST_URL`,
`CRON_HEARTBEAT_SMS_OPERATIONS_URL`,
`CRON_HEARTBEAT_SMS_PROVIDER_EVENTS_URL`,
`CRON_HEARTBEAT_CONVERSION_RECONCILE_URL`,
`CRON_HEARTBEAT_PRESCRIPTION_EXPIRY_URL`) when your external monitor expects one URL
per scheduled job. URL templates may include `{job}` and `{status}` tokens.

## Demo Mode

For the public demo deployment:

```env
NEXT_PUBLIC_DEMO_MODE=true
HOSTED_BILLING_ENABLED=
```

Seed demo data with:

```sh
pnpm db:push
pnpm db:seed
```

Demo login displays one-click role buttons. Demo should not use production Stripe, SMS, or email credentials. To hand gated demo emails to the app for follow-up, set the same `LEAD_CAPTURE_SECRET` on the demo and app projects (see "Demo lead follow-up").

## Public Repo Hygiene

Safe in the public repo:

- OSS app code
- Hosted feature flags and generic billing integration
- Env variable names
- Public docs and self-host deployment instructions

Do not commit:

- Real env files or provider secrets
- Local `.codex/`, MCP config, Vercel metadata, screenshots, private launch docs
- Customer data, exports, logs, or production database snapshots

`.gitignore` already excludes the local/private files used by development and launch work.


## Separate OpenVPM subscription account

New subscriptions can use the OpenVPM Stripe account without moving existing
customers or clinic-owned client payments. Apply migration
`0106_subscription_billing_account` before deploying this revision to any app
or demo database. Existing `stripe_billing_account=NULL` rows continue to use
the original Get Talky key, prices, billing portal, meters, and webhook.
Run `node apps/web/scripts/verify-openvpm-subscription-account.mjs` with the
new account's configuration to check identity, prices, meter tiers, cancellation,
and the registered webhook without creating a customer or subscription.
New hosted registrations persist `openvpm` when `STRIPE_OPENVPM_ACCOUNT_ID` is
set. Unknown account ownership fails closed. Checkout verifies that the new key
belongs to that configured account before creating a session.

Configure the complete `STRIPE_OPENVPM_*` group from `.env.example`. Monthly
and annual prices, meters, portal cancellation, tax registrations, and payment
method settings are account-specific; never copy IDs from Get Talky. Leave
OpenVPM automatic tax disabled until its own registration and product tax code
have been verified. Configure trial reminders in Stripe (7 days before charging)
with the charge date, amount, and cancellation link; the app also has its
existing 7/3/1-day lifecycle reminders.

Create the OpenVPM event destination at
`https://app.openvpm.com/api/webhooks/stripe-openvpm-subscription` for:

- `checkout.session.completed`
- `customer.subscription.created`, `customer.subscription.updated`, and `customer.subscription.deleted`
- `invoice.payment_succeeded` and `invoice.payment_failed`

Keep the Get Talky subscription destination and all original env values intact.
Each handler verifies its own secret and scopes every clinic lookup/update to
that account. Replayed events retain the existing event-ledger idempotency.
Checkout resumes, portal cancellation, quantity sync, and usage meters resolve
the account from the clinic row. The invoice-payment/Connect surface continues
to use the original key.

Before promotion, verify the new-account flow in a sandbox: cancellation keeps
the account without a running trial; retry offers the full 14 days; signed
completion grants access and records payment-method evidence; portal cancels
that subscription; a mismatched-account webhook changes no other clinic.
Verify an existing Get Talky clinic can still open its original billing portal.
Publish the matching marketing-site trial terms with this release. Reverting
`STRIPE_OPENVPM_ACCOUNT_ID` stops new account assignments but must not remove
OpenVPM credentials or its webhook while any clinics are assigned to it.

Once any clinic uses OpenVPM billing, rollback must retain this account-routing
code and database column. A code rollback to a revision that knows only Get
Talky would route those clinics to the wrong portal and usage meter. Disable
new account assignment instead of deleting the account boundary.
