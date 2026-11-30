#!/usr/bin/env node
/**
 * Disposable receptionist browser acceptance environment. No deployment .env,
 * provider credentials, existing database, or production accounts are used.
 *
 * node scripts/receptionist-release.mjs prepare
 * node scripts/receptionist-release.mjs migrate /tmp/.../fixture.json
 * node scripts/receptionist-release.mjs serve /tmp/.../fixture.json
 * RECEPTIONIST_E2E_FIXTURE=/tmp/.../fixture.json pnpm exec playwright test -c playwright.receptionist.config.ts
 * node scripts/receptionist-release.mjs stop /tmp/.../fixture.json
 */
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { access, lstat, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dbRequire = createRequire(path.join(root, "packages/db/package.json"));
const webRequire = createRequire(path.join(root, "apps/web/package.json"));
const postgres = dbRequire("postgres");
const { drizzle } = dbRequire("drizzle-orm/postgres-js");
const { migrate } = dbRequire("drizzle-orm/postgres-js/migrator");
const { hash } = webRequire("bcryptjs");
const port = 55484;
const appPort = 3108;
const owner = "receptionist_release_test";
const appRole = "receptionist_release_app";
const baseURL = `http://127.0.0.1:${appPort}`;
const prefix = "openvpm-receptionist-release-";
const temporaryRoot = "/tmp";
const databasePattern = /^openvpm_receptionist_release_[a-f0-9]{32}$/;

async function assertNoEnvFiles() {
  for (const base of [root, path.join(root, "apps/web")]) {
    for (const filename of [".env", ".env.local", ".env.development", ".env.development.local", ".env.production", ".env.production.local"]) {
      if (await access(path.join(base, filename)).then(() => true, () => false)) {
        throw new Error("Use a clean checkout without deployment environment files for receptionist acceptance.");
      }
    }
  }
}

async function freePort(value) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(value, "127.0.0.1", resolve);
  });
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function pgBinary(name, binDirectory) {
  return binDirectory ? path.join(binDirectory, name) : name;
}

async function defaultPgBin() {
  if (process.env.RECEPTIONIST_E2E_PG_BIN) return path.resolve(process.env.RECEPTIONIST_E2E_PG_BIN);
  const homebrew = "/opt/homebrew/opt/postgresql@16/bin";
  return await access(path.join(homebrew, "initdb")).then(() => homebrew, () => "");
}

function databaseUrl(databaseName, username = owner) {
  return `postgresql://${username}@127.0.0.1:${port}/${databaseName}`;
}

function assertDatabaseUrl(value, expectedDatabase, expectedUser) {
  const url = new URL(value);
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== String(port) ||
      url.username !== expectedUser || url.password || url.search || url.hash ||
      url.pathname !== `/${expectedDatabase}` || !databasePattern.test(expectedDatabase)) {
    throw new Error("Refusing a non-isolated receptionist acceptance database.");
  }
}

export async function loadFixture(filename) {
  const fixturePath = path.resolve(filename ?? "");
  const directory = path.dirname(fixturePath);
  const relative = path.relative(temporaryRoot, directory);
  if (path.basename(fixturePath) !== "fixture.json" || !relative.startsWith(prefix) || relative.includes(path.sep)) {
    throw new Error("Fixture must be in its unique temporary receptionist acceptance directory.");
  }
  const stat = await lstat(fixturePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32768) throw new Error("Invalid acceptance fixture file.");
  const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
  if (fixture.kind !== "openvpm-receptionist-release-v1" || fixture.directory !== directory ||
      fixture.dataDirectory !== path.join(directory, "data") || fixture.baseURL !== baseURL ||
      !databasePattern.test(fixture.databaseName)) throw new Error("Invalid acceptance fixture identity.");
  assertDatabaseUrl(fixture.ownerUrl, fixture.databaseName, owner);
  assertDatabaseUrl(fixture.appUrl, fixture.databaseName, appRole);
  if (!/^[a-f0-9]{64}$/.test(fixture.internalToken) || !/^[a-f0-9]{96}$/.test(fixture.nextAuthSecret)) {
    throw new Error("Invalid isolated authentication configuration.");
  }
  return fixture;
}

