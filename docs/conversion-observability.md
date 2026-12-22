# Conversion evidence and reconciliation

OpenVPM’s clinic conversion funnel uses exact, locally auditable evidence. The
canonical repairable projection is `practice_conversion_milestones`; browser
journey telemetry remains in `funnel_events` and is not a business-stage source
of truth.

The platform-admin pilot workspace adds a separate, audited operating layer for
qualified clinics. Pilot stages and decisions never replace the canonical
conversion evidence below.

## Canonical definitions

| Milestone                | Exact source                                                                                                                         | Occurrence time                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| Registered               | committed `practices` row                                                                                                            | `practices.created_at`                              |
| Activated                | earliest non-demo client plus earliest non-demo appointment                                                                          | later of practice, client, and appointment creation |
| Payment method collected | signed subscription `checkout.session.completed` with `mode=subscription`, `payment_method_collection=always`, and a subscription id | signed Stripe `event.created`                       |
| First positive payment   | signed subscription `invoice.payment_succeeded` with `amount_paid > 0`, valid currency, and a subscription id                        | signed Stripe `event.created`                       |

`observed_at` is when the projection first saw evidence. It is never used as a
conversion timestamp. Reconciliation may repair `occurred_at` to an earlier
exact source event but never moves it later.

Current `billing_status=active` is reported separately as current state. It does
not prove when a payment happened. A subscription id does not prove that a card
was collected. Zero-dollar trial invoices do not prove a positive payment.

### Between signup and activation

Two practice-level measures explain where a new clinic stops before it is
activated. Both appear on the platform admin page and in the weekly digest.

- **Reached workspace** means the clinic used its workspace with a trial, a
  subscription, or a preview. The evidence is
  `settings.onboardingState.workspaceOpenedAt`, written once by
  `settings.markWorkspaceOpened`, or a completed setup wizard, or a client or
  appointment that is not sample data, or activation. All of these need
  access: the tRPC access gate refuses these mutations for a read-only clinic.
  Registering alone never counts, so signups minus reached workspace are the
  clinics that stopped at the card or never signed in. For signups older than
  the marker, that number also includes clinics that opened their workspace
  and added nothing.
- **Signup arm** comes from `settings.growthExperiments.previewBeforeCard.arm`
  (`preview` or `control`), assigned at registration while
  `HOSTED_PREVIEW_PERCENT` is above 0. Signups made while it is 0 are
  `unassigned`. The funnel is reported for each arm so the experiment can be
  read without exporting clinic rows.

Browser events add aggregate detail between these milestones. They are
reported once per anonymous visitor, can be blocked like any browser
telemetry, and are never a business-stage source of truth:
`checkout_returned` (`result`: success or cancelled; `placement`: signup,
settings, or setup), `workspace_opened` (`arm`, `model`),
`first_visit_step_completed` (`step`: client, patient, or appointment in the
guided first clinic day), `import_committed`, and
`migration_review_requested`. They carry only fixed labels, never clinic,
client, or patient data.

## Legacy quarantine

Historical `funnel_events` named `registration`, `activation`, `card_added`, or
`paid` are retained for audit compatibility but excluded from canonical reports.
Some legacy payment-stage rows were derived from status or update timestamps, so
they cannot be assigned a trustworthy occurrence time. They are surfaced only
as data-quality counts. Unknown is not treated as zero and receives no synthetic
date.

The migration backfills registration and activation only, because those stages
have exact local source timestamps. Stripe evidence is captured prospectively in
the system-only `stripe_events` claim ledger. It stores an allowlisted event id,
object id, event time, evidence kind, practice mapping, and positive amount and
currency where relevant—never a raw Stripe payload or customer contact data.

### Unmapped subscription receipts

Both subscription endpoints check the signing secret and the billing account
before applying a subscription. If a subscription without a practice hint
matches no active clinic on that account, billing rolls back. A separate
transaction stores the signed event claim without a practice link. A successful
write or an existing claim allows acknowledgement. A failed write or an
ambiguous practice match returns HTTP 500 for retry.

An unmapped claim cannot grant access, send a receipt or count as a conversion.
The dashboard counts unlinked claims that have qualifying conversion evidence.
Other event types retain only the deduplication fields. Investigate the event
in the billing account identified by the operations alert. Confirm the
authoritative mapping before any separately reviewed repair. Redelivery of
the same event ID does not reassign it. The hourly reconciliation job only
projects evidence already linked to a practice.

## Repair and monitoring

`GET /api/cron/conversion-reconcile` runs hourly through `apps/web/vercel.json`.
It is protected by the normal cron secret and reads only local Postgres evidence;
it never calls Stripe. Configure either the global `CRON_HEARTBEAT_URL` or the
job-specific `CRON_HEARTBEAT_CONVERSION_RECONCILE_URL` and alert when the job is
missing or failed.

