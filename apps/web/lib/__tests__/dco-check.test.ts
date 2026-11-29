import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(
  new URL("../../../../scripts/check-dco.mjs", import.meta.url),
);

type Person = { name: string; email: string };

const ada: Person = { name: "Ada Lovelace", email: "ada@example.org" };
const grace: Person = { name: "Grace Hopper", email: "grace@example.org" };
const dependabot: Person = {
  name: "dependabot[bot]",
  email: "49699333+dependabot[bot]@users.noreply.github.com",
};

const signOff = (person: Person) =>
  `Signed-off-by: ${person.name} <${person.email}>`;

const fixtures: string[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    rmSync(fixture, { recursive: true, force: true });
  }
});

// A throwaway repository isolated from the developer's git configuration.
function repository() {
  const dir = mkdtempSync(join(tmpdir(), "openvpm-dco-"));
  fixtures.push(dir);
  const env = {
    NODE_ENV: "test" as const,
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(dir, "no-global-gitconfig"),
  };
  const git = (args: string[], author: Person = ada) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...env,
        GIT_AUTHOR_NAME: author.name,
        GIT_AUTHOR_EMAIL: author.email,
        GIT_COMMITTER_NAME: author.name,
        GIT_COMMITTER_EMAIL: author.email,
      },
    }).trim();

  git(["init", "--quiet", "--initial-branch=development"]);
  git(["commit", "--quiet", "--allow-empty", "-m", "Base"]);
  git(["switch", "--quiet", "-c", "contribution"]);

  return {
    commit(author: Person, message: string) {
      git(["commit", "--quiet", "--allow-empty", "-m", message], author);
      return git(["rev-parse", "HEAD"]);
    },
    mergeDevelopmentIn() {
      git(["switch", "--quiet", "development"]);
      git(["commit", "--quiet", "--allow-empty", "-m", "Upstream change"], grace);
      git(["switch", "--quiet", "contribution"]);
      git(["merge", "--quiet", "--no-ff", "--no-edit", "development"]);
    },
    check() {
      return spawnSync("node", [script, "development", "HEAD"], {
        cwd: dir,
        encoding: "utf8",
        env,
      });
    },
  };
}

describe("DCO sign-off check", () => {
  it("passes when every commit is signed off by its author", () => {
    const repo = repository();
    repo.commit(ada, `Add a feature\n\nDetails.\n\n${signOff(ada)}`);
    repo.commit(
      grace,
      `Fix a bug\n\n${signOff(grace)}\nCo-authored-by: ${ada.name} <${ada.email}>`,
    );

    const result = repo.check();

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 commit(s) signed off by their authors");
  });

  it("fails and lists a commit without a sign-off", () => {
    const repo = repository();
    repo.commit(ada, `Signed work\n\n${signOff(ada)}`);
    const unsigned = repo.commit(ada, "Forgot to sign off");

    const result = repo.check();

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("1 of 2 commit(s) need a Signed-off-by");
    expect(result.stdout).toContain(`${unsigned.slice(0, 12)} Forgot to sign off`);
    expect(result.stdout).toContain("no sign-off");
    expect(result.stdout).toContain("git rebase --signoff development");
  });

  it("requires the sign-off to match the commit author", () => {
    const repo = repository();
    repo.commit(ada, `Someone else signed\n\n${signOff(grace)}`);

    const result = repo.check();

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      `signed off by ${grace.name} <${grace.email}>`,
    );
  });

  it("ignores a sign-off outside the trailer block", () => {
    const repo = repository();
    repo.commit(ada, `Quoted sign-off\n\n${signOff(ada)}\n\nMore prose after it.`);

    expect(repo.check().status).toBe(1);
  });

  it("matches name and email without regard to case or extra spaces", () => {
    const repo = repository();
    repo.commit(
      ada,
      "Case differences\n\nSigned-off-by: ada  LOVELACE <ADA@Example.org>",
    );

    expect(repo.check().status).toBe(0);
  });

  it("skips GitHub bot commits and merge commits", () => {
    const repo = repository();
    repo.commit(dependabot, "chore(deps): bump a dependency");
    repo.mergeDevelopmentIn();
    repo.commit(ada, `Follow-up\n\n${signOff(ada)}`);

    const result = repo.check();

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("1 commit(s) signed off by their authors");
    expect(result.stdout).toContain("1 bot commit(s) skipped");
  });

  it("does not treat a human with a bot-like name as a bot", () => {
    const repo = repository();
    repo.commit({ name: "helper[bot]", email: "helper@example.org" }, "Unsigned");

    expect(repo.check().status).toBe(1);
  });
});
