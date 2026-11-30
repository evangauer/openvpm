import { readEnvironment } from "./config.js";
import { HttpOpenVpmClient } from "./openvpm.js";
import { DiskOutbox } from "./outbox.js";
import { XaiVoiceProvider } from "./provider.js";
import { createReceptionistServer } from "./server.js";
import { CallSupervisor } from "./supervisor.js";
import { ServiceStatusReporter } from "./status.js";
import { acquireVolumeLock } from "./volume-lock.js";

// Operational codes only. Never print request bodies, transcripts, numbers,
// provider response bodies, thrown objects, or configuration values.
const report = (code: string) => console.error(`[receptionist] ${code}`);

async function main(): Promise<void> {
  const config = readEnvironment(process.env);
  const volume = await acquireVolumeLock(config.stateDir);
  // Retain ownership through in-flight recovery and HTTP shutdown. Closing a
  // call session alone does not prove every background delivery has finished.
  process.once("exit", () => volume.release());
  const outbox = new DiskOutbox(config.stateDir);
  await outbox.initialize();
  const client = new HttpOpenVpmClient(config.openVpmUrl, config.internalToken);
  const supervisor = new CallSupervisor(client, new XaiVoiceProvider(config.apiKey), outbox, report);
  const status = new ServiceStatusReporter(client, outbox, Object.keys(config.webhookSecrets), report);
  await supervisor.recover();
  const server = createReceptionistServer(config, supervisor, () => status.ready);
  const recovery = setInterval(() => void supervisor.recover(), 30000);
  const health = setInterval(() => void status.pulse(), 30000);
  server.listen(config.port, "0.0.0.0", () => { console.info("[receptionist] listening"); void status.pulse(); });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(recovery);
    clearInterval(health);
    server.close();
    // Never force exit with received data still in memory, or while REFER can
    // still confirm an answered handoff. Local ingestion does not wait on HTTP;
    // pending delivery remains durable if the service manager later stops us.
    await Promise.all([supervisor.shutdown(), status.stop()]);
    server.closeAllConnections();
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

main().catch(() => { report("startup_failed_check_configuration_and_private_storage"); process.exitCode = 1; });
