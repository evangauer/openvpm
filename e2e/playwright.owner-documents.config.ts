import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: ".",
  testMatch: "owner-documents.spec.ts",
  outputDir: "../outputs/owner-documents/test-results",
  workers: 1,
  timeout: 120_000,
  use: {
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
      { outputFolder: "../outputs/owner-documents/report", open: "never" },
    ],
  ],
});
