# Rehearse a clinic switch

Use **Settings → Data → Import Data**, choose a source such as ezyVet, then open
**Rehearse a clinic migration**. Use a synthetic or approved de-identified
sample first. The check runs in the browser. It never creates records, sends
messages, imports card details or initiates payments.

## Prepare one consistent export

- Record the export cutoff and counts from the original system. Use the same
  clinic, currency, date range and inclusion rules across reports. Keep source
  copies private and unchanged. Keep IDs as text, including leading zeros.
- Download the column templates. Map Contacts to Owners and Animals to Patients.
  Use the same Client ID in both. Include Patient ID on animals, vaccination
  rows and visit notes. Use ISO dates such as `2026-04-16`. Preserve quoted
  line breaks. Review differences in the source vendor's export before mapping.
- Include one active wellness enrollment per row, with a unique Enrollment ID,
  the patient's ID, plan name, monthly or annual interval and amount per cycle.
  Supply a separate balance file with one nonnegative total per owner.
  Enter independent monthly, annual and receivables totals using a decimal point.
  Reconcile credits, other currencies, inactive plans and historical payments
  separately. Never include card data.
- Give each file its source count, excluding the header. Owners and patients are
  required. A zero with no file declares an empty optional category. A blank
  count leaves coverage unknown. Keep each CSV within 5 MB and 10,000 rows.
  For larger exports, group complete owner households together and reconcile
  all batches against the full source totals, including duplicates across batches.

## Review and rehearse

1. Download the report. Row 1 means the first data record. Investigate every
   discrepancy, including repeated history, shared emails, same-name pets and
   references that disagree. Resolve them using the original system. A matched
   row only means its source references passed these checks.
2. In a separate test clinic, preview and commit the supported CSVs in order
   from owners to patients, vaccinations and visit notes. Use a new preview
   whenever the source changes. Compare inserted, reconciled, skipped and
   rejected rows against the report. Repeat the previews and check for zero
   unexpected inserts.
3. Keep the old system accessible. Attachments, labs, prescriptions, original
   signatures, financial ledgers and payment authorizations need separate
   verification. The wellness and balance files are for reconciliation only.
   Do not treat a plan row as authorization to collect money.

## Staff training and go-live checklist

- [ ] Front desk finds the correct owner and patient, checks two pets with the
      same name, books a visit and can recover a cancelled follow-up.
- [ ] A clinician compares source records with the patient timeline, including
      dates, vaccinations, missing notes and documents. Record exceptions and
      who owns each correction.
- [ ] Billing checks balances and each plan's amount, cadence and next due date
      against the source. Confirm who will stop old billing and obtain any new
      authorization before enabling collection. Test an estimate and payment
      workflow with synthetic data.
- [ ] The clinic lead verifies access by role, an isolated backup restore,
      staff training, a fallback to the prior system and a plan for changes
      made since the export. Agree on a cutoff and who can halt the switch.
- [ ] Obtain explicit clinic approval for a separate production cutover.
      Repeat reconciliation after the final export and review the first day's
      appointments, records and balances with the team.
