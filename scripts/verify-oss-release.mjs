import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";

// Checks every Git-tracked file before it can be published. The rules in this
// file are public, so they describe the shape of internal material (deployment
// URLs, tracker links, private-file markers) and never name a real person,
// clinic, or account. Maintainers supply those through a private denylist:
//
//   OSS_PRIVATE_DENYLIST       newline-separated regular expressions
//   OSS_PRIVATE_DENYLIST_FILE  path to a file in the same format
//
// Blank lines and lines starting with "#" are ignored, and entries match
// case-insensitively against file paths and contents. Findings name the file,
// line, and rule; they never print the matching text or a denylist entry.

const MAX_LINES_PER_FINDING = 5;

const forbiddenNames = new Set([
  "production-target.json",
  "production.env",
  "portable-start-local-review.ts",
  "portable-verify-migration.ts",
]);
const forbiddenArchiveExtensions = new Set([
  ".7z",
  ".backup",
  ".dump",
  ".gz",
  ".tgz",
  ".zip",
]);
const privatePathRules = [
  {
    name: "private or output directory",
    pattern: /(?:^|\/)(?:private|outputs)\//,
  },
  {
    name: "private-file marker in file name",
    pattern: /\.(?:private|internal)\.[^/]+$/i,
  },
];
// Each pattern is written so that its own source text cannot match it.
const sensitiveContentRules = [
  {
    name: "private key material",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  },
  {
    name: "Vercel access token",
    pattern: /\bvercel_[A-Za-z0-9_-]{20,}\b/,
  },
  {
    // <project>-<hash>-<scope>.vercel.app, <project>-git-<branch>-<scope>.vercel.app,
    // and personal-account scopes all identify a team and its deployments.
    name: "team-scoped Vercel deployment URL",
    pattern:
      /\b[a-z0-9-]+-(?:projects|[a-z0-9]{9}-[a-z0-9-]+|git-[a-z0-9-]+)\.vercel\.app\b/i,
  },
  {
    name: "Vercel OIDC subject",
    pattern: /\bowner:[a-z0-9-]+:project:[a-z0-9-]+:environment:/i,
  },
  {
    name: "Vercel team or project ID",
    pattern: /\b(?:team|prj)_(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Z])[A-Za-z0-9]{20,}\b/,
  },
  {
    name: "private tracker or workspace link",
    pattern:
      /\b[a-z0-9-]+\.atlassian\.net\b|\blinear\.app\/[a-z0-9-]+\/(?:issue|project|team)\/|\bapp\.asana\.com\/0\/|\b[a-z0-9-]+\.slack\.com\/archives\/|\bnotion\.so\/[A-Za-z0-9-]|\bdocs\.google\.com\/(?:document|spreadsheets|presentation)\/d\/|\bdrive\.google\.com\/(?:file|drive)\//i,
  },
  {
    name: "private-file marker",
    pattern:
      /\b(?:INTERNAL|COMPANY)[ _-]ONLY\b|\bCONFIDENTIA[L]\b|\bDO NOT (?:PUBLISH|DISTRIBUTE)\b|\bNOT FOR PUBLIC RELEAS[E]\b|\bopenvpm:privat[e]\b/,
  },
];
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

function fail(message) {
  console.error(`Open-source release verification failed: ${message}`);
  process.exit(1);
}

function loadPrivateDenylist(env) {
  const sources = [];
  if (env.OSS_PRIVATE_DENYLIST?.trim()) sources.push(env.OSS_PRIVATE_DENYLIST);
  const denylistFile = env.OSS_PRIVATE_DENYLIST_FILE?.trim();
  if (denylistFile) {
    try {
      sources.push(readFileSync(denylistFile, "utf8"));
    } catch {
      fail("OSS_PRIVATE_DENYLIST_FILE is set but could not be read.");
    }
  }

  const rules = [];
  for (const line of sources.join("\n").split(/\r?\n/)) {
    const source = line.trim();
    if (!source || source.startsWith("#")) continue;
    const name = `private denylist entry ${rules.length + 1}`;
    let pattern;
    try {
      pattern = new RegExp(source, "i");
    } catch {
      fail(`${name} is not a valid regular expression.`);
    }
    if (pattern.test("")) fail(`${name} matches empty text.`);
    rules.push({ name, pattern });
  }
  return rules;
}

function matchingLines(content, pattern) {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const global = new RegExp(pattern.source, flags);
  const lines = new Set();
  for (const match of content.matchAll(global)) {
    lines.add(content.slice(0, match.index).split("\n").length);
    if (match[0].length === 0) break;
  }
  return [...lines];
}

function describeLines(lines) {
  const shown = lines.slice(0, MAX_LINES_PER_FINDING).join(", ");
  const hidden = lines.length - MAX_LINES_PER_FINDING;
  return hidden > 0 ? `${shown} and ${hidden} more` : shown;
}

const tracked = execFileSync("git", ["ls-files", "-z"], {
  encoding: "utf8",
})
  .split("\0")
  .filter(Boolean);
const privateDenylist = loadPrivateDenylist(process.env);
const pathRules = [...privatePathRules, ...privateDenylist];
const contentRules = [...sensitiveContentRules, ...privateDenylist];

const findings = [];
for (const file of tracked) {
  const name = basename(file);
  if (forbiddenNames.has(name)) {
    findings.push({ file, rule: "private migration handoff artifact" });
  }
  if (name.startsWith(".env") && name !== ".env.example") {
    findings.push({ file, rule: "tracked environment file" });
  }
  if (forbiddenArchiveExtensions.has(extname(name).toLowerCase())) {
    findings.push({ file, rule: "tracked archive or database export" });
  }
  for (const rule of pathRules) {
    if (rule.pattern.test(file)) {
      findings.push({ file, rule: `${rule.name} (file path)` });
    }
  }

  let content;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  for (const rule of contentRules) {
    if (!rule.pattern.test(content)) continue;
    findings.push({
      file,
      rule: `${rule.name} (line ${describeLines(matchingLines(content, rule.pattern))})`,
    });
  }
}

const trackedSet = new Set(tracked);
for (const file of requiredPublicFiles) {
  if (!trackedSet.has(file)) findings.push({ file, rule: "required release file missing" });
}

if (findings.length > 0) {
  console.error("Open-source release verification failed:");
  for (const finding of findings) {
    console.error(`- ${finding.file}: ${finding.rule}`);
  }
  process.exit(1);
}

const denylistSummary =
  privateDenylist.length > 0
    ? `${privateDenylist.length} private denylist entries`
    : "no private denylist configured";
console.log(
  `Open-source release verification passed (${tracked.length} tracked files checked; ${denylistSummary}).`,
);
