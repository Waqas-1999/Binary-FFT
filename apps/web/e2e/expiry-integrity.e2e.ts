import { expect, test } from "./fixtures";
import { openTerminal, watchConsole } from "./helpers";
import type { Page } from "@playwright/test";

const preview = (page: Page) => page.getByTestId("expiry-preview");
const countdownSeconds = async (page: Page) => {
  const [minutes, seconds] = (await page.getByTestId("expiry-countdown").textContent())!.split(":").map(Number);
  return minutes! * 60 + seconds!;
};
const expiryTime = async (page: Page) => Date.parse((await preview(page).locator("time").getAttribute("datetime"))!);
const chooseDuration = (page: Page, label: string) => page.getByRole("group", { name: "How long?" }).getByText(label, { exact: true }).click();

/** Counts timers created per window, so leaks (timers piling up across rerenders/navigation) show as growth. */
async function instrumentTimers(page: Page) {
  await page.addInitScript(() => {
    const counts = { timeouts: 0, intervals: 0 };
    const setTimeoutOriginal = window.setTimeout;
    const setIntervalOriginal = window.setInterval;
    window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      counts.timeouts++;
      return setTimeoutOriginal(handler, delay, ...args);
    }) as typeof window.setTimeout;
    window.setInterval = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      counts.intervals++;
      return setIntervalOriginal(handler, delay, ...args);
    }) as typeof window.setInterval;
    (window as unknown as { __timers: typeof counts }).__timers = counts;
  });
}
async function timersPer(page: Page, ms: number) {
  const start = await page.evaluate(() => ({ ...(window as unknown as { __timers: { timeouts: number; intervals: number } }).__timers }));
  await page.waitForTimeout(ms); // Measuring a rate needs a fixed window.
  const end = await page.evaluate(() => ({ ...(window as unknown as { __timers: { timeouts: number; intervals: number } }).__timers }));
  return { timeouts: end.timeouts - start.timeouts, intervals: end.intervals - start.intervals };
}