The platform admin funnel and weekly activation digest expose:

- legacy business-stage rows excluded;
- clinics with unknown payment-method or positive-payment evidence;
- missing registration or activation projections;
- mapped Stripe evidence not yet projected; and
- signed Stripe evidence that could not be mapped to an active practice.

Journey cohorts are anchored to each anonymous visitor's all-time first-party
touch, then filtered to the reporting window. Returning visitors are not
re-cohorted. Abandonment ages from the exact stage event: first touch before a
demo, demo submission before registration, and each canonical milestone after
registration.

Clinic setup reporting is similarly durable. Setup starts at the first saved
`onboardingIntentSelectedAt` (with the legacy step cursor or completion marker
as fallbacks), and that first timestamp never changes when a clinic revisits its
path. `journeyLastProgressAt` advances only after a setup action is persisted
successfully and is used to age stalled setup in the recovery queue. Completion
is also first-write-wins, so reopening or replaying the finish action cannot
move a clinic into a newer cohort.

Sample clinic IDs are cumulative provenance. Clearing sample data soft-deletes
the rows but retains every ID with a `clearedAt` marker; reseeding merges new IDs
into that history and clears the marker. This prevents old sample rows from
becoming apparent real activation evidence. Account creation, starter catalog
seeding, sample seeding, and initial provenance commit together, while clear and
reseed operations are serialized per practice.

Investigate non-zero projection drift if it persists beyond one hourly run.
Unmapped Stripe evidence needs an operator to correct the authoritative Stripe
customer/subscription-to-practice mapping; do not edit evidence timestamps or
copy a milestone between practices.

## Deployment checklist

1. Apply Drizzle migrations before deploying web code.
2. Re-apply `packages/db/rls/enable-rls.sql` in hosted environments and verify
   the `openpims_app` role can use system bypass while tenant sessions see no
   conversion or Stripe evidence rows.
3. Confirm Stripe sends `checkout.session.completed` and
   `invoice.payment_succeeded` to the subscription webhook with the subscription
   signing secret.
4. Confirm `CRON_SECRET`, the hourly reconciliation schedule, and heartbeat
   monitoring are active.
5. Inspect the admin evidence-quality panel after the first reconciliation run.

## Reading signup and activation reports

The journey cohort starts at a visitor's earliest recorded entry across the
website, demo, and app. The reports and the hourly repair share one list of
events that can be an entry (`FIRST_TOUCH_EVENT_NAMES`). Each step counts a
visitor once.

- **Demo.** A visitor counts here once they choose a role and get into the
  sample clinic. Older visits also had to give an email first, so expect this
  step to rise after that requirement was removed.
- **Two signup paths.** Standard signup is one page at `/register`, so arriving
  and seeing the account form happen together. Earlier versions asked a few
  questions first. The clinic builder at `/start` now opens only for a saved
  build or `?walkthrough=1`; everyone else goes to `/register`.
- **Comparing the paths.** A visitor can try both, so their lines can overlap;
  "Either path" counts each person once. Seeing any builder scene counts as
  arriving, because the builder did not always record the arrival itself. Its
  scenes have also changed over time, so compare windows that used the same
  version.
- **Submitted and registered.** A submission is an attempt. Only the registered
  milestone counts as success, and the clinic's saved `buildFlow` setting
  decides which path it is listed under.
- **Repaired entries.** When a clinic registers with a visitor ID that has no
  recorded entry, the hourly repair adds one. It keeps the clinic in its
  cohort and never counts as a browser arrival at a signup page.
- **Where visitors came from.** Organic search and AI assistant first touches
  use the `utm_medium` recorded on arrival (`organic` or `ai-assistant`). An
  entry without one is unknown, and later visits do not fill it in. The
  campaign that brought a visitor can differ from the link that opened signup.
- **Scene timing** is a separate report that includes returning visitors who
  were active during the window.

Browser counts can differ from clinic records, because browsers can block them.

Known bots, such as search crawlers, link previews, and page testers, are left
out by the name they send (`apps/web/lib/known-bots.ts`). Bots that pose as a
normal browser still count. Visits saved before this check include known bots,
so visitor counts drop when a deployment picks it up without any people being
lost.

The clinic report places each registered clinic that is not activated at its
last recorded step. Clinics with no record of using their workspace are split
by payment-method evidence; neither group shows why the clinic stopped. The
rest are split by whether they have a client and an appointment that are not
sample data. If a clinic has both without activation, check reconciliation
before treating the gap as a product issue.