async function migrateFixture(fixture) {
  assertDatabaseUrl(fixture.ownerUrl, fixture.databaseName, owner);
  const sql = postgres(fixture.ownerUrl, { max: 1, onnotice: () => {} });
  try {
    const [identity] = await sql`select current_database() as database, current_user as username`;
    if (identity.database !== fixture.databaseName || identity.username !== owner) throw new Error("Database identity mismatch.");
    await migrate(drizzle(sql), { migrationsFolder: path.join(root, "packages/db/drizzle") });
    const [role] = await sql`select rolname from pg_roles where rolname = ${appRole}`;
    if (!role) await sql.unsafe(`create role "${appRole}" login nosuperuser nobypassrls`);
    const rls = await readFile(path.join(root, "packages/db/rls/enable-rls.sql"), "utf8");
    await sql.unsafe(rls.replaceAll("openpims_app", appRole)).simple();
    const app = postgres(fixture.appUrl, { max: 1 });
    try {
      const [identity] = await app`select current_user as username, rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
      if (identity.username !== appRole || identity.rolsuper || identity.rolbypassrls) throw new Error("Acceptance server must use its restricted role.");
    } finally { await app.end(); }
  } finally { await sql.end(); }
}

async function seedFixture(fixture) {
  const sql = postgres(fixture.ownerUrl, { max: 1 });
  const passwordHash = await hash(fixture.password, 12);
  try {
    await sql.begin(async (tx) => {
      for (const practice of fixture.practices) {
        await tx`insert into practices (id, name, timezone, settings)
          values (${practice.id}, ${practice.name}, 'UTC', ${tx.json({ onboardingCompletedAt: new Date().toISOString(), journeyDismissed: true })})`;
        for (const location of practice.locations) {
          await tx`insert into locations (id, practice_id, name, is_primary, phone)
            values (${location.id}, ${practice.id}, ${location.name}, ${location.primary}, ${location.phone})`;
        }
      }
      for (const account of fixture.accounts) {
        await tx`insert into users (id, practice_id, location_id, email, password_hash, name, role, email_verified_at)
          values (${account.id}, ${account.practiceId}, ${account.locationId}, ${account.email}, ${passwordHash}, ${account.name}, ${account.role}, now())`;
      }
    });
  } finally { await sql.end(); }
}

async function prepare() {
  await assertNoEnvFiles();
  await freePort(port);
  await freePort(appPort);
  const directory = await mkdtemp(path.join(temporaryRoot, prefix));
  const dataDirectory = path.join(directory, "data");
  const pgBin = await defaultPgBin();
  const databaseName = `openvpm_receptionist_release_${randomUUID().replaceAll("-", "")}`;
  const practices = [
    { id: randomUUID(), name: "Harbor Veterinary Practice", locations: [
      { id: randomUUID(), name: "Harbor Clinic", primary: true, phone: "+12025550110" },
      { id: randomUUID(), name: "Westside Clinic", primary: false, phone: "+12025550111" },
    ] },
    { id: randomUUID(), name: "Cedar Veterinary Practice", locations: [
      { id: randomUUID(), name: "Cedar Clinic", primary: true, phone: "+12025550112" },
    ] },
  ];
  const accounts = [
    { id: randomUUID(), role: "admin", name: "Morgan Admin", email: "admin@receptionist.example.invalid", practiceId: practices[0].id, locationId: practices[0].locations[0].id },
    { id: randomUUID(), role: "front_desk", name: "Taylor Reception", email: "frontdesk@receptionist.example.invalid", practiceId: practices[0].id, locationId: practices[0].locations[0].id },
    { id: randomUUID(), role: "viewer", name: "Jordan Viewer", email: "viewer@receptionist.example.invalid", practiceId: practices[0].id, locationId: practices[0].locations[0].id },
    { id: randomUUID(), role: "admin", name: "Casey Admin", email: "other-admin@receptionist.example.invalid", practiceId: practices[1].id, locationId: practices[1].locations[0].id },
  ];
  const fixture = {
    kind: "openvpm-receptionist-release-v1", directory, dataDirectory, pgBin, databaseName, baseURL,
    ownerUrl: databaseUrl(databaseName), appUrl: databaseUrl(databaseName, appRole),
    nextAuthSecret: randomBytes(48).toString("hex"), internalToken: randomBytes(32).toString("hex"),
    password: `Synthetic-${randomBytes(12).toString("hex")}!`, testCallerNumber: "+12025550199", practices, accounts,
  };
  let started = false;
  try {
    execFileSync(pgBinary("initdb", pgBin), ["-D", dataDirectory, "-U", owner, "-A", "trust", "--no-locale", "-E", "UTF8"], { stdio: "pipe" });
    await mkdir(path.join(directory, "socket"), { mode: 0o700 });
    execFileSync(pgBinary("pg_ctl", pgBin), ["-D", dataDirectory, "-l", path.join(directory, "postgres.log"), "-o", `-p ${port} -h 127.0.0.1 -k ${path.join(directory, "socket")}`, "start", "-w"], { stdio: "pipe" });
    started = true;
    const admin = postgres(databaseUrl("postgres"), { max: 1 });
    try { await admin.unsafe(`create database "${databaseName}"`); } finally { await admin.end(); }
    await migrateFixture(fixture);
    await seedFixture(fixture);
    const filename = path.join(directory, "fixture.json");
    await writeFile(filename, JSON.stringify(fixture, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ fixture: filename, baseURL, database: fixture.ownerUrl, accounts: accounts.map(({ email, role }) => ({ email, role })) }, null, 2));
  } catch (error) {
    if (started) execFileSync(pgBinary("pg_ctl", pgBin), ["-D", dataDirectory, "stop", "-m", "fast"], { stdio: "pipe" });
    throw error;
  }
}

function environment(fixture) {
  // A strict allowlist prevents inherited hosted/provider credentials reaching
  // the local app. NEXTAUTH credentials here authenticate synthetic users only.
  const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "CI", "LANG", "LC_ALL", "PNPM_HOME", "NODE_EXTRA_CA_CERTS", "SYSTEMROOT"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
  return Object.assign(env, {
    DATABASE_URL: fixture.appUrl, DATABASE_POOL_MAX: "8",
    NEXTAUTH_SECRET: fixture.nextAuthSecret, NEXTAUTH_URL: baseURL, NEXT_PUBLIC_APP_URL: baseURL,
    NEXT_PUBLIC_DEMO_MODE: "false", HOSTED_BILLING_ENABLED: "false", NEXT_TELEMETRY_DISABLED: "1",
    MESSAGING_PROVISIONING_ENABLED: "false", MESSAGING_INBOUND_ENABLED: "false", MESSAGING_SENDING_ENABLED: "false",
    RECEPTIONIST_ENABLED: "true", RECEPTIONIST_INTERNAL_TOKEN: fixture.internalToken,
    RECEPTIONIST_PHONE_BINDINGS: JSON.stringify(fixture.practices.flatMap((practice) => practice.locations.map((location) => ({ phoneNumber: location.phone, practiceId: practice.id, locationId: location.id })))),
    NODE_ENV: "development",
  });
}

async function serve(fixture) {
  await assertNoEnvFiles();
  await freePort(appPort);
  // Signal the Next CLI directly. An intermediate package-manager process can
  // exit on SIGTERM while leaving its development server listening.
  const child = spawn(process.execPath, [webRequire.resolve("next/dist/bin/next"), "dev", "-H", "127.0.0.1", "-p", String(appPort)], { cwd: path.join(root, "apps/web"), env: environment(fixture), stdio: "inherit" });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => child.kill(signal));
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => { process.exitCode = code ?? 0; resolve(); });
  });
}

async function main() {
  const [command = "help", filename] = process.argv.slice(2);
  if (command === "prepare") return prepare();
  if (!["serve", "migrate", "stop"].includes(command) || !filename) {
    throw new Error("Usage: node scripts/receptionist-release.mjs prepare | serve|migrate|stop /tmp/openvpm-receptionist-release-.../fixture.json");
  }
  const fixture = await loadFixture(filename);
  if (command === "serve") return serve(fixture);
  if (command === "migrate") { await migrateFixture(fixture); console.log("Isolated receptionist migrations and RLS applied."); return; }
  execFileSync(pgBinary("pg_ctl", fixture.pgBin), ["-D", fixture.dataDirectory, "stop", "-m", "fast"], { stdio: "inherit" });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : "Receptionist acceptance harness failed"); process.exitCode = 1; });
}
