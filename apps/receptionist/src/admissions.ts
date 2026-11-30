import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { internalRequestSchema, type InternalRequest } from "@openpims/receptionist";
import type { IncomingCall } from "./webhook.js";

type AdmissionRequest = Extract<InternalRequest, { action: "admit" }>;

/** Write-ahead ownership proof, retained when every HTTP acknowledgement is lost. */
export class AdmissionJournal {
  private readonly locks = new Map<string, Promise<unknown>>();
  constructor(private readonly directory: string, private readonly workerId: string) {}

  private path(providerCallId: string): string {
    return join(this.directory, `${createHash("sha256").update(providerCallId).digest("hex")}.admission`);
  }

  private async syncDirectory(): Promise<void> {
    const directory = await open(this.directory, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }

  private async read(path: string): Promise<AdmissionRequest | null> {
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("Invalid admission journal");
      const request = internalRequestSchema.parse(JSON.parse(await readFile(path, "utf8")));
      if (request.action !== "admit" || request.workerId !== this.workerId || path !== this.path(request.providerCallId)) throw new Error("Admission journal ownership mismatch");
      return request;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async locked<T>(providerCallId: string, action: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(providerCallId) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(action);
    this.locks.set(providerCallId, next);
    try { return await next; } finally { if (this.locks.get(providerCallId) === next) this.locks.delete(providerCallId); }
  }

  async prepare(call: IncomingCall): Promise<{ request: AdmissionRequest; reused: boolean }> {
    return this.locked(call.providerCallId, async () => {
      const path = this.path(call.providerCallId);
      const existing = await this.read(path);
      if (existing) {
        const expected = { action: "admit", ...call, workerId: this.workerId, admissionToken: existing.admissionToken };
        if (!isDeepStrictEqual(existing, expected)) throw new Error("Admission identity mismatch");
        // Visibility does not establish durability: a previous rename may
        // have succeeded while its directory sync failed. Retry the barrier
        // before this proof can authorize any remote admission request.
        await this.syncDirectory();
        return { request: existing, reused: true };
      }
      const parsed = internalRequestSchema.parse({ action: "admit", ...call, workerId: this.workerId, admissionToken: randomBytes(32).toString("hex") });
      if (parsed.action !== "admit") throw new Error("Invalid admission request");
      const temp = `${path}.${randomUUID()}.tmp`;
      const file = await open(temp, "wx", 0o600);
      try {
        try { await file.writeFile(JSON.stringify(parsed), "utf8"); await file.sync(); } finally { await file.close(); }
        await rename(temp, path);
        await this.syncDirectory();
      } finally {
        await unlink(temp).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      }
      return { request: parsed, reused: false };
    });
  }

  async resolve(request: AdmissionRequest): Promise<void> {
    await this.locked(request.providerCallId, async () => {
      const path = this.path(request.providerCallId);
      const existing = await this.read(path);
      if (!existing) return;
      if (!isDeepStrictEqual(existing, request)) throw new Error("Admission proof changed");
      await unlink(path);
      await this.syncDirectory();
    });
  }

  async pending(): Promise<AdmissionRequest[]> {
    const result: AdmissionRequest[] = [];
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f0-9]{64}\.admission$/.test(name)) continue;
      const request = await this.read(join(this.directory, name));
      if (request) result.push(request);
    }
    return result;
  }
}
