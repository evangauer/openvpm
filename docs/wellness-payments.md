# Automatic wellness card payments (draft integration)

Clients can explicitly authorize card collection for each wellness enrollment in
**Portal → Wellness payments**. Staff can see status and turn collection off on
the client page. Existing enrollments and invoices remain manual. Periods before the consent date
in the clinic’s timezone are also excluded, so opt-in never collects arrears. Enrollment
cancellation revokes future collection; opt-out alone leaves the plan active.

## Design

OpenVPM remains the invoice and tax/schedule authority. Stripe Checkout in setup
mode saves a card through a SetupIntent; direct, off-session PaymentIntents on
the clinic's existing Connect account collect the resulting OpenVPM invoices.
There is no second Stripe subscription schedule and no relationship to the
clinic's hosted OpenVPM subscription. Account-scoped Customer and payment-method
IDs never cross clinics. No raw card details enter OpenVPM.

The persisted consent includes the tax-inclusive amount, currency, interval,
scope, version, and timestamp. Activation requires a completed SetupIntent,
matching customer and account, and a reusable card. Dynamic Checkout methods
are offered by Stripe; only a card activates this release. Use a card-compatible
payment-method configuration in the sandbox acceptance check. Changed price,
tax or cadence requires renewed authorization; mismatching invoices remain
manual. A setup return page never activates authorization or marks an invoice
paid. Signed Connect webhooks retrieve current Stripe objects, so old/repeated
events cannot regress payment status. The portal's Check setup status action can
recover a missed setup webhook.

Invoice generation and its unique collection reservation commit together. Each
run locks at most 100 due enrollments with SKIP LOCKED. A separate worker claims
at most 20 collections per invocation. For invoices issued early, the 23-hour
retry window starts when the worker claims the invoice on or after its due
date in the clinic’s timezone. It commits a start timestamp before
provider work, then creates an **unconfirmed** PaymentIntent and commits its ID
before confirmation. Provider calls have 10-second timeouts and the batch has a
200-second soft deadline. Pending claims become eligible again after a crash.
Known intents are retrieved and reconciled, never replaced. Unknown creates
older than 23 hours become `review_required`; Stripe's 24-hour idempotency
retention is not a permanent duplicate-payment guard.

Database triggers serialize invoice, line, adjustment and payment mutations
against the reservation. Staff and portal Checkout reject reserved invoices before
creating a session. Invoice Checkout webhooks check again before capture.
Wellness webhooks must match the stored Connect account and Session or
PaymentIntent ID. A worker checks the authorized customer, card, fee, currency
and amount before capture. A mismatch with Stripe places the invoice on hold
for review. Further events cannot release that hold. The payment record,
invoice balance and collection status commit together.

The existing staff refund flow recognizes the connected
PaymentIntent and refunds its application fee when one was collected. Collection
uses the existing Connect application-fee policy, snapshotted when queued.

Authentication-required and declined attempts stay reserved. The authenticated
portal can request cancellation; only after Stripe confirms cancellation can the
client use the existing hosted invoice Checkout. This provides on-session
reauthentication without a parallel charge. A lost capture response remains
pending until retrieval proves success. Opt-out cannot undo an already-submitted
charge. Recovery-held/deleted practices never start or reconcile provider work;
release the hold only through the existing practice recovery procedure.

## Configuration and activation

1. Apply the new Drizzle migrations, then `pnpm db:rls`. Use the least-privilege
   application role. Keep `WELLNESS_AUTOPAY_ENABLED=false` until acceptance.
2. Use **separate Stripe sandboxes** for development and CI, never shared live
   keys. Store a restricted key with the required Customer, Checkout,
   SetupIntent, PaymentIntent, refund and Connect permissions in the deployment's
   secret store. This feature uses `STRIPE_SECRET_KEY`, the clinic's existing
   chargeable Connect account, and `STRIPE_CONNECT_WEBHOOK_SECRET`.
3. Configure the Connect webhook `/api/webhooks/stripe-connect` for
   `checkout.session.completed`, `payment_intent.succeeded`,
   `payment_intent.payment_failed`, `payment_intent.requires_action`,
   `payment_intent.amount_capturable_updated`, and `payment_intent.canceled`,
   alongside existing invoice/account events. Signature verification is required.
   This change updates stripe-node to 23.2.0 / API 2026-11-18.endive; validate
   existing invoice Checkout, refunds and hosted subscriptions before promotion.
4. Schedule authenticated GET `/api/cron/wellness-billing` repeatedly (for example
   every 5 minutes) to drain due invoices in 100-enrollment batches. Schedule
   `/api/cron/wellness-collections` every minute with `CRON_SECRET`. For 1,000
   enrollments, budget at least 10 invoice batches and 100 collection batches
   (identity creation and confirmation are separate committed phases).
5. Monitor cron non-2xx responses, oldest pending collection age, and counts of
   `failed`, `authentication_required`, and `review_required`. These states are
   visible in the portal/client page; no automatic client email is sent by this
   worker. Keep existing invoice/receipt delivery procedures in use.
6. After sandbox acceptance, enable the flag in the intended environment, then
   have each client independently authorize in their authenticated portal.
   Staff cannot opt a client in or provide card details on their behalf.

## Reconciliation and rollback

Disable the flag to stop new enrollment setup/reservations and cancel unsettled
known intents on subsequent worker runs. Keep the worker and signed webhook
running so submitted payments settle. Keep the expanded schema and guards;
rolling code back while reservations remain requires explicit reconciliation.
Never delete reservations or manually mark a pending invoice paid.

For `review_required`, a maintainer must inspect the collection's exact account,
metadata collection ID, customer, currency, and amount in Stripe. For an unknown
create ID, locate the matching unconfirmed intent using Stripe request logs and
metadata. Under a database transaction, attach **only that verified intent ID**
and return the row to `pending`; the normal reconciler verifies its identity
before proceeding. If there is no intent, establish that no confirmation or
capture occurred before marking the collection `cancelled`. Do not reset
`started_at` or create a new charging key. Record the operator decision in the
clinic's audit process. A succeeded amount that does not match the reserved
invoice remains held for review; reconcile/refund in Stripe and the payment
ledger before releasing it.

## Verification

Run migrations in an isolated local PostgreSQL database, then:

```sh
WELLNESS_TEST_DATABASE_URL=postgresql://localhost/wellness_test \
  pnpm --filter @openpims/web exec vitest run lib/wellness
pnpm type-check
pnpm test
pnpm verify:oss-release
```

The PostgreSQL integration suite simulates Stripe and covers concurrent invoice
runs, durable reservations, lost create/capture responses, duplicate processing,
expired idempotency, successive monthly invoices, opt-out, declines,
authentication-required recovery, refunds, and held/deleted practices.
Separate 1,000-enrollment cases exercise manual scheduling and automatic
collection. The latter runs two workers with lost create and capture responses
and checks for one payment per invoice. It does **not** establish live Stripe
acceptance. Before activation, exercise hosted setup, successful off-session
capture, decline/3DS, webhook retry and reordering, portal reauthentication,
account disconnection, refunds/fee refunds, and crash recovery against a
separate Connect-enabled sandbox. Verify the existing hosted platform
subscription paths after the SDK/API update.

References: [saving payment methods and consent](https://docs.stripe.com/payments/save-and-reuse),
[idempotency retention](https://docs.stripe.com/api/idempotent_requests),
[direct charges](https://docs.stripe.com/connect/direct-charges), and
[webhook verification](https://docs.stripe.com/webhooks).