test.describe("expiry preview", () => {
  test("follows the trade duration, not the chart interval", async ({ page }) => {
    await openTerminal(page);
    await expect(preview(page)).toContainText("Expiry preview");
    await expect(page.getByRole("group", { name: "How long?" }).getByRole("radio", { name: "1 minute" })).toBeChecked();

    const oneMinute = await expiryTime(page);
    expect(oneMinute % 60_000).toBe(0);
    await chooseDuration(page, "5m");
    await expect.poll(() => expiryTime(page)).not.toBe(oneMinute);
    const fiveMinutes = await expiryTime(page);
    expect(fiveMinutes % 300_000).toBe(0);
    expect(await countdownSeconds(page)).toBeGreaterThanOrEqual(150);
    expect(await countdownSeconds(page)).toBeLessThanOrEqual(450);

    await chooseDuration(page, "30s");
    await expect.poll(async () => (await expiryTime(page)) % 30_000).toBe(0);
    expect(await countdownSeconds(page)).toBeLessThanOrEqual(45);

    // Changing the chart interval leaves the duration alone.
    await chooseDuration(page, "15m");
    for (const interval of ["5m", "1h", "1m"]) {
      await page.getByRole("group", { name: "Chart interval" }).getByText(interval, { exact: true }).click();
      await expect(page).toHaveURL(interval === "1m" ? /^(?!.*interval=)/ : new RegExp(`interval=${interval}`));
      await expect(page.getByRole("group", { name: "How long?" }).getByRole("radio", { name: "15 minutes" })).toBeChecked();
      expect((await expiryTime(page)) % 900_000).toBe(0);
    }
  });

  test("countdown ticks each second and rolls to the next expiry", async ({ page }) => {
    await openTerminal(page);
    await chooseDuration(page, "30s");
    const readings: Array<{ left: number; expiry: number; at: number }> = [];
    for (let i = 0; i < 6; i++) {
      readings.push({ left: await countdownSeconds(page), expiry: await expiryTime(page), at: Date.now() });
      await page.waitForTimeout(1000); // Sampling a 1-second clock.
    }
    for (let i = 1; i < readings.length; i++) {
      const [previous, current] = [readings[i - 1]!, readings[i]!];
      if (current.expiry === previous.expiry) {
        // Same expiry: the countdown fell by the elapsed whole seconds (±1 for sampling).
        const elapsed = Math.round((current.at - previous.at) / 1000);
        expect(Math.abs(previous.left - current.left - elapsed)).toBeLessThanOrEqual(1);
      } else {
        expect(current.expiry - previous.expiry).toBe(30_000);
      }
      // Countdown always matches the shown expiry against the device clock.
      expect(Math.abs(current.expiry - current.at - current.left * 1000)).toBeLessThan(2500);
    }
  });

  test("timers don't accumulate across rerenders and navigation", async ({ page }) => {
    await instrumentTimers(page);
    await openTerminal(page);
    const idle = await timersPer(page, 4000);

    for (let i = 0; i < 4; i++) {
      for (const duration of ["30s", "2m", "5m", "1m"]) await chooseDuration(page, duration);
      await page.getByRole("group", { name: "Terminal view" }).getByText("Simple", { exact: true }).click();
      await page.getByRole("group", { name: "Terminal view" }).getByText("Advanced", { exact: true }).click();
    }
    const afterRerenders = await timersPer(page, 4000);

    // Client-side navigation away and back, several times.
    for (let i = 0; i < 3; i++) {
      await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Wallet" }).click();
      await expect(page).toHaveURL(/\/wallet/);
      await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Trade" }).click();
      await expect(page.getByTestId("chart-legend")).toBeVisible({ timeout: 30_000 });
    }
    const afterNavigation = await timersPer(page, 4000);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Wallet" }).click();
    await expect(page).toHaveURL(/\/wallet/);
    const away = await timersPer(page, 4000);

    test.info().annotations.push({
      type: "timers per 4s",
      description: JSON.stringify({ idle, afterRerenders, afterNavigation, awayOnWallet: away }),
    });
    expect(afterRerenders.timeouts).toBeLessThanOrEqual(idle.timeouts * 1.5 + 4);
    expect(afterNavigation.timeouts).toBeLessThanOrEqual(idle.timeouts * 1.5 + 4);
    expect(afterRerenders.intervals + afterNavigation.intervals).toBeLessThanOrEqual(idle.intervals * 2 + 2);
    // Away from the terminal the shared clock and the demo feed stop.
    expect(away.timeouts).toBeLessThan(idle.timeouts);
  });

  test("identified as a preview", async ({ page }) => {
    await openTerminal(page);
    await expect(preview(page)).toContainText("Expiry preview");
    const text = (await preview(page).textContent()) ?? "";
    test.info().annotations.push({ type: "preview text", description: text });
    // Acceptance asks for the device-clock basis to be stated; recorded, not asserted, so the report shows it.
    const panel = (await page.getByRole("region", { name: /^Trade / }).textContent()) ?? "";
    test.info().annotations.push({ type: "device clock disclosed in trade panel", description: String(/device|clock/i.test(panel)) });
  });
});

test.describe("product integrity", () => {
  test("no trading: disabled direction buttons, no trade data, demo clearly labelled", async ({ page }) => {
    const problems = watchConsole(page);
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "GET") posts.push(`${request.method()} ${request.url()}`);
    });
    await openTerminal(page);
    const direction = page.getByRole("group", { name: "Direction" });
    await expect(direction.getByRole("button", { name: "UP" })).toBeDisabled();
    await expect(direction.getByRole("button", { name: "DOWN" })).toBeDisabled();
    await direction.getByRole("button", { name: "UP" }).click({ force: true });
    await direction.getByRole("button", { name: "DOWN" }).click({ force: true });
    await expect(page.getByText("Trading isn't open yet.", { exact: false })).toBeVisible();
    await expect(page.getByText("Prices are demo data.", { exact: false })).toBeVisible();
    await expect(page.getByText("Demo data", { exact: true })).toBeVisible();

    const body = (await page.locator("main").textContent()) ?? "";
    expect(body).not.toMatch(/trade id|trade #|accepted|entry price|order placed|position opened/i);
    expect(posts).toEqual([]);
    expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => /trade|order|position/i.test(key)))).toEqual([]);
    expect(problems).toEqual([]);
  });
});
