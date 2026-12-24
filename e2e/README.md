# Browser tests

`pnpm test:e2e` runs the default Playwright suite from the root
`playwright.config.ts`. The suites below have their own configs in this
directory because each one needs a disposable database, its own server, or an
explicitly provisioned deployment. Each skips itself unless its opt-in variable
is set, and none may point at a real clinic's data.

Reports and traces go to the repository's git-ignored `outputs/` directory.

## First clinic appointment

Use a new loopback database with migrations and RLS applied whose name starts
with `openvpm_workflow_e2e_`. Set `DATABASE_URL` for the restricted app role, a local `NEXTAUTH_SECRET`,
`NEXTAUTH_URL` and `NEXT_PUBLIC_APP_URL` for this test instance. Leave mail and
payment credentials unset. The test registers a synthetic preview clinic, books
a patient named like a sample pet, and checks selection and clearing behavior.

```sh
HOSTED_BILLING_ENABLED=true HOSTED_PREVIEW_PERCENT=100 FIRST_VISIT_E2E=1 \
  PLAYWRIGHT_BASE_URL=http://localhost:3000 \
  PLAYWRIGHT_WEB_SERVER_COMMAND="pnpm --filter @openpims/web exec next dev -H 127.0.0.1 -p 3000" \
  pnpm exec playwright test e2e/first-visit.spec.ts
```

## Community check-in

Use a new local database with migrations and RLS applied. Set `DATABASE_URL` to that disposable app database, set a local `NEXTAUTH_SECRET`, and leave demo mode off. Use a free loopback port for the example below. The test submits and withdraws two synthetic answers.

```sh
HOSTED_BILLING_ENABLED=true COMMUNITY_CHECKIN_E2E=1 \
  PLAYWRIGHT_BASE_URL=http://127.0.0.1:3139 \
  PLAYWRIGHT_WEB_SERVER_COMMAND="pnpm --filter @openpims/web exec next dev -H 127.0.0.1 -p 3139" \
  pnpm exec playwright test e2e/community-check-in.spec.ts
```

## Offline workspace

```sh
pnpm test:e2e:offline
```

The config creates its own randomly named local database and server. See
[docs/testing/offline-workspace-acceptance.md](../docs/testing/offline-workspace-acceptance.md)
for the required variables and the production-server mode.

## Clinic workflow regressions

`clinic-workflow-gaps.spec.ts` covers fractional prescription quantities,
medication markup, deleting a mistaken booking, void and no-charge reasons, and
fractional invoice line edits. `clinic-followup.spec.ts` covers large charge
catalogs, inventory-linked prescriptions at low stock, fractional stock
adjustments, and search failure and retry.

Both create uniquely named synthetic records with SQL, so they require a
seeded (`pnpm db:seed`) localhost database whose name starts with
`openvpm_workflow_e2e_`. They refuse remote hosts and any other database name.
Start the app against that database with `AMBULATORY_WORKSPACE_ENABLED=true`,
`HOSTED_BILLING_ENABLED` unset, and `NEXTAUTH_URL`/`NEXT_PUBLIC_APP_URL`
matching the local server, then run:

```sh
export CLINIC_WORKFLOW_E2E=1
export CLINIC_WORKFLOW_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/openvpm_workflow_e2e_local
export DATABASE_URL="$CLINIC_WORKFLOW_E2E_DATABASE_URL"
export PLAYWRIGHT_BASE_URL=http://localhost:3000
pnpm test:e2e:clinic-workflow-gaps
pnpm test:e2e:clinic-followup
```

## Deployed follow-up check

`hosted-followup.spec.ts` repeats the follow-up workflows against a deployed
instance, using a synthetic practice that you provision beforehand: at least
826 catalog entries named `AAA catalog 0001` onward, and for each browser
project a synthetic patient whose name contains `Synthetic followup`, an
in-progress visit, an inventory-tracked product with 1 unit on hand, and an
untracked product with none.

Describe it in a JSON fixture kept outside the repository:

```json
{
  "practice": "<practice id>",
  "email": "staff@example.invalid",
  "password": "<test password>",
  "cases": {
    "desktop": {
      "patient": "<patient id>",
      "visit": "<appointment id>",
      "product": "<tracked product id>",
      "productName": "<tracked product name>",
      "untracked": "<untracked product id>",
      "untrackedName": "<untracked product name>"
    },
    "iphone-webkit": { "...": "same shape, separate records" }
  }
}
```

The login email must end in `@example.invalid`, and the test checks the
synthetic patient before it writes anything.

```sh
HOSTED_FOLLOWUP_E2E=1 \
HOSTED_FOLLOWUP_FIXTURE=/path/outside/the/repo/fixture.json \
PLAYWRIGHT_BASE_URL=https://staging.example.com \
pnpm test:e2e:hosted-followup
```

If the deployment sits behind access protection, set
`HOSTED_FOLLOWUP_PREVIEW_ACCESS_URL` to a temporary access link. Never commit
fixture credentials.
