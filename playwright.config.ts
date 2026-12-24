import { defineConfig } from "@playwright/test";

const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000";
const webServerCommand =
  process.env.PLAYWRIGHT_WEB_SERVER_COMMAND ??
  "pnpm dev --filter=@openpims/web";

export default defineConfig({
  testDir: "./e2e",
  // The offline suite owns a disposable database and server via its dedicated config.
  testIgnore: "**/offline-workspace.spec.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: "html",
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  webServer: {
    command: webServerCommand,
    url: baseURL,
    // Suites that write disposable data must never attach to an existing
    // server with an unknown DATABASE_URL.
    reuseExistingServer:
      !process.env.CI &&
      process.env.AMBULATORY_E2E !== "1" &&
      process.env.PATIENT_DOCUMENTS_E2E !== "1" &&
      process.env.COMMUNITY_CHECKIN_E2E !== "1" &&
      process.env.FIRST_VISIT_E2E !== "1",
    timeout: 30000,
  },
});
