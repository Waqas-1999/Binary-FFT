import { expect, test } from "./fixtures";
import { addIndicator, chart, closeSheet, layoutFor, openIndicators, openTerminal, paneCount, watchConsole } from "./helpers";

test.describe("indicators", () => {
  test("adds all six, with separate panes for RSI, MACD and volume", async ({ page }) => {
    const problems = watchConsole(page);
    await openTerminal(page);
    expect(await paneCount(page)).toBe(1);

    for (const [name, panes] of [
      ["Simple moving average", 1],
      ["Exponential moving average", 1],
      ["Bollinger Bands", 1],
      ["Relative Strength Index", 2],
      ["MACD", 3],
      ["Volume", 4],
    ] as const) {
      await addIndicator(page, name);
      await expect.poll(() => paneCount(page), { message: `${name} panes` }).toBe(panes);
    }
    const saved = await layoutFor(page, "btc-usdt", "1m");
    expect(saved?.indicators.map((instance) => instance.indicatorId).sort()).toEqual(["bollinger", "ema", "macd", "rsi", "sma", "volume"]);
    await expect(page.getByRole("button", { name: /^Indicators/ }).first()).toContainText("6");
    expect(problems).toEqual([]);
  });

  test("volume once only; SMA many times", async ({ page }) => {
    await openTerminal(page);
    await addIndicator(page, "Volume");
    const sheet = await openIndicators(page);
    await expect(sheet.getByRole("button", { name: "Add Volume" })).toBeDisabled();
    await sheet.getByRole("button", { name: "Add Simple moving average" }).click();
    await sheet.getByRole("button", { name: "Add Simple moving average" }).click();
    await sheet.getByRole("button", { name: "Add Simple moving average" }).click();
    await expect(sheet.getByRole("button", { name: /^Remove SMA/ })).toHaveCount(3);
    await expect(sheet.getByRole("button", { name: /^Remove Vol$/ })).toHaveCount(1);
    await closeSheet(page);
    expect((await layoutFor(page, "btc-usdt", "1m"))?.indicators.filter((i) => i.indicatorId === "volume")).toHaveLength(1);
  });

  test("edit settings, invalid input, restore defaults", async ({ page }) => {
    await openTerminal(page);
    await addIndicator(page, "Relative Strength Index");
    let sheet = await openIndicators(page);
    await sheet.getByRole("button", { name: "Edit RSI 14" }).click();
    sheet = page.getByRole("dialog", { name: "Edit RSI 14" });
    const period = sheet.getByRole("textbox", { name: "Period" });
    const save = sheet.getByRole("button", { name: "Save" });

    for (const [value, error] of [
      ["0", /^Use 2 to 100$/],
      ["9999", /^Use 2 to 100$/],
      ["2.5", /whole number/],
      ["", /Enter a number/],
    ] as const) {
      await period.fill(value);
      await expect(sheet.getByText(error)).toBeVisible();
      await expect(save).toBeDisabled();
    }
    await sheet.getByRole("button", { name: "Restore defaults" }).click();
    await expect(period).toHaveValue("14");
    await period.fill("21");
    await save.click();
    sheet = page.getByRole("dialog", { name: "Indicators" });
    await expect(sheet.getByText("RSI 21")).toBeVisible();
    expect((await layoutFor(page, "btc-usdt", "1m"))?.indicators[0]?.params).toEqual({ period: 21 });

    // MACD's cross-field rule (fast must be below slow).
    await sheet.getByRole("button", { name: "Add MACD" }).click();
    await sheet.getByRole("button", { name: /^Edit MACD/ }).click();
    const macd = page.getByRole("dialog", { name: /^Edit MACD/ });
    await macd.getByLabel("Fast period", { exact: true }).fill("30");
    await macd.getByLabel("Slow period", { exact: true }).fill("10");
    await expect(macd.getByRole("button", { name: "Save" })).toBeDisabled();
    await expect(macd.getByRole("alert")).toBeVisible();
    await macd.getByRole("button", { name: "Back" }).click();
    await expect(page.getByRole("dialog", { name: "Indicators" })).toBeVisible();
  });

  test("show, hide and remove; chart height follows panes on phones", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openTerminal(page);
    const section = page.getByRole("region", { name: "Chart" });
    const base = (await section.boundingBox())!.height;

    await addIndicator(page, "Relative Strength Index");
    await addIndicator(page, "MACD");
    await expect.poll(() => paneCount(page)).toBe(3);
    await expect.poll(async () => (await section.boundingBox())!.height).toBeCloseTo(base + 2 * 96, -1);

    const sheet = await openIndicators(page);
    await sheet.getByRole("button", { name: "Hide RSI 14" }).click();
    await expect(sheet.getByText("· hidden")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Show RSI 14" })).toHaveAttribute("aria-pressed", "true");
    await closeSheet(page);
    await expect.poll(() => paneCount(page)).toBe(2);
    await expect.poll(async () => (await section.boundingBox())!.height).toBeCloseTo(base + 96, -1);
    expect((await layoutFor(page, "btc-usdt", "1m"))?.indicators.find((i) => i.indicatorId === "rsi")?.visible).toBe(false);

    await openIndicators(page);
    await page.getByRole("button", { name: "Show RSI 14" }).click();
    await page.getByRole("button", { name: /^Remove MACD/ }).click();
    await closeSheet(page);
    await expect.poll(() => paneCount(page)).toBe(2);
    await expect.poll(async () => (await section.boundingBox())!.height).toBeCloseTo(base + 96, -1);
    await openIndicators(page);
    await page.getByRole("button", { name: "Remove RSI 14" }).click();
    await closeSheet(page);
    await expect.poll(() => paneCount(page)).toBe(1);
    await expect.poll(async () => (await section.boundingBox())!.height).toBeCloseTo(base, -1);
    // An empty layout removes its storage entry.
    expect(await layoutFor(page, "btc-usdt", "1m")).toBeNull();
    await expect(chart(page)).toBeVisible();
  });
});
