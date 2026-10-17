import { test as base } from "@playwright/test";

/**
 * Requests to the app are relayed through the test runner (Node) instead of the browser's own network
 * stack. On some Windows machines, security software holds the browser's localhost connections open
 * without delivering responses (curl and Node are unaffected), which starves the page of scripts. The
 * production server still answers every request; only the transport changes. E2E_RELAY=0 turns this off.
 */
export const test = base.extend({
  // The fixture callback is named `provide`, not `use`, so the React hooks lint rule leaves it alone.
  page: async ({ page, baseURL }, provide) => {
    if (process.env.E2E_RELAY !== "0" && baseURL) {
      const origin = new URL(baseURL).origin;
      await page.route(
        (url) => url.origin === origin,
        async (route) => {
          try {
            await route.fulfill({ response: await route.fetch({ maxRedirects: 0, timeout: 30_000 }) });
          } catch {
            // The page navigated away or closed while the request was in flight.
            await route.abort().catch(() => {});
          }
        },
      );
    }
    await provide(page);
  },
});

export { expect } from "@playwright/test";
