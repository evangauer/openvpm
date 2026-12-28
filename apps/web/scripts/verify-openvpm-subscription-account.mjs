/** Read-only preflight. No Checkout, customers, subscriptions, or charges are created. */
import Stripe from "stripe";

const get = (name) => process.env[`STRIPE_OPENVPM_${name}`]?.trim();
const required = ["ACCOUNT_ID", "COUPON_FIRST_MONTH", "SECRET_KEY", "SUBSCRIPTION_WEBHOOK_SECRET", "PRICE_CLOUD_LOCATION", "PRICE_CLOUD_LOCATION_ANNUAL", "PRICE_AI_ACTION_OVERAGE", "PRICE_SCRIBE_MINUTE_OVERAGE", "PRICE_TEXT_SEGMENT_OVERAGE", "BILLING_PORTAL_CONFIGURATION"];
// Flat per-unit overage prices (cents) and meter event names. Keep in sync with
// CLOUD_USAGE_PRICING in apps/web/lib/billing/plans.ts and
// DEFAULT_METER_EVENT_NAMES in apps/web/lib/billing/stripe-meters.ts.
const overageSpecs = [
  ["PRICE_AI_ACTION_OVERAGE", 8, process.env.STRIPE_METER_EVENT_AI_ACTION_OVERAGE?.trim() || "openvpm_ai_action_overage"],
  ["PRICE_SCRIBE_MINUTE_OVERAGE", 3, process.env.STRIPE_METER_EVENT_SCRIBE_MINUTE_OVERAGE?.trim() || "openvpm_scribe_minute_overage"],
  ["PRICE_TEXT_SEGMENT_OVERAGE", 4, process.env.STRIPE_METER_EVENT_TEXT_SEGMENT_OVERAGE?.trim() || "openvpm_text_segment_overage"],
];
const missing = required.filter((name) => !get(name));
if (missing.length) {
  console.error(JSON.stringify({ ready: false, missing: missing.map((name) => `STRIPE_OPENVPM_${name}`) }));
  process.exit(1);
}

const client = new Stripe(get("SECRET_KEY"), { apiVersion: "2026-07-29.dahlia" });
try {
  const account = await client.accounts.retrieve(null);
  if (account.id !== get("ACCOUNT_ID")) throw new Error("The key belongs to a different account.");
  if (!account.charges_enabled) throw new Error("Charges are not enabled on the OpenVPM account.");
  const coupon = await client.coupons.retrieve(get("COUPON_FIRST_MONTH"), { expand: ["applies_to"] });
  if (!coupon.valid || coupon.duration !== "once" || coupon.percent_off !== 99) throw new Error("Expected a valid one-time 99% discount.");
  const priceSpecs = [
    ["PRICE_CLOUD_LOCATION", "month", 9900],
    ["PRICE_CLOUD_LOCATION_ANNUAL", "year", 79000],
  ];
  for (const [name, interval, amount] of priceSpecs) {
    const p = await client.prices.retrieve(get(name));
    if (interval === "month" && coupon.applies_to && !coupon.applies_to.products.includes(p.product)) throw new Error("Coupon does not cover Cloud.");
    if (!p.active || p.transform_quantity || p.currency !== "usd" || p.unit_amount !== amount || p.recurring?.interval !== interval || p.recurring?.interval_count !== 1 || p.recurring?.usage_type !== "licensed") {
      throw new Error(`Invalid ${name}: expected active USD ${amount} cents per ${interval} per location.`);
    }
  }
  for (const [name, cents, expectedEventName] of overageSpecs) {
    const p = await client.prices.retrieve(get(name));
    if (!p.active || p.currency !== "usd" || p.recurring?.interval !== "month" || p.recurring?.interval_count !== 1 || p.recurring?.usage_type !== "metered" || !p.recurring.meter || p.billing_scheme !== "per_unit" || p.unit_amount !== cents || p.transform_quantity) {
      throw new Error(`Invalid ${name}: expected a monthly metered USD ${cents} cents per unit price on a meter.`);
    }
    const meter = await client.billing.meters.retrieve(p.recurring.meter);
    if (meter.status !== "active" || meter.event_name !== expectedEventName || meter.default_aggregation?.formula !== "sum") throw new Error(`Invalid ${name} meter binding.`);
  }
  const portal = await client.billingPortal.configurations.retrieve(get("BILLING_PORTAL_CONFIGURATION"), { expand: ["features.subscription_update.products"] });
  const { subscription_cancel: cancel, subscription_update: update, payment_method_update: paymentMethod } = portal.features;
  if (!portal.active || !cancel.enabled || !paymentMethod.enabled) throw new Error("The customer portal must allow cancellation and payment-method updates.");
  // The renewal emails tell a clinic it keeps the month it paid for.
  if (cancel.mode !== "at_period_end") throw new Error("The customer portal must cancel at the end of the paid period.");
  const previousPrice = get("PRICE_CLOUD_LOCATION_PREVIOUS");
  if (previousPrice === get("PRICE_CLOUD_LOCATION")) throw new Error("The current monthly price is still the previous one.");
  if (previousPrice && update.enabled && update.products?.some((product) => product.prices.includes(previousPrice))) throw new Error("The customer portal still offers the previous monthly price.");
  const events = ["checkout.session.completed", "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted", "invoice.payment_succeeded", "invoice.payment_failed"];
  const destination = "https://app.openvpm.com/api/webhooks/stripe-openvpm-subscription";
  let webhookReady = false;
  for await (const endpoint of client.webhookEndpoints.list({ limit: 100 })) {
    if (endpoint.url === destination && endpoint.status === "enabled" && events.every((event) => endpoint.enabled_events.includes("*") || endpoint.enabled_events.includes(event))) webhookReady = true;
  }
  if (!webhookReady) throw new Error("The dedicated OpenVPM subscription webhook destination is missing or incomplete.");
  console.log(JSON.stringify({ ready: true, accountId: account.id, priceChecks: "passed", portalChecks: "passed", webhookChecks: "passed", automaticTax: get("TAX_ENABLED") === "true", note: "Verify account-specific tax registrations and discounted first invoice before promotion; sandbox checkout and signed delivery acceptance are still required." }));
} catch (error) {
  // Stripe error objects can contain request details: print only a safe summary.
  console.error(JSON.stringify({ ready: false, error: error instanceof Stripe.errors.StripeError ? `Stripe API preflight failed (${error.code ?? error.type}).` : error.message }));
  process.exitCode = 1;
}
