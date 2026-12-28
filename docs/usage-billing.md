# Usage billing (OpenVPM Cloud)

OpenVPM Cloud includes an allowance of AI and texting usage with every location
and bills overage above it. This page describes the rules, how the app
measures and bills usage, and the exact Stripe setup an operator needs.

**Self-hosted installs are not affected.** With `HOSTED_BILLING_ENABLED` unset,
OpenVPM uses your own AI and texting provider keys, records no usage, makes no
Stripe calls, and applies no caps.

The numbers below live in one place in code: `CLOUD_USAGE_PRICING` in
[`apps/web/lib/billing/plans.ts`](../apps/web/lib/billing/plans.ts).

## What a location includes

A clinic's first monthly Cloud subscription costs $0.99 per location for the first month and $99 per location per month thereafter. That includes a clinic whose free trial ended without a subscription. A returning subscriber pays $99 from the start. Annual billing is $790 per location per year.
A location added during that first month is billed from the first renewal.

| Unit | Included per location, per usage period | Overage | Trial |
| --- | --- | --- | --- |
| AI action | 300 | $0.08 each | Stops at 100 |
| Scribe minute | 300 | $0.03 each | Stops at 300 |
| Text segment | 1,000 | $0.04 each | Not available until the first paid invoice |

- Allowances scale with the number of locations Stripe bills: a clinic with
  three locations includes 900 AI actions, 900 Scribe minutes and 3,000 text
  segments per period.
- The **usage period** is monthly on both monthly and annual plans. On a
  monthly plan it is the subscription's billing period. On an annual plan it
  is the monthly period of the overage items (which share the annual plan's
  billing anchor). Usage resets at the start of each usage period.
- During a trial nothing is billed as overage. Each unit has a hard stop for
  the whole trial instead (per clinic, not per location).

### Units

- **AI action**: one in-chart SOAP draft ("Draft with AI") or one OpenVPM Agent
  request, counted when the provider returns a result.
- **Scribe minute**: recorded audio, measured by the server from the audio it
  receives (never from what a device reports), rounded up per recording. A
  note drafted from a Scribe recording is part of Scribe and is not an AI
  action. A note drafted from a pasted or typed transcript is an AI action.
- **Text segment**: one carrier segment of an outbound text, counted from the
  exact body sent, including the clinic name and the opt-out footer. Plain
  text (GSM-7) fits 160 characters in one segment and 153 per segment once a
  message is split; text with any character outside GSM-7 (emoji, curly
  quotes, many accented letters) is sent as UCS-2, 70 characters in one
  segment and 67 per segment once split. Inbound texts are free.

## How usage is measured and billed

Every metered event is one row in `usage_records`:

- `feature` (`agent`, `soap_draft`, `scribe_audio`, `sms_out`) and `unit`
  (`ai_action`, `scribe_minute`, `text_segment`);
- `quantity` (measured), `billable_quantity` (counted against the allowance;
  0 for a note drafted from a Scribe recording) and `overage_quantity`;
- `source_key`, unique per practice and feature, so retries and replays are
  never counted twice (for example `sms:<send attempt id>`, or
  `recording:<recording id>:<audio seconds so far>` for each part of a
  recording);
- `occurred_at`, provider, model, input/cached/output/thinking tokens, and an
  internal cost estimate (operator use only).

When an event is recorded, the app takes a per-practice, per-unit lock, sums
the period's billable usage so far, and stores the part of the event above the
allowance as `overage_quantity`. Summed over a period, that always equals
`max(0, used − allowance)`. Overage is decided against the allowance in effect
when the usage happens.

Scribe writes the recording's minute counter and its usage row in the same
database transaction, so a part of a recording is either counted in both or in
neither. AI usage is written in the same transaction as the request it
measures; a request that fails is not charged. A text's usage row is written
right after the provider accepts it; if that write fails, the hourly
reconciliation writes the missing row from the send attempt.

Only overage reaches Stripe. Each row with overage is reported once to the
unit's meter with `timestamp` set to `occurred_at` and `identifier` set to
`usage:<row id>`, right after the transaction commits. The hourly
`/api/cron/usage-reconcile` job retries anything unsent. Stripe accepts meter
events up to 35 days old; older unsent overage stays in the ledger and is not
sent. Overage that happened before the subscription carried the overage prices
is not sent either, because Stripe could not bill it.

