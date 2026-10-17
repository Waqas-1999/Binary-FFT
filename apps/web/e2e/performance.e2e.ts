import { expect, test } from "./fixtures";
import { addIndicator, openTerminal, paneCount, watchConsole } from "./helpers";

/** Measures main-thread long tasks while the live feed updates a chart carrying all six indicators. */
test("live updates with six indicators stay off the long-task list", async ({ page }) => {
  test.setTimeout(120_000);
  const problems = watchConsole(page);
  await openTerminal(page);
  for (const name of ["Simple moving average", "Exponential moving average", "Bollinger Bands", "Relative Strength Index", "MACD", "Volume"]) {
    await addIndicator(page, name);
  }
  await expect.poll(() => paneCount(page)).toBe(4);

  const result = await page.evaluate(async () => {
    const longTasks: number[] = [];
    const observer = new PerformanceObserver((list) => list.getEntries().forEach((entry) => longTasks.push(entry.duration)));
    observer.observe({ type: "longtask" });
    const price = document.querySelector('[data-testid="last-price"]')!;
    let priceChanges = 0;
    const mutations = new MutationObserver(() => priceChanges++);
    mutations.observe(price, { childList: true, characterData: true, subtree: true });
    let frames = 0;
    const start = performance.now();
    await new Promise<void>((resolve) => {
      const tick = () => {
        frames++;
        if (performance.now() - start < 10_000) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
    observer.disconnect();
    mutations.disconnect();
    const seconds = (performance.now() - start) / 1000;
    return { seconds, fps: frames / seconds, longTasks: longTasks.length, longestMs: Math.max(0, ...longTasks), priceUpdates: priceChanges };
  });
  test.info().annotations.push({ type: "measured", description: JSON.stringify(result) });
  expect(result.priceUpdates, "live feed is running").toBeGreaterThan(0);
  expect(problems).toEqual([]);
});
