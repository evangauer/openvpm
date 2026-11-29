import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = resolve(__dirname, "../../../../scripts/verify-oss-release.mjs");
const requiredPublicFiles = [
  ".env.example",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "LICENSE",
  "README.md",
  "SECURITY.md",
  "docker/docker-compose.yml",
  "docs/clinic-pilot-readiness.md",
  "docs/production-deployment.md",
  "docs/security.md",
];

// Fixtures are assembled at runtime so this tracked file never trips the
// rules it tests.
const teamPreviewUrl = `https://${["openvpm", "a1b2c3d4e", "example-team"].join("-")}.vercel.app`;
const trackerLink = `https://example${".atlassian"}.net/browse/ABC-1`;
const privateMarker = ["INTERNAL", "ONLY"].join(" ");

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function verify(
  files: Record<string, string>,
  env: Record<string, string> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "openvpm-oss-release-"));
  directories.push(directory);
  for (const [file, content] of Object.entries({
    ...Object.fromEntries(requiredPublicFiles.map((file) => [file, ""])),
    ...files,
  })) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), content);
  }
  spawnSync("git", ["init", "-q"], { cwd: directory });
  // -f: a developer's global ignore rules must not hide fixture files.
  spawnSync("git", ["add", "-f", "--", "."], { cwd: directory });

  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  if (!("OSS_PRIVATE_DENYLIST" in env)) delete childEnv.OSS_PRIVATE_DENYLIST;
  if (!("OSS_PRIVATE_DENYLIST_FILE" in env)) {
    delete childEnv.OSS_PRIVATE_DENYLIST_FILE;
  }
  const result = spawnSync(process.execPath, [script], {
    cwd: directory,
    env: childEnv,
    encoding: "utf8",
  });
  return { ...result, directory };
}

describe("open-source release verification", () => {
  it("passes a clean tree, including documented placeholders", () => {
    const result = verify({
      "docs/production-deployment.md": [
        "Bind `owner:<team>:project:<project>:environment:production`.",
        "Webhook: https://app.example.com/api/webhooks/stripe",
      ].join("\n"),
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("no private denylist configured");
  });

  it("rejects internal identifiers without printing them", () => {
    const result = verify({
      "docs/notes.md": `intro\nPreview: ${teamPreviewUrl}\n`,
      "docs/tracker.md": `See ${trackerLink}\n`,
      "docs/launch.md": `# ${privateMarker}\n`,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "docs/notes.md: team-scoped Vercel deployment URL (line 2)",
    );
    expect(result.stderr).toContain(
      "docs/tracker.md: private tracker or workspace link (line 1)",
    );
    expect(result.stderr).toContain("docs/launch.md: private-file marker (line 1)");
    expect(result.stderr).not.toContain(teamPreviewUrl);
    expect(result.stderr).not.toContain(trackerLink);
  });

  it("rejects tracked private and output directories", () => {
    const result = verify({
      "private/notes.md": "draft",
      "outputs/report/index.html": "<html></html>",
      "docs/plan.private.md": "draft",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "private/notes.md: private or output directory (file path)",
    );
    expect(result.stderr).toContain(
      "outputs/report/index.html: private or output directory (file path)",
    );
    expect(result.stderr).toContain(
      "docs/plan.private.md: private-file marker in file name (file path)",
    );
  });

  it("applies a private denylist to paths and contents without revealing it", () => {
    const result = verify(
      {
        "e2e/example-person.spec.ts": "test('flow', () => {});",
        "docs/history.md": "line one\nThanks to example PERSON for the report.\n",
      },
      {
        OSS_PRIVATE_DENYLIST: "# people\n\nsomeone else\nexample[- ]person\n",
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "e2e/example-person.spec.ts: private denylist entry 2 (file path)",
    );
    expect(result.stderr).toContain(
      "docs/history.md: private denylist entry 2 (line 2)",
    );
    // The offending path is reported; the entries and matched text are not.
    expect(result.stderr).not.toContain("example[- ]person");
    expect(result.stderr).not.toContain("someone else");
    expect(result.stderr).not.toMatch(/example PERSON|Thanks to/);
  });

  it("reads the private denylist from a file", () => {
    const listDirectory = mkdtempSync(join(tmpdir(), "openvpm-denylist-"));
    directories.push(listDirectory);
    const listFile = join(listDirectory, "denylist.txt");
    writeFileSync(listFile, "acme veterinary\n");

    const clean = verify({}, { OSS_PRIVATE_DENYLIST_FILE: listFile });
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toContain("1 private denylist entries");

    const leaked = verify(
      { "README.md": "Built with Acme Veterinary." },
      { OSS_PRIVATE_DENYLIST_FILE: listFile },
    );
    expect(leaked.status).toBe(1);
    expect(leaked.stderr).toContain("README.md: private denylist entry 1 (line 1)");
  });

  it("fails closed on an unusable denylist without echoing it", () => {
    const invalid = verify({}, { OSS_PRIVATE_DENYLIST: "secret-name(" });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain(
      "private denylist entry 1 is not a valid regular expression",
    );
    expect(invalid.stderr).not.toContain("secret-name");

    const empty = verify({}, { OSS_PRIVATE_DENYLIST: "real-name\nx*" });
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain("private denylist entry 2 matches empty text");

    const missing = verify(
      {},
      { OSS_PRIVATE_DENYLIST_FILE: join(tmpdir(), "openvpm-missing-denylist") },
    );
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("OSS_PRIVATE_DENYLIST_FILE is set but could not be read");
  });
});
