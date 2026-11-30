import type { OpenVpmClient } from "./openvpm.js";

/** An authenticated storage/liveness pulse, never a claim that a carrier works. */
export class ServiceStatusReporter {
  private inFlight: Promise<void> | null = null;
  private lastHealthy = 0;
  private stopping = false;
  constructor(
    private readonly client: OpenVpmClient,
    private readonly storage: {
      workerId: string;
      checkStorage(): Promise<void>;
    },
    private readonly phoneNumbers: string[],
    private readonly report: (code: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  get ready(): boolean {
    return (
      !this.stopping &&
      this.lastHealthy > 0 &&
      this.now() - this.lastHealthy < 90000
    );
  }
  pulse(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    const work = this.send();
    this.inFlight = work;
    void work
      .finally(() => {
        if (this.inFlight === work) this.inFlight = null;
      })
      .catch(() => undefined);
    return work;
  }

  private async send(): Promise<void> {
    let storageReady = false;
    try {
      await this.storage.checkStorage();
      storageReady = true;
    } catch {
      this.lastHealthy = 0;
      this.report("persistent_storage_unavailable");
    }
    try {
      const response = await this.client.request({
        action: "service_status",
        workerId: this.storage.workerId,
        phoneNumbers: this.phoneNumbers,
        storageReady,
        version: "0.1.0",
      });
      if (response.status !== "status_recorded")
        throw new Error("Service status rejected");
      this.lastHealthy = storageReady ? this.now() : 0;
    } catch {
      this.lastHealthy = 0;
      this.report("service_status_delivery_failed");
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.lastHealthy = 0;
    await this.inFlight;
    // Let the last pulse expire naturally. No false disk failure is reported
    // merely because the worker is draining its admitted calls.
  }
}
