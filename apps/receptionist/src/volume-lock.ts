import { chmod, lstat, mkdir, open } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

// Node 24 supplies SQLite; this narrow boundary keeps the monorepo's Node 20
// ambient types from requiring a repository-wide type upgrade.
type LockDatabase = { exec(sql: string): void; close(): void };
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (
    path: string,
    options: { timeout: number },
  ) => LockDatabase;
};

/** OS-backed lifetime lock. Use a local persistent volume, never NFS. */
export async function acquireVolumeLock(
  directory: string,
): Promise<{ release(): void }> {
  const path = resolve(directory);
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Unsafe volume directory");
  await chmod(path, 0o700);
  const lockPath = join(path, ".runtime-lock.sqlite");
  try {
    const file = await open(lockPath, "wx", 0o600);
    await file.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const lockStat = await lstat(lockPath);
  if (!lockStat.isFile() || lockStat.isSymbolicLink())
    throw new Error("Unsafe volume lock");
  await chmod(lockPath, 0o600);
  const database = new DatabaseSync(lockPath, { timeout: 0 });
  try {
    // The database stores no caller data. Holding an exclusive transaction
    // makes other workers/maintenance commands fail immediately. The OS
    // releases its locks on process death, without stale PID heuristics.
    database.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;");
  } catch {
    database.close();
    throw new Error(
      "Receptionist volume is already in use or cannot be locked",
    );
  }
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      database.close();
    },
  };
}
