import { defineConfig, devices } from "@playwright/test";

/**
 * Browser acceptance tests against the production build. Build first (`pnpm build`), then
 * `pnpm test:e2e`. Port 3100 keeps clear of the dev server on 3000; set E2E_BASE_URL to reuse a server.
 */
const port = 3100;
const baseURL = process.env.E2E_BASE_URL ?? `http://localhost:${port}`;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  outputDir: "./e2e/.results",
  fullyParallel: true,
  workers: 2,
  reporter: [["list"]],
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: { baseURL, ...devices["Desktop Chrome"], channel: process.env.E2E_CHANNEL, trace: "retain-on-failure" },
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : { command: `next start --port ${port}`, url: `${baseURL}/trade`, reuseExistingServer: true, timeout: 60_000 },
});
