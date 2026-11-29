#!/usr/bin/env bash
# Production Git deployments are candidates, not approvals. Fail closed unless
# an operator has pinned this exact commit, then wait for its target database to
# contain every table and column declared by the same revision.
#
# The staging project deploys the `staging` branch as its own Vercel production
# environment. It sets OPENVPM_DEPLOYMENT=staging so every push to `staging`
# deploys without a release pin, but it still waits for its own database schema.
# When OPENVPM_DEPLOYMENT is unset, the production release lock applies.

set -euo pipefail

if [ "${VERCEL_ENV:-}" = "production" ]; then
  deployment="${OPENVPM_DEPLOYMENT:-production}"

  case "$deployment" in
    production)
      release_sha="${PRODUCTION_RELEASE_SHA:-}"
      commit_sha="${VERCEL_GIT_COMMIT_SHA:-}"

      if [[ ! "$release_sha" =~ ^[0-9a-f]{40}$ ]] || [ "$release_sha" != "$commit_sha" ]; then
        echo "::error::Production release approval is absent or does not match this exact commit; refusing production promotion."
        exit 1
      fi
      ;;
    staging)
      echo "Staging deployment: the production release lock does not apply."
      ;;
    *)
      echo "::error::OPENVPM_DEPLOYMENT must be unset, \"production\", or \"staging\"; refusing to build."
      exit 1
      ;;
  esac

  schema_attempt=1
  schema_attempt_limit=30

  until (cd ../.. && pnpm db:drift); do
    if [ "$schema_attempt" -ge "$schema_attempt_limit" ]; then
      echo "::error::Database schema did not become ready; refusing $deployment promotion."
      exit 1
    fi

    echo "Database migration is still in progress; retrying schema readiness in 10 seconds."
    sleep 10
    schema_attempt=$((schema_attempt + 1))
  done
fi

pnpm build
