# Inspecting receptionist recovery

The receptionist stores pending messages and ownership proofs on its private persistent volume. Preserve that volume when diagnosing a failed call. Replacing it with an empty directory can separate a call from undelivered messages and its admission proof.

The read-only inspection command reports call IDs, pending event counts and types, unresolved admissions, pending termination retries, and transfer holds. It does not contact OpenVPM or the voice provider, initialize a directory, deliver messages, end calls, or release allowance. It never prints transcripts, messages, telephone numbers, lease tokens, webhook proofs, or worker identity. Provider call identifiers are hidden by default.

From a source checkout with dependencies installed:

```sh
pnpm --filter @openpims/receptionist-runtime inspect --state-dir /path/to/existing/private-volume
pnpm --filter @openpims/receptionist-runtime inspect --state-dir /path/to/existing/private-volume --call-id OPENVPM_CALL_UUID
```

In the runtime image, use the bundled entry point with the same mounted volume:

```sh
node /app/apps/receptionist/dist/inspect-cli.js --state-dir /var/lib/openvpm-receptionist
```

`RECEPTIONIST_STATE_DIR` can supply the directory instead. The command does not load a `.env` file and does not need provider credentials. For an operator who must match a call to the provider's records, add `--include-provider-ids` explicitly. Keep that output in your private operational records.

| Inspection state | Meaning and next step |
| --- | --- |
| `delivery_pending` | Received evidence is still on disk. Restore the OpenVPM connection and durable storage so the owning worker can deliver it. Do not discard the queue. |
| `settlement_pending` | Local termination evidence exists, but its final settlement may need retry. The normal worker recovery path preserves its original terminal evidence. |
| `transfer_outcome_unconfirmed` | A transfer was initiated without a durable outcome. Establish whether the provider transferred or ended the call before reconciliation. A failed request or missing response does not prove the destination was unanswered. |
| `awaiting_worker_recovery` | A call has local state without terminal evidence. Confirm worker health and the authoritative OpenVPM call state. Local files alone do not establish whether the remote lease expired. |

An unresolved admission can mean that every HTTP response was lost after the server committed the admission. Its private journal proof must remain intact for the owning worker's retry. A termination retry also remains pending until the provider confirms the original action; the inspection command never performs it.

The inspection is an observation, not an atomic snapshot of an active worker. `recordsChangedDuringRead` reports files that disappeared during the scan. Re-run the command after the service has stabilized. An invalid record, identity mismatch, symlink, or missing worker identity produces a static error and no partial inventory. Preserve those files for investigation; do not edit JSON, fabricate terminal evidence, remove transfer markers, or change database allowance rows.

Use the supported reconciliation procedure only after verifying the exact call's outcome and obtaining exclusive ownership of its worker volume. Inspection by itself does not provide that ownership or verify provider outcome.

## Reconcile a verified outcome

Use this only when normal worker recovery cannot establish whether the call transferred or ended. An operator must independently verify the **exact provider call**, such as in the provider's call records. A timeout, a failed HTTP response, or an empty transcript is not evidence that a transferred staff leg ended. If the outcome is still unknown, keep the reservation held and investigate.

1. Pause the affected location and stop its voice worker. Preserve and mount the **original** persistent volume. Allow its existing 90-second lease to expire. Do not run the command against a copied or replacement volume.
2. Inspect the call and locate its provider record with the opt-in provider identifiers above. Record an opaque provider-event or incident reference, without caller information or credentials.
3. Supply `OPENVPM_URL`, `RECEPTIONIST_INTERNAL_TOKEN` and `RECEPTIONIST_STATE_DIR` through your service environment. Provider API credentials are not needed. HTTPS is required unless `RECEPTIONIST_ALLOW_HTTP=true` is explicitly set for a trusted private development network.
4. Inspect authoritative ownership without changing the call:

   ```sh
   pnpm --filter @openpims/receptionist-runtime reconcile --call-id OPENVPM_CALL_UUID
   ```

5. After independent verification, explicitly apply the outcome:

   ```sh
   pnpm --filter @openpims/receptionist-runtime reconcile \
     --call-id OPENVPM_CALL_UUID --apply --outcome transferred \
     --evidence-reference PROVIDER_EVENT_OR_INCIDENT_REFERENCE
   ```

   Use `--outcome terminated` only after confirming the untransferred call ended. The command **does not hang up or transfer a telephone call**. In an image, invoke `node /app/apps/receptionist/dist/reconcile-cli.js` with the same arguments. Build the runtime first when running from source.

The command exclusively locks the local worker volume, then claims only that worker's expired call lease. A running worker, active lease, missing outbox, identity mismatch, conflicting terminal evidence or a full event ledger refuses reconciliation. No force option is provided. Use a local filesystem with SQLite locking; network filesystems are unsupported. Upgrade or stop older worker versions that predate the volume lock before maintenance.

The decision and stable ownership proof reach durable storage before the server claim. All pending caller events are delivered through the normal idempotent receiver, and an operator reconciliation event records the outcome and reference. A manual decision never upgrades uncertain usage to verified usage. If the outbox already contains verified provider-termination evidence and duration, that evidence is preserved and the command reports `verified_evidence_preserved`; otherwise it reports `conservative_unverified`. Neither is a provider invoice. A confirmed staff transfer is preserved without issuing a hangup. An ordinary runtime record marked ready for settlement is reopened for audit delivery before a new manual completion; that flag alone never proves the operator decision was recorded.

If delivery or storage fails, leave the volume intact and retry the **same call, outcome and evidence reference**. The durable proof and original pending messages are reused. Never change the decision merely to bypass an error, edit the journal, remove a transfer marker, or manually release allowance. The command cannot repair a missing volume or settle local messages after an unrelated remote completion; those cases remain held for investigation.

After successful settlement, confirm the operator evidence and messages in the practice inbox, restart the worker on its original volume, and review service readiness before reactivating. Resolving the technical call does not complete staff follow-up automatically.

If the server had already completed an ordinary call and only its acknowledgement was lost, the command reports `completion_retried` with `manualDecisionRecorded: false`. It retries the original completion without claiming to have added a new operator decision to an ended call. A prior manual reconciliation is reported as such only after its exact audit event is acknowledged.
