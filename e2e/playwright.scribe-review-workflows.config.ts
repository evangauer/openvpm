import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: ".",
  testMatch: "scribe-review-workflows.spec.ts",
  outputDir: "../outputs/scribe-review-workflows/test-results",
  workers: 1,
  timeout: 180000,
  expect: { timeout: 15000 },
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL,
    timezoneId: "UTC",
    actionTimeout: 15000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 900 } } },
    { name: "mobile390", use: { viewport: { width: 390, height: 844 } } },
  ],
  reporter: [
    ["list"],
    [
      "html",
      {
        outputFolder: "../outputs/scribe-review-workflows/report",
        open: "never",
      },
    ],
  ],
});
