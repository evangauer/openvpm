import { defineConfig, devices } from "@playwright/test";

// Opt-in charge catalog and prescription stock suite. It needs a disposable
// local database and server; see e2e/README.md before running it.
export default defineConfig({
  testDir: ".",
  outputDir: "../outputs/clinic-followup/test-results",
  testMatch: "clinic-followup.spec.ts",
  workers: 1,
  timeout: 120_000,
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 900 } } },
    {
      name: "iphone-webkit",
      use: { ...devices["iPhone 13"], browserName: "webkit" },
    },
  ],
  reporter: [
    ["list"],
    ["html", { outputFolder: "../outputs/clinic-followup/report", open: "never" }],
  ],
});
