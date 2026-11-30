# AI receptionist

The receptionist answers a connected practice phone number with Grok Voice. It can use approved practice information, save messages and appointment requests, and transfer callers to a configured staff number. Staff review the results in **AI Receptionist → Calls & messages**. Administrators configure each location under **Receptionist settings**, also linked from **Settings → AI Receptionist**.

An appointment request is not a booking. Staff confirm availability and book through the usual schedule. The receptionist cannot read patient charts, prescribe treatment, or provide clinical advice. It identifies itself as AI; configure your practice's greeting, hours, contact instructions and emergency directions before turning it on.

## What is included

- Practice-scoped configuration and a staff call inbox, including transcripts, messages, requests and transfer outcomes.
- One realtime provider: Grok Voice over SIP. Other providers are not selectable yet.
- Server-managed phone bindings, signed provider webhooks, durable call ownership and replay protection.
- Bounded call duration and concurrency, persistent delivery retry, and stale-call recovery after a worker restart.
- Self-hosted provider credentials and a separately gated managed-hosting path.

The feature is disabled by default. Deployment and a successful isolated telephone test are required before forwarding a practice's main number. The software does not purchase numbers or change carrier routing automatically.

## Services and credentials

OpenVPM stores configuration, call records and usage in its existing database. A separate persistent Node.js service at `apps/receptionist` maintains the xAI WebSocket connection. SIP audio is carried by the carrier and xAI; the worker handles instructions, tools and transcript events. Do not deploy the worker as a short-lived serverless function.

The worker calls the web app's `/api/internal/receptionist` endpoint using a dedicated internal bearer token. The token is privileged service authentication: keep it out of browsers, logs and public URLs. Do not reuse `NEXTAUTH_SECRET`, an AI-provider key, or a staff API key. The app stores only hashed per-call lease tokens, not provider credentials.

Web app configuration:

| Variable | Purpose |
| --- | --- |
| `RECEPTIONIST_ENABLED` | Explicitly set `true` after setup; defaults off. |
| `RECEPTIONIST_INTERNAL_TOKEN` | Independent random token of at least 32 characters, shared with the worker. |
| `RECEPTIONIST_PHONE_BINDINGS` | JSON array assigning each E.164 phone number to an existing practice and location. |
| `RECEPTIONIST_HOSTED_INCLUDED_SECONDS` | Hosted only: explicit monthly seconds cap per practice. Missing or invalid means no hosted call admission. |

For example, use your own IDs in a binding shaped like:

```json
[{"phoneNumber":"+12025550123","practiceId":"11111111-1111-4111-8111-111111111111","locationId":"22222222-2222-4222-8222-222222222222"}]
```

Phone assignment is a server operation. Practice settings do not let a user take ownership of another practice's number. Retire active calls and reconcile outstanding delivery before reassigning a number.

Worker configuration:

| Variable | Purpose |
| --- | --- |
| `OPENVPM_URL` | Fixed URL of the web app. Use HTTPS outside a private development/container network. |
| `RECEPTIONIST_INTERNAL_TOKEN` | Same dedicated service token as the web app. |
| `RECEPTIONIST_XAI_API_KEY` | Your xAI API credential. |
| `RECEPTIONIST_XAI_WEBHOOK_SECRETS` | JSON object mapping each E.164 number to its xAI webhook secret; a string array supports rotation. |
| `RECEPTIONIST_XAI_WEBHOOK_SECRET` and `RECEPTIONIST_XAI_PHONE_NUMBER` | Alternative for one number; both required together. |
| `RECEPTIONIST_STATE_DIR` | Private, writable, persistent outbox directory; one worker per directory/volume. Reuse that volume when restarting or replacing the worker. |
| `RECEPTIONIST_ALLOW_HTTP` | Explicit `true` only for a trusted private/dev connection to OpenVPM. |
| `PORT` | Worker HTTP port; default `3011`. |

The webhook secret must match the signed destination number. A signature for one number cannot authorize a different line. Callers cannot provide their own practice identity or transfer destination.

## Self-hosted setup

