# CLAUDE.md

Instructions for AI coding agents working in this repo. Human and agent
contributors follow the same process: read [CONTRIBUTING.md](CONTRIBUTING.md)
for setup, branches, pull requests, and sign-off before you start.

## Engineering guidance

- Before opening a pull request, run `pnpm type-check`, `pnpm test`, and
  `pnpm verify:oss-release`. Run the database integration or browser suite
  for the area you touched when one exists (see `.github/workflows/ci.yml` and
  [e2e/README.md](e2e/README.md)).
- Every tenant-scoped query filters by `practiceId`, and row-level security
  backs that up. A cross-tenant read or write is a security bug.
- Schema changes ship as new migrations generated with `pnpm db:generate`.
  Never edit or renumber a committed migration.
- Self-hosting must keep working without any hosted service. Hosted-only
  behavior stays behind `HOSTED_BILLING_ENABLED` and its own default-off flags.
- Use synthetic data in tests, fixtures, screenshots, and examples. Never
  commit secrets, real environment files, exports, or clinic records.
- New environment variables go in `.env.example` with a short comment; put
  hosted-only ones in its hosted section.

## Public voice: PRs, commits, issues, and tracked files

This is a public open-source repo. Pull request descriptions, commit messages,
GitHub issues, and every tracked file are community-facing. Write them for the
project and the clinics it serves, not as an internal changelog:

- Frame every change by the problem it solves for people using OpenVPM.
- No customer, prospect, or partner names. No team-member names or first-person
  founder references ("X promised", "X asked for").
- No internal specifics: deals, conversations and their dates, production log
  or request ids, dashboard links, deployment or account identifiers.
- Who asked, why now, and other context with names belongs in the maintainers'
  private tracker. Link its ticket key instead.
- Product roadmap and decision records stay out of the repo. Internal
  journals, launch checklists, call notes, and strategy write-ups live in the
  private tracker. The exception is community-facing material that materially
  betters the open-source project (ROADMAP.md, user docs, runbooks).

`pnpm verify:oss-release` enforces part of this in CI. It does not replace
reading your own diff before you push.
