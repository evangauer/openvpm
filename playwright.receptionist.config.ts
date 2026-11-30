import { defineConfig, devices } from "@playwright/test";
import path from "node:path";

const filename = process.env.RECEPTIONIST_E2E_FIXTURE;
if (!filename || !/^\/tmp\/openvpm-receptionist-release-[A-Za-z0-9]+\/fixture\.json$/.test(filename)) {
  throw new Error("Run node scripts/receptionist-release.mjs prepare and set RECEPTIONIST_E2E_FIXTURE to its private fixture.json.");
}
const baseURL = "http://127.0.0.1:3108";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "receptionist-release.spec.ts",
  outputDir: path.join(path.dirname(filename), "browser-results"),
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: {
    baseURL,
    timezoneId: "UTC",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  // Explicit opt-in is required to share a server with a manual preview. The
  // fixture still verifies database identity and signs in through real auth.
  webServer: process.env.RECEPTIONIST_E2E_EXTERNAL_SERVER === "true" ? undefined : {
    command: `node scripts/receptionist-release.mjs serve ${filename}`,
    url: `${baseURL}/api/auth/csrf`,
    reuseExistingServer: false,
    timeout: 180_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 },
  },
});
