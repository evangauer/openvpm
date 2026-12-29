# Contributing to OpenVPM

OpenVPM welcomes code, documentation, translations, clinical terminology review,
and bug reports. Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).
Report security issues privately through [SECURITY.md](SECURITY.md), not in a
public issue.

## Development setup

Use Node.js 24.22.1 from `.nvmrc` (or a newer Node.js 24 patch), pnpm 9.15.0
from `package.json`, and Docker. This setup is for a **new, empty local
development database**:

```bash
git clone https://github.com/evangauer/openvpm.git
cd openvpm
git switch development
nvm use # if you use nvm
cp .env.example .env
# Set NEXTAUTH_SECRET in .env using: openssl rand -base64 32
pnpm install --frozen-lockfile
docker compose --env-file .env -f docker/docker-compose.yml up -d postgres minio minio-bootstrap
pnpm db:migrate
OPENPIMS_APP_DB_PASSWORD='local-openpims-app' pnpm db:rls
OPENPIMS_APP_DB_PASSWORD='local-openpims-app' pnpm db:rls:test
pnpm db:seed # once, on the new local database only
pnpm dev
```

Open http://localhost:3000. The [README Quick Start](README.md#quick-start)
lists the synthetic sign-in accounts. For an existing checkout, apply pending
migrations with `pnpm db:migrate`; do not reset the database or repeat the seed
as part of ordinary startup.

Keep `.env` at the repository root beside `.env.example`. `pnpm dev` loads it
for the web server in `apps/web`; you do not need a second env file there.
Existing shell exports and app env values take precedence. If `DATABASE_URL`
is missing, the dev server stops with setup instructions. Restart `pnpm dev`
after changing the root env file, and never commit secrets.

## Find and claim work

