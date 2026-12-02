import { defineConfig } from "@playwright/test";

// Opt-in visit forms suite. It needs a seeded disposable local database and a
// server running against it; see the header of visit-forms.spec.ts.
export default defineConfig({
  testDir: ".",
  testMatch: "visit-forms.spec.ts",
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "desktop", use: { viewport: { width: 1440, height: 1000 } } }],
  reporter: [["list"], ["html", { outputFolder: "../outputs/visit-forms/playwright-report", open: "never" }]],
});
