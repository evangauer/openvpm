#!/usr/bin/env node
// Developer Certificate of Origin check (https://developercertificate.org/).
//
//   node scripts/check-dco.mjs <base> <head>
//
// Every non-merge commit reachable from <head> but not from <base> must carry a
// `Signed-off-by: Name <email>` trailer that names the commit's author, which
// is what `git commit -s` adds. Commits authored by GitHub bot accounts, such
// as dependabot[bot], are skipped. Exits 1 and lists each commit that needs a
// sign-off.

import { execFileSync } from "node:child_process";

const FIELD = "\x1f";
const RECORD = "\x1e";

const [base, head] = process.argv.slice(2);
if (!base || !head) {
  console.error("Usage: node scripts/check-dco.mjs <base> <head>");
  process.exit(2);
}

const format = [
  "%H",
  "%an",
  "%ae",
  "%s",
  "%(trailers:key=Signed-off-by,valueonly,unfold)",
].join("%x1f");

const log = execFileSync(
  "git",
  ["log", "--no-merges", `--format=${format}%x1e`, `${base}..${head}`],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);

const normalize = (value) => value.trim().replace(/\s+/g, " ").toLowerCase();
const isGitHubBot = (name, email) =>
  name.trim().endsWith("[bot]") &&
  /\[bot\]@users\.noreply\.github\.com$/i.test(email.trim());

function signOffs(trailers) {
  return trailers
    .split("\n")
    .map((line) => line.trim().match(/^(.*?)\s*<([^<>]+)>$/))
    .filter(Boolean)
    .map(([, name, email]) => ({ name, email }));
}

const commits = log
  .split(RECORD)
  .map((record) => record.replace(/^\n/, ""))
  .filter((record) => record.length > 0)
  .map((record) => {
    const [sha, authorName, authorEmail, subject, trailers = ""] =
      record.split(FIELD);
    return { sha, authorName, authorEmail, subject, trailers };
  });

let skipped = 0;
const unsigned = [];
for (const commit of commits) {
  if (isGitHubBot(commit.authorName, commit.authorEmail)) {
    skipped += 1;
    continue;
  }
  const signedByAuthor = signOffs(commit.trailers).some(
    (signOff) =>
      normalize(signOff.email) === normalize(commit.authorEmail) &&
      normalize(signOff.name) === normalize(commit.authorName),
  );
  if (!signedByAuthor) unsigned.push(commit);
}

const checked = commits.length - skipped;
if (unsigned.length === 0) {
  console.log(
    `DCO: ${checked} commit(s) signed off by their authors` +
      (skipped > 0 ? `; ${skipped} bot commit(s) skipped.` : "."),
  );
  process.exit(0);
}

// GitHub workflow commands treat %, CR, and LF in messages specially.
const annotation = (value) =>
  value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

console.log(
  `DCO: ${unsigned.length} of ${checked} commit(s) need a Signed-off-by trailer matching the commit author:\n`,
);
for (const commit of unsigned) {
  const author = `${commit.authorName} <${commit.authorEmail}>`;
  const found = signOffs(commit.trailers)
    .map((signOff) => `${signOff.name} <${signOff.email}>`)
    .join(", ");
  const detail = found ? `signed off by ${found}` : "no sign-off";
  console.log(`  ${commit.sha.slice(0, 12)} ${commit.subject}`);
  console.log(`    author ${author}; ${detail}`);
  if (process.env.GITHUB_ACTIONS === "true") {
    console.log(
      `::error title=DCO sign-off missing::${annotation(
        `${commit.sha.slice(0, 12)} "${commit.subject}" by ${author} has ${detail}.`,
      )}`,
    );
  }
}
console.log(`
Sign off each commit with \`git commit -s\`, using the same name and email as
the commit author. To add sign-offs to commits already on your branch:

  git rebase --signoff ${base}
  git push --force-with-lease

See CONTRIBUTING.md#developer-certificate-of-origin for details.`);
process.exit(1);