1. Apply the committed database migrations and RLS configuration through your normal OpenVPM upgrade process. Receptionist data uses the existing database; no separate cloud database or legacy account is required.
2. Configure your carrier/SIP number using the [xAI SIP guide](https://docs.x.ai/developers/model-capabilities/audio/speech-to-speech/sip). Set the incoming webhook to `https://YOUR-VOICE-HOST/webhooks/xai`. Obtain the per-number signing secret from your provider configuration. A model API key alone does not connect a telephone number.
3. Set the web and worker variables above. Bind the number to the intended practice/location. Keep the public webhook behind TLS; restrict access to the internal service endpoint where your network permits.
4. Build and run the worker with Node 24 and the repository's pnpm version:

   ```sh
   pnpm install --frozen-lockfile
   pnpm --filter @openpims/receptionist-runtime build
   pnpm --filter @openpims/receptionist-runtime start
   ```

   Supply production variables through the process environment or your service manager; `start` does not automatically load the repository's `.env` file. For local development, `pnpm --filter @openpims/receptionist-runtime dev` loads the root `.env` when present. `/healthz` is a liveness endpoint, not proof of carrier connectivity or a successful call.

5. In OpenVPM, open **AI Receptionist → Receptionist settings**. Choose a location, review the assigned number and timezone, enter your greeting and approved practice information, and optionally add a staffed transfer number. Use a destination that does not forward back into the receptionist. Save and enable the location.
6. Complete the isolated test below before changing any production number forwarding. Confirm the carrier's own fallback routing for rejected calls, outages and exhausted allowances.

An opt-in Docker Compose overlay is provided:

```sh
docker compose --env-file .env -f docker/docker-compose.yml \
  -f docker/docker-compose.receptionist.yml up -d --build
```

The overlay connects the worker to `http://web:3000` on the private Compose network, binds worker port 3011 to host loopback, and mounts a persistent outbox volume. Configure a TLS reverse proxy to the webhook. This does not run database migrations for you. Mounts and backups of the outbox contain sensitive caller data until delivery; protect them like other practice data. Do not delete the volume while deliveries are pending. Worker identity is persisted in that volume; recovery is restricted to the same worker's calls so another replica cannot settle a call without its pending messages. Restore the original volume before recovering its calls. An unavailable volume leaves reservations held, rather than silently discarding messages.

Give the worker at least 120 seconds of graceful shutdown time, as the Compose overlay does. Shutdown first drains received data to disk independently of network delivery. It waits for an already-started transfer's bounded response before deciding whether to hang up, so a successful staff handoff is not interrupted. A duration limit or shutdown during transfer can therefore finish after that response arrives. Pending deliveries and unresolved admission proof survive restart on the same volume. If every admission response is lost, webhook retries and worker recovery reuse the same authenticated attempt to end the unresolved call; they do not create a second voice session or reservation.

The worker writes a transfer-intent marker before contacting the provider. If it crashes or storage fails before the outcome is saved, recovery reports `transfer_outcome_unconfirmed` and holds the call's reservation instead of hanging up a potentially answered staff leg. This state requires an operator to establish the actual provider outcome and reconcile the call before releasing its reservation. Restoring storage alone does not prove whether that transfer answered.

## Hosted usage

Hosted calls require an eligible practice, the existing hosted AI-access checks, an assigned number, an enabled location, and an explicitly configured voice allowance. Recovery-held practices and ineligible previews cannot start paid calls. The app reserves a call's maximum duration before admission so concurrent calls cannot each spend the same remaining allowance.

This first version enforces a separate voice-seconds cap and records raw usage. It does **not** turn a phone call into one text AI action, change existing subscription rates, or create Stripe overage charges. A shared AI-credit conversion and automatic overages require a separate configured commercial policy, including annual plans. When the cap is exhausted, new calls are declined; use carrier fallback rather than promising uninterrupted answering.

Usage displays distinguish observed duration from estimated/uncertain duration. Observed duration is worker evidence after confirmed termination, not provider-invoice reconciliation. A worker crash conservatively retains the reservation until recovery confirms the provider call ended; uncertain calls do not silently become free usage. Provider audio/text tokens, where available, are stored as evidence. Phone-carrier costs are separate from the app's voice cap.

## Verify before enabling a main line

Use an isolated number and synthetic caller information:

1. Call the number and confirm the correct practice, greeting and hours.
2. Interrupt the assistant and verify it stops speaking; inspect the saved transcript for unheard speech.
3. Leave a message and an appointment request; confirm each appears once in the correct practice inbox, with no appointment automatically booked.
4. Transfer to a staffed test line. Also test no answer/failure and confirm a clear fallback; a timed-out transfer must not be reported as answered.
5. Redeliver a signed webhook and duplicate completion/event requests; verify one call and one saved event/usage settlement.
6. Verify a second practice and viewer account cannot read or change these calls.
7. Test the duration/concurrency limits, exhausted hosted allowance, app outage, and worker restart with pending delivery. Confirm termination and recovery before releasing the reservation.
8. Confirm the carrier fallback when the worker or OpenVPM is unavailable.

Automated tests simulate provider events and exercise database transactions. Passing them does not certify a live telephone connection, recording/consent policy, clinical acceptance, or deployed billing.
