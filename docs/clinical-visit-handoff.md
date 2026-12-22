# Visit estimates, owner copies and missed follow-ups

1. **Review costs.** During an exam, an administrator or front desk teammate
   can add catalog items in Charge capture and select **Save visit estimate**.
   The estimate is linked to this visit and creates no payment or inventory
   movement. Already dispensed items belong on the invoice. Open **Review
   estimate** under Invoice state to check the lines and proposed total.
   Document the owner's decision using the clinic's existing consent process.
   Billing can convert the estimate once to a draft invoice. Check visit work
   and stock after conversion. An estimate alone records no approval.
2. **Review the owner copy.** Finalize the clinical handoff, then select
   **Download discharge**. Verify the patient, owner, instructions, medications,
   warnings and current booking. The signed record keeps the original follow-up.
   The current handout uses the replacement booking if one exists. A missed
   booking prompts the owner to contact the clinic. If signed text conflicts
   with current plans, ask the clinician to review it before distribution.
   The download produces a local PDF. Record delivery separately at checkout.
3. **Recover a missed booking.** Use **Follow-up work queue** on the dashboard.
   A cancellation or no-show returns the visit to the original assignee or
   clinic team. Open **Rebook follow-up**, confirm the correct patient and
   select an eligible future appointment. Document an alternative outcome
   only after the appropriate team member has reviewed it. Recheck the queue.
   If another teammate resolved the item, refresh before trying again.
   Resolution notes stay on the visit and are excluded from the owner copy.

## Rehearsal

Use synthetic visits in an isolated database. Confirm an estimate has a zero
paid balance, cancel a scheduled follow-up, download the current owner copy,
rebook, then cancel the replacement. The work should return once. Verify the
signed fields, attribution, current link and revision before closing the drill.

The follow-up constraint migration must precede application rollout. Keep
the schema and recorded resolutions if reverting the UI. Restoring the old
constraint requires a separate review of every resolved scheduled follow-up.
