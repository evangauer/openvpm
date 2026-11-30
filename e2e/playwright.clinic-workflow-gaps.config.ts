import { defineConfig } from "@playwright/test";

// Opt-in clinic workflow regression suite. It needs a disposable local
// database and server; see e2e/README.md before running it.
export default defineConfig({
  testDir: ".",
  testMatch: "clinic-workflow-gaps.spec.ts",
  workers: 1,
  timeout: 90_000,
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 900 } } },
    { name: "mobile", use: { viewport: { width: 390, height: 844 }, isMobile: true } },
  ],
  reporter: [
    ["list"],
    [
      "html",
      {
        outputFolder: "../outputs/clinic-workflow-gaps/playwright-report",
        open: "never",
      },
    ],
  ],
});