Browse the [good first issue label](https://github.com/evangauer/openvpm/labels/good%20first%20issue)
and comment on an issue before starting so a maintainer can confirm its scope.
For a new idea, open a [Discussion](https://github.com/evangauer/openvpm/discussions).
Docs, terminology glossaries, and focused bug fixes are useful first
contributions. Some scoped, well-tested starting points:

- **Expand the drug dosing formulary**: add drugs with species-specific
  reference ranges to `apps/web/lib/dosing/formulary.ts`. Data-only and fully
  unit-tested (`apps/web/lib/dosing/__tests__/`). Keep ranges conservative and
  cite a source.
- **Drag-to-reschedule on the calendar**: the `appointments.reschedule` API
  already exists with conflict checking; wire it into the schedule UI.
- **Appointment waitlist UI**: build a staff-facing list on the existing
  tenant-scoped schema and tRPC router.
- **CSV import review UX**: deepen the existing Settings → Data flow with
  clearer row-level validation and issue resolution for supported import types.
- **Embeddable booking widget**: an iframe/script version of the client-portal
  booking flow (`apps/web/app/portal/[token]/book`).

## Branches and pull requests

OpenVPM uses three long-lived branches. Changes move in one direction:
`development` → `staging` → `main`.

- **`development`** is where contributions land. Fork the repository (or, with
  write access, push a branch), branch from current `development`, and open
  your pull request into `development`. Pull requests are squash-merged.
- **`staging`** holds the next release while it is tested in the staging
  environment. Maintainers promote `development` into it with a release pull
  request.
- **`main`** is the production release line. Maintainers promote `staging`
  into it after staging acceptance. Self-hosted clinics should run `main`.

Pull requests into `staging` or `main` from any other branch fail the
`Promotion path` check, so please don't target them directly. Merging a pull
request into `development` does not deploy it to production. See
[Branches and releases](docs/repository-governance.md) for the full release
process.

**Hotfixes** are the one exception, for urgent production problems. A
maintainer branches `hotfix/<short-name>` from `main`, or from `staging` to fix
a release candidate under test, and opens the pull request into that branch.
After it merges, the same fix goes into `development` (and into `staging` if a
release is in flight) so the next release does not undo it.

### Before you open a pull request

1. Keep the change focused and link the issue it addresses.
2. Run the relevant checks:

   ```bash
   pnpm type-check
   pnpm test
   pnpm build
   pnpm verify:oss-release
   ```

   Stop the dev server before building; both use `apps/web/.next`. For a
   focused test, use for example
   `pnpm --filter @openpims/web exec vitest run lib/locale`.
3. Sign off every commit (see below).
4. Open the pull request into `development` using the template. Resolve review
   conversations and keep the branch current with `development`.

There is no ESLint configuration yet, so `pnpm lint` starts Next.js's
interactive setup rather than running a check.

Workflow runs for a first-time contributor may need a maintainer's approval
before they start. Required checks must pass before merging.

## Developer Certificate of Origin

OpenVPM is licensed only under the [GNU AGPLv3](LICENSE), and contributions are
accepted under that same license. There is no contributor license agreement.
Instead, every commit must be signed off under the
[Developer Certificate of Origin 1.1](https://developercertificate.org/) (DCO).
By signing off, you certify that you wrote the change or otherwise have the
right to submit it under the project's open-source license, and that you
understand the contribution, including your sign-off, is public and kept
permanently.

Sign off by committing with `-s`:

```bash
git commit -s -m "Explain what the change does for clinics"
```

Git appends a trailer with your configured name and email:

```text
Signed-off-by: Your Name <you@example.com>
```

The sign-off must match the commit's author name and email, which come from
`git config user.name` and `git config user.email`. Use a name that identifies
you. Commits made in GitHub's web editor need the same trailer in their
message.

To add a missing sign-off:

```bash
# The most recent commit
git commit --amend -s --no-edit

# Every commit on your branch (use the remote that points at evangauer/openvpm)
git rebase --signoff origin/development
git push --force-with-lease
```

The `DCO sign-off` check verifies this on every pull request. Merge commits and
commits from GitHub bot accounts such as Dependabot are not checked. Neither
are release pull requests from `development` or `staging`, because their commits
were checked on the way into `development`.

## Project structure and testing

- `apps/web/`: Next.js product, dashboard, and REST/tRPC APIs.
- `apps/docs/`: searchable Next.js staff-guide site.
- `packages/db/`: Drizzle schema, committed append-only migrations, row-level
  security, and the synthetic seed.
- `packages/api/`: shared Zod validators and API types.
- `packages/config/`: shared TypeScript and Tailwind configuration.
- `packages/email/`: email templates.
- `docs/help/`: staff guides.
- `e2e/`: Playwright tests, run with `pnpm test:e2e` and the appropriate local
  fixture.

Co-locate Vitest tests as `*.test.ts` next to the code or in `__tests__/`
(e.g. `lib/compat/openvpm/__tests__/`). Pure logic such as mappers and helpers
should be unit-tested without a database. Opt-in database and browser tests
need their documented disposable fixtures; the default unit tests do not prove
those integrations.

Use TypeScript strict mode, existing Tailwind design tokens, tRPC for internal
API endpoints, and Drizzle for database access.

## Adding a compatibility endpoint or target

The public REST API ([docs/api](docs/api/README.md)) is OpenVPM's integration
moat: integrators (and AI agents) plug into a frozen, vendor-shaped contract.
The layout makes adding endpoints — and entire vendor-compatible "targets" —
repeatable:

- **Route handlers**: `apps/web/app/api/v1/<resource>/route.ts`. Keep them
  **thin** — authenticate → validate → tenant-scoped Drizzle query → map →
  respond. No business logic or shape knowledge in the handler.
- **Auth**: call `authenticateApiKey(req, "<scope>")` from `lib/api-auth.ts`.
  **Every** query MUST be scoped by `ctx.practiceId` and filter
  `isNull(table.deletedAt)` — a cross-tenant read is a security bug.
- **Mappers**: `lib/compat/<target>/mappers.ts` holds **pure** functions that
  translate internal rows ↔ the target's shapes (enum crosswalks, date formats).
  The target's request/response shapes live in `lib/compat/<target>/schema.ts`.
- **A new target** (e.g. an existing PIMS's public API) is a new
  `lib/compat/<vendor>/` module plus an `app/api/compat/<vendor>/v1/` namespace —
  the auth, pagination, and error helpers are shared.

Every endpoint ships with mapper unit tests **and** a contract test
(`schema.parse(toApiX(row))`) so internal changes can't silently break the
public contract.

## Translations

The interface is in English, and its first screens can be translated. See
[the translation guide](docs/TRANSLATING.md) to translate text, add a language,
make another screen translatable, or work on a glossary. Locale formatting and
selectable clinic regions are separate from UI translation, and a new region
needs maintainer approval.

On a screen that already uses `useTranslations`, add new text to
`apps/web/messages/en` instead of the component.

## Questions and license

Use [Discussions](https://github.com/evangauer/openvpm/discussions) for
questions and [issue templates](https://github.com/evangauer/openvpm/issues/new/choose)
for bugs. OpenVPM is licensed only under the [GNU AGPLv3](LICENSE).
Contributions are accepted under the same license with a DCO sign-off.
