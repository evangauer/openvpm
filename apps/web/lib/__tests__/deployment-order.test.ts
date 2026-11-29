import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The production release lock applies unless a deployment opts out.
function buildEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  if (!("OPENVPM_DEPLOYMENT" in overrides)) delete env.OPENVPM_DEPLOYMENT;
  return env;
}

// Runs the build script with stub `pnpm` and `sleep` commands. `pnpm db:drift`
// exits with `driftStatus`; every pnpm call is recorded in order.
function runBuildWithStubs(
  overrides: Record<string, string>,
  driftStatus = 0,
): { status: number | null; stdout: string; calls: string[] } {
  const fixture = mkdtempSync(join(tmpdir(), "openvpm-deploy-order-"));
  const calls = join(fixture, "calls.txt");

  try {
    writeFileSync(
      join(fixture, "pnpm"),
      '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$PNPM_CALLS"\n' +
        `if [ "$1" = "db:drift" ]; then exit ${driftStatus}; fi\n`,
    );
    writeFileSync(join(fixture, "sleep"), "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(join(fixture, "pnpm"), 0o700);
    chmodSync(join(fixture, "sleep"), 0o700);
    writeFileSync(calls, "");

    const result = spawnSync("bash", ["scripts/vercel-build.sh"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: buildEnv({
        PATH: `${fixture}:${process.env.PATH ?? ""}`,
        PNPM_CALLS: calls,
        ...overrides,
      }),
    });

    return {
      status: result.status,
      stdout: result.stdout,
      calls: readFileSync(calls, "utf8").split("\n").filter(Boolean),
    };
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

describe("hosted deployment ordering", () => {
  it("gates production promotion on an exact approved commit and schema readiness", () => {
    const vercel = JSON.parse(readFileSync("vercel.json", "utf8")) as {
      buildCommand?: string;
    };
    const buildScript = readFileSync("scripts/vercel-build.sh", "utf8");

    expect(vercel.buildCommand).toBe("bash scripts/vercel-build.sh");
    expect(buildScript).toContain(
      'if [ "${VERCEL_ENV:-}" = "production" ]',
    );
    expect(buildScript).toContain('release_sha="${PRODUCTION_RELEASE_SHA:-}"');
    expect(buildScript).toContain('commit_sha="${VERCEL_GIT_COMMIT_SHA:-}"');
    expect(buildScript).toContain("^[0-9a-f]{40}$");
    expect(buildScript).toContain('[ "$release_sha" != "$commit_sha" ]');
    expect(buildScript).toContain(
      "Production release approval is absent or does not match this exact commit",
    );
    expect(buildScript).toContain("pnpm db:drift");
    expect(buildScript).toContain("schema_attempt_limit=30");
    expect(buildScript).toContain("refusing production promotion");
    expect(buildScript.trimEnd()).toMatch(/pnpm build$/);
  });

  it("fails before any build when the production approval does not match", () => {
    const result = spawnSync("bash", ["scripts/vercel-build.sh"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: buildEnv({
        VERCEL_ENV: "production",
        PRODUCTION_RELEASE_SHA: "0".repeat(40),
        VERCEL_GIT_COMMIT_SHA: "1".repeat(40),
      }),
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "Production release approval is absent or does not match this exact commit",
    );
    expect(result.stdout).not.toContain("Database migration is still in progress");
  });

  it("checks schema drift before building an exactly approved commit", () => {
    const sha = "a".repeat(40);
    const result = runBuildWithStubs({
      VERCEL_ENV: "production",
      PRODUCTION_RELEASE_SHA: sha,
      VERCEL_GIT_COMMIT_SHA: sha,
    });

    expect(result.status).toBe(0);
    expect(result.calls).toEqual(["db:drift", "build"]);
  });

  it("keeps the release lock when the deployment is explicitly production", () => {
    const result = runBuildWithStubs({
      VERCEL_ENV: "production",
      OPENVPM_DEPLOYMENT: "production",
      PRODUCTION_RELEASE_SHA: "",
      VERCEL_GIT_COMMIT_SHA: "b".repeat(40),
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "Production release approval is absent or does not match this exact commit",
    );
    expect(result.calls).toEqual([]);
  });

  it("deploys staging without a release pin after its schema is ready", () => {
    const result = runBuildWithStubs({
      VERCEL_ENV: "production",
      OPENVPM_DEPLOYMENT: "staging",
      PRODUCTION_RELEASE_SHA: "",
      VERCEL_GIT_COMMIT_SHA: "c".repeat(40),
    });

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("Production release approval");
    expect(result.calls).toEqual(["db:drift", "build"]);
  });

  it("refuses a staging deployment whose schema never becomes ready", () => {
    const result = runBuildWithStubs(
      {
        VERCEL_ENV: "production",
        OPENVPM_DEPLOYMENT: "staging",
        VERCEL_GIT_COMMIT_SHA: "d".repeat(40),
      },
      1,
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "Database schema did not become ready; refusing staging promotion.",
    );
    expect(result.calls).toEqual(Array(30).fill("db:drift"));
  });

  it("refuses an unrecognized deployment name instead of skipping the lock", () => {
    const sha = "e".repeat(40);
    const result = runBuildWithStubs({
      VERCEL_ENV: "production",
      OPENVPM_DEPLOYMENT: "Staging",
      PRODUCTION_RELEASE_SHA: sha,
      VERCEL_GIT_COMMIT_SHA: sha,
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("OPENVPM_DEPLOYMENT must be unset");
    expect(result.calls).toEqual([]);
  });

  it("builds previews without a release pin or schema wait", () => {
    const result = runBuildWithStubs({
      VERCEL_ENV: "preview",
      OPENVPM_DEPLOYMENT: "staging",
    });

    expect(result.status).toBe(0);
    expect(result.calls).toEqual(["build"]);
  });
});