### Annual plans

A monthly metered price on an annual subscription is a Stripe
[mixed-interval subscription](https://docs.stripe.com/billing/subscriptions/mixed-interval),
which requires
[flexible billing mode](https://docs.stripe.com/billing/subscriptions/billing-mode).
Checkout creates new subscriptions in flexible mode. Stripe Checkout cannot
create mixed-interval subscriptions itself, so Checkout shows only the location
price and the app adds the three monthly overage items right after the
subscription exists. Older annual subscriptions are migrated to flexible mode
(a one-way change) before the items are added. Monthly subscriptions need no
migration.

Annual clinics therefore get one invoice per year for locations and, in any
month with overage, a monthly invoice for overage. Stripe applies one dunning
behavior per subscription: a failed overage payment affects the whole
subscription.

## Trial caps, warnings and where usage shows

- **Trial hard stops.** During a trial, an AI action (Agent, in-chart draft,
  or a Scribe draft from a pasted transcript) is refused once the trial's 100
  are used, and Scribe stops recording once 300 minutes are used (the part
  that reaches the limit is kept). The app and the API say why and when more
  becomes available: the Agent API answers `402` with that message. Paid
  plans are never stopped; usage above the allowance is billed.
- **Texting** on OpenVPM Cloud starts with the first paid invoice (or an
  active subscription, which Stripe only reaches after a payment). Until
  then sends are refused with that reason and the Messaging settings say so.
- **Warnings.** At 80% and 100% of an allowance or trial limit, staff see a
  banner across the app, and each clinic admin gets one email per unit, usage
  period and threshold.
- **Plan & Billing** shows a card per unit with the period dates, used versus
  included, overage so far and the overage projected at the current pace.
- **Operators** see usage, overage, overage not yet sent to Stripe (and why),
  estimated provider cost against revenue, and the monthly versus annual
  split on the admin page.

## Stripe setup

Do this in each Stripe account that bills subscriptions (the original account
and, if configured, the separate OpenVPM account). IDs are account-specific.

### 1. Create three meters

| Display name | `event_name` | Aggregation | Value key | Customer mapping |
| --- | --- | --- | --- | --- |
| AI actions over allowance | `openvpm_ai_action_overage` | Sum | `value` | `stripe_customer_id` |
| Scribe minutes over allowance | `openvpm_scribe_minute_overage` | Sum | `value` | `stripe_customer_id` |
| Text segments over allowance | `openvpm_text_segment_overage` | Sum | `value` | `stripe_customer_id` |

With the API:

```sh
stripe billing meters create \
  -d "display_name=AI actions over allowance" \
  -d "event_name=openvpm_ai_action_overage" \
  -d "default_aggregation[formula]=sum" \
  -d "customer_mapping[type]=by_id" \
  -d "customer_mapping[event_payload_key]=stripe_customer_id" \
  -d "value_settings[event_payload_key]=value"
```

Repeat for the other two. Use raw ingestion (the default), not
pre-aggregated. If you choose different event names, set
`STRIPE_METER_EVENT_AI_ACTION_OVERAGE`, `STRIPE_METER_EVENT_SCRIBE_MINUTE_OVERAGE`
and `STRIPE_METER_EVENT_TEXT_SEGMENT_OVERAGE` to match.

### 2. Create three flat per-unit monthly prices

On the OpenVPM Cloud product, one price per meter. These are flat per-unit
prices with no free tier: the app has already removed the allowance.

| Env var | Unit amount | Interval | Usage type | Meter |
| --- | --- | --- | --- | --- |
| `STRIPE_PRICE_AI_ACTION_OVERAGE` | 8 (USD cents) | month | metered | AI actions over allowance |
| `STRIPE_PRICE_SCRIBE_MINUTE_OVERAGE` | 3 (USD cents) | month | metered | Scribe minutes over allowance |
| `STRIPE_PRICE_TEXT_SEGMENT_OVERAGE` | 4 (USD cents) | month | metered | Text segments over allowance |

```sh
stripe prices create \
  -d "product=<cloud product id>" \
  -d "currency=usd" \
  -d "unit_amount=8" \
  -d "billing_scheme=per_unit" \
  -d "recurring[interval]=month" \
  -d "recurring[usage_type]=metered" \
  -d "recurring[meter]=<AI actions meter id>"
```

For the separate OpenVPM account set `STRIPE_OPENVPM_PRICE_AI_ACTION_OVERAGE`,
`STRIPE_OPENVPM_PRICE_SCRIBE_MINUTE_OVERAGE` and
`STRIPE_OPENVPM_PRICE_TEXT_SEGMENT_OVERAGE`.
`node apps/web/scripts/verify-openvpm-subscription-account.mjs` checks those
prices and their meters without creating anything.

### 3. Subscription webhook events

No new events are needed. The subscription webhook already receives
`customer.subscription.created`, `customer.subscription.updated`,
`customer.subscription.deleted`, `checkout.session.completed` and
`invoice.payment_succeeded`; from them the app stores each clinic's billing
period, usage period, billing cadence and billed location quantity.

## Rollout from the earlier tiered prices

The earlier setup used one tiered metered price per subscription for AI runs
and texts (`STRIPE_PRICE_AI_OVERAGE`, `STRIPE_PRICE_SMS_OVERAGE`, meters
`openvpm_ai_run` and `openvpm_sms`), attached to monthly subscriptions only.

1. Apply migration `0120_usage_billing_periods`. It adds the new usage columns
   and backfills existing rows (earlier rows keep counting toward the period
   they fall in and carry no overage), and marks Scribe recordings already
   metered as 10-minute runs so they are not billed again by minute.
2. Deploy. From now on usage and overage are recorded; nothing is sent to the
   old meters. Until a clinic's subscription carries the new prices, usage
   above its allowance is never charged, so the app says nothing about
   overage to that clinic: Plan & Billing shows usage against the allowance
   without overage figures or prices, and no allowance warning banner or
   email is sent. Trial limits and their warnings apply from this step.
3. Create the meters and prices above and set the three
   `STRIPE_PRICE_*_OVERAGE` variables (and the `STRIPE_OPENVPM_` ones if used).
4. Within an hour, `/api/cron/usage-reconcile` attaches the new overage items
   to every live subscription (25 per run, oldest first), migrating annual
   subscriptions to flexible billing mode first, and then removes the old
   tiered items (nothing is invoiced for them at removal). Each clinic's
   billing sync state in
   Plan & Billing shows the result. Any subscription change (a location
   added, a renewal) does the same immediately.
5. Overage is sent for usage after a clinic's subscription carries all three
   new prices. Keep the old price variables set until every subscription has
   been migrated, then they can be removed.

## Cost controls

- Scribe transcribes with `gemini-3.5-flash` when the AI model is Gemini
  (override with `SCRIBE_TRANSCRIPTION_MODEL`), at the minimal thinking level.
  The smaller Flash-Lite tier costs about a fifth as much per minute but
  returned nothing for clear speech in about one part in ten when measured,
  so it is not the default; see [scribe.md](scribe.md).
- In-chart drafts, Scribe note drafts and the Agent run at a low thinking
  level. The level is always set explicitly, never left to the model default.
- The drug-name spelling list is part of the transcription system prompt,
  which is identical for every part of a clinic's recordings. No cached
  tokens were reported when this was measured, so the cost estimate assumes
  the list is billed in full with each 20–45 second part.
- Token usage from every provider response is recorded with its cost
  estimate, so the operator can compare provider cost with what clinics pay.

Rough provider cost per unit (used for the margin check in
`CLOUD_USAGE_PRICING`): an AI action about $0.025, a Scribe minute about
$0.0085 including its note draft, a text segment about $0.012. Each overage
price is at least three times its estimated cost.

## Abuse alert

Operators are alerted once per period when a clinic's usage of a unit passes
3,000 AI actions, 6,000 Scribe minutes or 10,000 text segments per billed
location. Usage above the allowance is billed, so the alert is only for volume
that deserves a human look.
