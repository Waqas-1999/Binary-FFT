import { expect, test } from "./fixtures";
import { addIndicator, clickPlot, findDrawing, layoutFor, openTerminal, paneCount, pickTool, storedLayouts, watchConsole } from "./helpers";
import type { Page } from "@playwright/test";

const chooseInterval = (page: Page, label: string) => page.getByRole("group", { name: "Chart interval" }).getByText(label, { exact: true }).click();

async function chooseAsset(page: Page, symbol: string) {
  await page.getByRole("button", { name: /^Market:/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: new RegExp(symbol.replace("/", "\\/")) }).click();
  await expect(page.getByRole("button", { name: new RegExp(`^Market: ${symbol.replace("/", "\\/")}`) })).toBeVisible();
  await expect(page.getByTestId("chart-legend")).toBeVisible({ timeout: 30_000 });
}

test.describe("layout persistence", () => {
  test("isolated by asset and interval, restored on reload", async ({ page }) => {
    const problems = watchConsole(page);
    await openTerminal(page);
    await addIndicator(page, "Relative Strength Index");
    await pickTool(page, "Horizontal line");
    await clickPlot(page, 0.5, 0.5);
    await expect.poll(async () => (await layoutFor(page, "btc-usdt", "1m"))?.drawings.length).toBe(1);

    await chooseInterval(page, "5m");
    await expect(page).toHaveURL(/interval=5m/);
    await expect.poll(() => paneCount(page)).toBe(1);
    expect(await findDrawing(page, "column", 0.3)).toBeNull();
    await addIndicator(page, "MACD");

    await chooseAsset(page, "ETH/USDT");
    await expect.poll(() => paneCount(page)).toBe(1);
    await addIndicator(page, "Volume");

    expect(Object.keys(await storedLayouts(page)).map((key) => key.split(":").slice(2).join(":")).sort()).toEqual([
      "btc-usdt:1m",
      "btc-usdt:5m",
      "eth-usdt:5m",
    ]);
    expect((await layoutFor(page, "eth-usdt", "5m"))?.indicators.map((i) => i.indicatorId)).toEqual(["volume"]);

    // Reload keeps the view (URL) and its layout.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("chart-legend")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: /^Market: ETH\/USDT/ })).toBeVisible();
    await expect.poll(() => paneCount(page)).toBe(2);

    await chooseAsset(page, "BTC/USDT");
    await expect.poll(() => paneCount(page)).toBe(2); // MACD on BTC 5m
    await chooseInterval(page, "1m");
    await expect.poll(() => paneCount(page)).toBe(2); // RSI on BTC 1m
    expect(await findDrawing(page, "column", 0.3)).not.toBeNull();
    expect(problems).toEqual([]);
  });

  test("Simple mode hides drawings and indicators without deleting them", async ({ page }) => {
    await openTerminal(page);
    await addIndicator(page, "MACD");
    await addIndicator(page, "Simple moving average");
    await pickTool(page, "Horizontal line");
    await clickPlot(page, 0.5, 0.5);
    await expect.poll(async () => (await layoutFor(page, "btc-usdt", "1m"))?.drawings.length).toBe(1);
    const saved = await storedLayouts(page);

    await page.getByRole("group", { name: "Terminal view" }).getByText("Simple", { exact: true }).click();
    await expect(page).not.toHaveURL(/view=advanced/);
    await expect.poll(() => paneCount(page)).toBe(1);
    await expect(page.getByRole("button", { name: /^Indicators/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Drawing tools" })).toHaveCount(0);
    expect(await findDrawing(page, "column", 0.3)).toBeNull();
    expect(await storedLayouts(page)).toEqual(saved);

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("chart-legend")).toBeVisible({ timeout: 30_000 });
    expect(await paneCount(page)).toBe(1);

    await page.getByRole("group", { name: "Terminal view" }).getByText("Advanced", { exact: true }).click();
    await expect.poll(() => paneCount(page)).toBe(2);
    expect(await findDrawing(page, "column", 0.3)).not.toBeNull();
    expect(await storedLayouts(page)).toEqual(saved);
  });

  for (const [name, value] of [
    ["invalid JSON", "{not json"],
    ["malformed layout", JSON.stringify({ version: 1, indicators: "nope", drawings: [{ tool: "laser" }] })],
    ["unknown version", JSON.stringify({ version: 999, indicators: [], drawings: [] })],
    ["wrong types inside", JSON.stringify({ version: 1, indicators: [{ id: 5, indicatorId: "sma", params: { period: "x" }, visible: "yes" }], drawings: [] })],
  ] as const) {
    test(`ignores ${name} without crashing`, async ({ page }) => {
      const problems = watchConsole(page);
      await page.addInitScript((raw) => {
        localStorage.setItem("chart-layout:v1:btc-usdt:1m", raw);
      }, value);
      await openTerminal(page);
      expect(await paneCount(page)).toBe(1);
      await expect(page.getByRole("button", { name: /^Indicators/ })).toBeVisible();
      // Still usable: adding replaces the bad entry with a valid one.
      await addIndicator(page, "Relative Strength Index");
      await expect.poll(async () => (await layoutFor(page, "btc-usdt", "1m"))?.indicators.length).toBe(1);
      expect(problems).toEqual([]);
    });
  }

  test("works with storage unavailable", async ({ page }) => {
    const problems = watchConsole(page);
    await page.addInitScript(() => {
      Object.defineProperty(window, "localStorage", {
        get() {
          throw new DOMException("The operation is insecure.", "SecurityError");
        },
      });
    });
    await openTerminal(page);
    await addIndicator(page, "Relative Strength Index");
    await expect.poll(() => paneCount(page)).toBe(2);
    await pickTool(page, "Horizontal line");
    await clickPlot(page, 0.5, 0.5);
    expect(await findDrawing(page, "column", 0.3)).not.toBeNull();
    expect(problems).toEqual([]);
  });

  test("works when storage is full", async ({ page }) => {
    const problems = watchConsole(page);
    await page.addInitScript(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key: string, value: string) {
        if (key.startsWith("chart-layout:")) throw new DOMException("Quota exceeded", "QuotaExceededError");
        return setItem.call(this, key, value);
      };
    });
    await openTerminal(page);
    await addIndicator(page, "MACD");
    await expect.poll(() => paneCount(page)).toBe(2);
    await pickTool(page, "Horizontal line");
    await clickPlot(page, 0.5, 0.5);
    expect(await findDrawing(page, "column", 0.3)).not.toBeNull();
    expect(await storedLayouts(page)).toEqual({});
    expect(problems).toEqual([]);
  });
});
