import { expect, type Page } from "@playwright/test";

/** Console noise that isn't this feature's: the signed-out session check answers 401 by design. */
const ignoredConsole = [/status of 401/];

/** Collects console errors/warnings and uncaught exceptions for the whole test. */
export function watchConsole(page: Page) {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() !== "error" && message.type() !== "warning") return;
    const text = `${message.type()}: ${message.text()}`;
    if (!ignoredConsole.some((pattern) => pattern.test(text))) problems.push(text);
  });
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
  return problems;
}

export async function openTerminal(page: Page, query = "view=advanced") {
  await page.goto(`/trade?${query}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("chart-legend")).toBeVisible({ timeout: 30_000 });
}

export const chart = (page: Page) => page.locator('[aria-roledescription="chart"]');
export const drawingBar = (page: Page) => page.getByRole("toolbar", { name: "Drawing" });

/** Panes the chart engine has laid out: a table row per pane, one per separator between them, and the time axis. */
export async function paneCount(page: Page) {
  return (await chart(page).locator("table > tr, table > tbody > tr").count()) / 2;
}

/** Plot area (excludes the right price axis and bottom time axis) of the price pane. */
export async function plotBox(page: Page) {
  const cell = chart(page).locator("table tr").first().locator("td").nth(1);
  const box = await cell.boundingBox();
  if (!box) throw new Error("Chart has no layout");
  return box;
}

export async function storedLayouts(page: Page) {
  return page.evaluate(() =>
    Object.fromEntries(
      Object.keys(localStorage)
        .filter((key) => key.startsWith("chart-layout:"))
        .map((key) => [key, JSON.parse(localStorage.getItem(key)!)]),
    ),
  );
}

export async function layoutFor(page: Page, assetId: string, timeframeId: string) {
  const layouts = await storedLayouts(page);
  const key = Object.keys(layouts).find((entry) => entry.endsWith(`:${assetId}:${timeframeId}`));
  return key ? (layouts[key] as { indicators: Array<{ indicatorId: string; visible: boolean; params: Record<string, number> }>; drawings: Array<{ tool: string; anchors: Array<{ time: number; price: number }> }> }) : null;
}

export async function openIndicators(page: Page) {
  const toolbarButton = page.getByRole("button", { name: /^Indicators/ });
  if (await toolbarButton.first().isVisible()) await toolbarButton.first().click();
  else {
    // Phones: indicators live in the chart sheet.
    await page.getByRole("button", { name: /change chart type/ }).click();
    await page.getByRole("dialog", { name: "Chart" }).getByRole("button", { name: /^Indicators/ }).click();
  }
  const sheet = page.getByRole("dialog", { name: /Indicators|Edit/ });
  await expect(sheet).toBeVisible();
  return sheet;
}

export async function closeSheet(page: Page) {
  await page.getByRole("dialog").filter({ visible: true }).getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("dialog").filter({ visible: true })).toHaveCount(0);
}

export async function addIndicator(page: Page, name: string) {
  const sheet = await openIndicators(page);
  await sheet.getByRole("button", { name: `Add ${name}` }).click();
  await closeSheet(page);
}

export async function pickTool(page: Page, label: string) {
  const toolbarButton = page.getByRole("button", { name: "Drawing tools" });
  if (await toolbarButton.first().isVisible()) await toolbarButton.first().click();
  else {
    await page.getByRole("button", { name: /change chart type/ }).click();
    await page.getByRole("dialog", { name: "Chart" }).getByRole("button", { name: "Drawing tools" }).click();
  }
  await page.getByRole("dialog", { name: "Drawing tools" }).getByRole("button", { name: label, exact: true }).click();
  await expect(drawingBar(page)).toContainText(label);
}

/** Clicks at fractions of the plot area; recomputed each time because the drawing bar shifts the chart. */
export async function clickPlot(page: Page, fx: number, fy: number) {
  const box = await plotBox(page);
  await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
}

/**
 * Finds a rendered drawing by clicking down a column (or along a row) of the plot until one gets selected.
 * Proves the drawing is actually drawn and hit-testable where the chart now puts it. Returns the hit fraction.
 */
export async function findDrawing(page: Page, along: "column" | "row", at = 0.5): Promise<number | null> {
  if (await drawingBar(page).isVisible()) {
    await chart(page).focus();
    await page.keyboard.press("Escape");
    await expect(drawingBar(page)).toBeHidden();
  }
  const box = await plotBox(page);
  const span = along === "column" ? box.height : box.width;
  // Mouse hit tolerance is 7px either side, so 10px steps cannot step over a line.
  for (let offset = 12; offset < span - 6; offset += 10) {
    const x = along === "column" ? box.x + box.width * at : box.x + offset;
    const y = along === "column" ? box.y + offset : box.y + box.height * at;
    await page.mouse.click(x, y);
    if (await drawingBar(page).isVisible()) return offset / span;
  }
  return null;
}
