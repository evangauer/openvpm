import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const repoFile = (path: string) =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");

// The text of one top-level job, from its `  <id>:` line to the next job.
function workflowJob(workflow: string, id: string): string {
  const start = workflow.indexOf(`\n  ${id}:\n`);
  expect(start, `job ${id}`).toBeGreaterThanOrEqual(0);
  const job = workflow.slice(start + 1);
  const next = job.search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next === -1 ? job : job.slice(0, next + 1);
}

// The shell script of the `run: |` block that follows a named step.
function stepScript(workflow: string, stepName: string): string {
  const step = workflow.indexOf(`- name: ${stepName}\n`);
  expect(step, `step ${stepName}`).toBeGreaterThanOrEqual(0);
  const run = workflow.indexOf("run: |\n", step);
  const indent = " ".repeat(run - (workflow.lastIndexOf("\n", run) + 1) + 2);
  const lines: string[] = [];
  for (const line of workflow.slice(run + "run: |\n".length).split("\n")) {
    if (line.trim() !== "" && !line.startsWith(indent)) break;
    lines.push(line.slice(indent.length));
  }
  return lines.join("\n");
}

describe("repository promotion controls", () => {
  it("runs CI for each controlled branch", () => {
    const workflow = repoFile(".github/workflows/ci.yml");

    expect(workflow).toContain("branches: [development, staging, main]");
    expect(workflow.match(/branches: \[development, staging, main\]/g)).toHaveLength(
      2,
    );
  });

  it("keeps production migrations manual, main-only, and exact-revision bound", () => {
    const workflow = repoFile(".github/workflows/migrate.yml");
    const [production, demo] = workflow.split("  demo:");

    expect(demo).toBeDefined();
    expect(production).toContain("github.event_name == 'workflow_dispatch'");
    expect(production).toContain("github.ref == 'refs/heads/main'");
    expect(production).toContain("inputs.target == 'production'");
    expect(production).toContain("environment: Production");
    expect(production).toContain("MIGRATE_PRODUCTION");
    expect(production).toContain("^[0-9a-f]{40}$");
    expect(production).toContain('[ "$REQUESTED_RELEASE_SHA" != "$GITHUB_SHA" ]');
    expect(workflow).toContain("reject-non-main-dispatch:");
    expect(workflow).toContain("validate-production-request:");
    expect(workflow).toContain("needs: validate-production-request");
    expect(workflow).toContain(
      "group: apply-migrations-${{ inputs.target || (github.ref == 'refs/heads/staging' && 'staging') || 'demo' }}",
    );
    expect(workflow).toContain("queue: max");
    expect(production).toContain("PRODUCTION_DATABASE_URL is not configured");
    expect(production).toContain("OPENPIMS_APP_DB_PASSWORD is not configured");
    expect(production).toContain("^[[:space:]]*$");
    expect(production).not.toContain("skipping production");
    expect(demo).toContain("github.event_name == 'push'");
  });

  it("refreshes only the demo database, and rehearses when started by hand", () => {
    const workflow = repoFile(".github/workflows/refresh-demo.yml");
    const secrets = [...workflow.matchAll(/secrets\.([A-Z_]+)/g)].map(
      ([, name]) => name,
    );

    expect(new Set(secrets)).toEqual(new Set(["DEMO_DATABASE_URL"]));
    expect(workflow).toContain("if: github.ref == 'refs/heads/main'\n");
    expect(workflow).toContain("group: apply-migrations-demo\n");
    expect(workflow).toMatch(/\n {6}apply:\n(?: {8}.*\n)* {8}default: false\n/);
    expect(workflow).toContain(
      "APPLY: ${{ github.event_name == 'schedule' || inputs.apply }}",
    );
  });

  it("keeps demo on main and migrates staging only from the staging branch", () => {
    const workflow = repoFile(".github/workflows/migrate.yml");
    const production = workflowJob(workflow, "production");
    const demo = workflowJob(workflow, "demo");
    const staging = workflowJob(workflow, "staging");

    expect(workflow).toMatch(/\n {2}push:\n {4}branches: \[main, staging\]\n/);
    expect(production).not.toContain("refs/heads/staging");
    expect(demo).toContain(
      "if: (github.event_name == 'push' && github.ref == 'refs/heads/main') ||",
    );
    expect(demo).not.toContain("STAGING_");

    expect(staging).toContain(
      "if: github.ref == 'refs/heads/staging' && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.target == 'staging'))",
    );
    expect(staging).toContain("environment: Staging");
    expect(workflow).toContain("reject-non-staging-dispatch:");
    expect(workflow).toContain(
      "inputs.target == 'staging' && github.ref != 'refs/heads/staging'",
    );

    // Staging reads only its own secrets.
    const secrets = [...staging.matchAll(/secrets\.([A-Z_]+)/g)].map(
      ([, name]) => name,
    );
    expect(new Set(secrets)).toEqual(
      new Set(["STAGING_DATABASE_URL", "STAGING_OPENPIMS_APP_DB_PASSWORD"]),
    );
    expect(staging).toContain("skipping staging");
    expect(staging).toContain("STAGING_DATABASE_URL is not configured");
    expect(staging).toContain("STAGING_OPENPIMS_APP_DB_PASSWORD is not configured");

    // Same sequence as production: state, ownership preflight, migrate, RLS, drift.
    let position = 0;
    for (const command of [
      "run: pnpm db:drift\n",
      "run: pnpm db:rls:preflight\n",
      "run: pnpm db:migrate\n",
      "run: pnpm db:rls\n",
      "run: pnpm db:drift\n",
    ]) {
      const next = staging.indexOf(command, position);
      expect(next, command).toBeGreaterThan(position);
      position = next + command.length;
    }
  });

  it("only promotes development to staging and staging to main, or hotfixes", () => {
    const workflow = repoFile(".github/workflows/promotion-path.yml");
    const script = stepScript(workflow, "Check the source branch for this target");

    expect(workflow).toContain("branches: [staging, main]");
    expect(workflow).toMatch(/\n {4}name: Promotion path\n/);

    const check = (base: string, head: string, headRepository = "org/openvpm") =>
      spawnSync("bash", ["-eo", "pipefail", "-c", script], {
        encoding: "utf8",
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          BASE_REF: base,
          HEAD_REF: head,
          HEAD_REPOSITORY: headRepository,
          REPOSITORY: "org/openvpm",
        },
      });

    for (const [base, head] of [
      ["staging", "development"],
      ["staging", "hotfix/portal-login"],
      ["main", "staging"],
      ["main", "hotfix/portal-login"],
    ]) {
      expect(check(base, head).status, `${head} -> ${base}`).toBe(0);
    }

    for (const [base, head] of [
      ["staging", "feature/scribe"],
      ["staging", "main"],
      ["staging", "hotfix/"],
      ["main", "development"],
      ["main", "fix/hotfix/portal"],
    ]) {
      const result = check(base, head);
      expect(result.status, `${head} -> ${base}`).toBe(1);
      expect(result.stdout).toContain(`Pull requests into '${base}' must come from`);
    }

    const fork = check("main", "staging", "someone/openvpm");
    expect(fork.status).toBe(1);
    expect(fork.stdout).toContain("not from a fork");
  });

  it("checks DCO sign-off with the repository script and no third-party actions", () => {
    const workflow = repoFile(".github/workflows/dco.yml");
    const actions = [...workflow.matchAll(/uses: ([^@\s]+)@([0-9a-f]+)/g)];

    expect(workflow).toMatch(/\n {4}name: DCO sign-off\n/);
    expect(workflow).toContain(
      'run: node scripts/check-dco.mjs "origin/$BASE_REF" "$HEAD_SHA"',
    );
    expect(workflow).not.toContain("secrets.");
    expect(actions.map(([, name]) => name)).toEqual(["actions/checkout"]);
    for (const [, , sha] of actions) expect(sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("documents the public branch and release model", () => {
    const policy = repoFile("docs/repository-governance.md");
    const contributing = repoFile("CONTRIBUTING.md");
    const template = repoFile(".github/PULL_REQUEST_TEMPLATE.md");

    for (const text of [policy, contributing]) {
      expect(text).toContain("`development`");
      expect(text).toContain("`staging`");
      expect(text).toContain("`main`");
      expect(text).toContain("`hotfix/");
      expect(text).toContain("Signed-off-by");
    }
    expect(contributing).toContain("git commit -s");
    expect(template).toContain("`development`");
    expect(template).toContain("Signed-off-by");
  });
});
