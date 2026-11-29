import { defineConfig, devices } from "@playwright/test";

// Opt-in suite for a deployed instance. It needs an explicitly provisioned
// synthetic practice fixture; see e2e/README.md before running it.
export default defineConfig({
  testDir: ".",
  outputDir: "../outputs/hosted-followup/test-results",
  testMatch: "hosted-followup.spec.ts",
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
    ["html", { outputFolder: "../outputs/hosted-followup/report", open: "never" }],
  ],
});
