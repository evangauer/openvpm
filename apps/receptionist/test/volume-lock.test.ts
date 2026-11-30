import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { acquireVolumeLock } from "../src/volume-lock.js";

describe("exclusive receptionist volume ownership", () => {
  it("excludes another process until release, then allows it to acquire", async () => {
    const directory = await mkdtemp(join(tmpdir(), "receptionist-volume-"));
    const script = `import { acquireVolumeLock } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "src/volume-lock.ts")).href)}; const lock = await acquireVolumeLock(process.env.TEST_VOLUME); lock.release();`;
    const run = () =>
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", script],
        { env: { ...process.env, TEST_VOLUME: directory } },
      );
    const volume = await acquireVolumeLock(directory);
    try {
      await expect(run()).rejects.toThrow();
      volume.release();
      await expect(run()).resolves.toMatchObject({ stdout: "" });
      volume.release();
    } finally {
      volume.release();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("refuses a symlink substituted for the lock", async () => {
    const directory = await mkdtemp(join(tmpdir(), "receptionist-volume-"));
    try {
      await symlink(
        join(directory, "elsewhere"),
        join(directory, ".runtime-lock.sqlite"),
      );
      await expect(acquireVolumeLock(directory)).rejects.toThrow(
        "Unsafe volume lock",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
