import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: ".",
  testMatch: "estimate-proposals.spec.ts",
  outputDir: "../outputs/estimate-proposals/test-results",
  workers: 1,
  expect: { timeout: 20000 },
  timeout: 240_000,
  use: {
    actionTimeout: 20000,
    baseURL: process.env.PLAYWRIGHT_BASE_URL,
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
      { outputFolder: "../outputs/estimate-proposals/report", open: "never" },
    ],
  ],
});
