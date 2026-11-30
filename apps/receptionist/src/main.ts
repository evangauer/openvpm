import { readEnvironment } from "./config.js";
import { HttpOpenVpmClient } from "./openvpm.js";
import { DiskOutbox } from "./outbox.js";
import { XaiVoiceProvider } from "./provider.js";
import { createReceptionistServer } from "./server.js";
import { CallSupervisor } from "./supervisor.js";

// Operational codes only. Never print request bodies, transcripts, numbers,
// provider response bodies, thrown objects, or configuration values.
const report = (code: string) => console.error(`[receptionist] ${code}`);

async function main(): Promise<void> {
  const config = readEnvironment(process.env);
  const outbox = new DiskOutbox(config.stateDir);
  await outbox.initialize();
  const supervisor = new CallSupervisor(new HttpOpenVpmClient(config.openVpmUrl, config.internalToken), new XaiVoiceProvider(config.apiKey), outbox, report);
  await supervisor.recover();
  const server = createReceptionistServer(config, supervisor);
  const recovery = setInterval(() => void supervisor.recover(), 30000);
  server.listen(config.port, "0.0.0.0", () => console.info("[receptionist] listening"));
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(recovery);
    server.close();
    // Never force exit with received data still in memory, or while REFER can
    // still confirm an answered handoff. Local ingestion does not wait on HTTP;
    // pending delivery remains durable if the service manager later stops us.
    await supervisor.shutdown();
    server.closeAllConnections();
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

main().catch(() => { report("startup_failed_check_configuration_and_private_storage"); process.exitCode = 1; });
