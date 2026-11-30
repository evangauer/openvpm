# Branches and releases

OpenVPM moves every change through three long-lived branches, always in the
same direction:

```text
feature or fix branch ──► development ──► staging ──► main
                          integration     release      production
                                          candidate    release line
```

| Branch | What it holds | Changes arrive from | Merge method |
| --- | --- | --- | --- |
| `development` | Reviewed work for the next release | Feature, fix, and docs pull requests | Squash |
| `staging` | The release candidate being tested in the staging environment | A release pull request from `development`, or a `hotfix/*` branch | Merge commit |
| `main` | The latest production release | A release pull request from `staging`, or a `hotfix/*` branch | Merge commit |

All three branches are protected: no direct pushes, force pushes, or deletion.
If you self-host OpenVPM, run a commit from `main`. `development` moves faster
and may contain migrations that have not been released yet.

## Contributing a change

1. Branch from current `development`.
2. Open a pull request into `development`. Describe the problem it solves for
   clinics, the risk, and how you tested it.
3. Sign off every commit under the Developer Certificate of Origin
   (`git commit -s`, which adds a `Signed-off-by:` trailer matching the commit
   author). See [CONTRIBUTING.md](../CONTRIBUTING.md#developer-certificate-of-origin).
4. Once review is complete and checks pass, a maintainer squash-merges it.

Merging into `development` does not deploy anything to production. Keep pull
requests small enough to review. Work that has to land before it is ready for
clinics goes behind a flag that is off by default.

## Releasing

Maintainers promote releases with two pull requests:

1. **`development` → `staging`.** The release pull request lists what is
   included, any migrations, configuration changes, and operator steps. It is
   merged with a merge commit, so the staging history keeps each change.
2. **Staging.** Every push to `staging` deploys the staging environment and
   applies migrations to the staging database: schema check, row-level
   security ownership preflight, migrations, row-level security re-apply, and
   a final drift check. The release candidate is accepted in staging before
   it goes further. While it is under test, later work waits in `development`
   for the next release.
3. **`staging` → `main`.** After staging acceptance, a second release pull
   request promotes the same commits to `main`, again with a merge commit.
4. **Production.** A commit on `main` is a release candidate, not an automatic
   deployment. Production migrations are dispatched manually from `main` with
   the exact commit and a typed confirmation. The hosted production build then
   refuses to deploy until a maintainer has approved that exact commit, and
   waits until the production database schema matches the code.

The `Promotion path` check enforces the direction: a pull request into
`staging` must come from `development` or a `hotfix/*` branch, and a pull
request into `main` must come from `staging` or a `hotfix/*` branch. Pull
requests from forks always target `development`.

## Hotfixes

An urgent fix for a problem in production can skip the queue:

1. Branch `hotfix/<short-name>` from `main` and open a pull request into
   `main`. To fix a release candidate that is still in staging, branch from
   `staging` and target `staging` instead.
2. A hotfix gets the same review and checks as any other change, and is
   deployed through the same production approval.
3. After it merges, bring the same fix into `development`, with a pull request
   from the hotfix branch or a cherry-pick of it, so the next release does not
   undo it. If a release candidate is in `staging` at the time, the fix goes
   into `staging` as well.

## Automated checks

| Check | Runs on | What it verifies |
| --- | --- | --- |
| `build` | Pull requests and pushes to all three branches | Public-release scan, dependency audits, type check, unit tests, and production build |
| `Migration history integrity` | Same | Committed migrations are append-only |
| `RLS tenant isolation` | Same | Migrations, row-level security, and tenant isolation against a real PostgreSQL |
| Clinic drills and `Offline browser recovery` | Same | End-to-end clinic workflows, restore, and offline recovery |
| `Promotion path` | Pull requests into `staging` and `main` | The source branch follows the release path |
| `DCO sign-off` | Every pull request | Each commit has a `Signed-off-by:` trailer matching its author |

## Database changes

Migrations are append-only: never edit a migration that may have run in a
shared environment. Schema changes follow expand and contract. Add the new
shape in a backward-compatible way, migrate data in bounded and retry-safe
steps, switch the code over, and remove the old shape in a later release. Do
not combine an incompatible removal with the code that first depends on its
replacement. Hosted environments apply committed migrations and re-apply
row-level security; they never push a schema directly.
