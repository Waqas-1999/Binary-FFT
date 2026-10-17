import { expect, test } from "./fixtures";
import { addIndicator, closeSheet, layoutFor, openIndicators, openTerminal, paneCount, pickTool, plotBox, watchConsole } from "./helpers";
import type { Locator, Page } from "@playwright/test";

const viewports = [
  { name: "phone-320", width: 320, height: 568, touch: true },
  { name: "phone-360", width: 360, height: 740, touch: true },
  { name: "phone-360-short", width: 360, height: 640, touch: true },
  { name: "phone-390", width: 390, height: 844, touch: true },
  { name: "phone-430", width: 430, height: 932, touch: true },
  { name: "tablet-portrait-768", width: 768, height: 1024, touch: true },
  { name: "tablet-landscape-1024", width: 1024, height: 768, touch: true },
  { name: "desktop-1280-short", width: 1280, height: 720, touch: false },
  { name: "desktop-1280", width: 1280, height: 800, touch: false },
  { name: "desktop-1440", width: 1440, height: 900, touch: false },
] as const;

const shots = process.env.E2E_SCREENSHOTS;

async function horizontalOverflow(page: Page) {
  // clientWidth, not innerWidth: mobile browsers widen the layout viewport (and innerWidth) to fit overflow.
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

/** Reachable: rendered, at least partly on screen horizontally once scrolled to, and not covered at its centre. */
async function expectReachable(page: Page, locator: Locator, name: string) {
  await expect(locator, name).toBeVisible();
  // Centre it, as a person would scroll; fixed bars (header, bottom nav) may cover the very edges.
  await locator.evaluate((element) => element.scrollIntoView({ block: "center", inline: "nearest" }));
  const box = (await locator.boundingBox())!;
  const width = page.viewportSize()!.width;
  expect(box.x, `${name} left edge`).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width, `${name} right edge`).toBeLessThanOrEqual(width + 1);
  const covered = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return top !== null && !element.contains(top) && !top.contains(element) ? (top.outerHTML.slice(0, 120) ?? "") : null;
  });
  expect(covered, `${name} covered by`).toBeNull();
  return box;
}

for (const viewport of viewports) {
  for (const theme of ["dark", "light"] as const) {
    test.describe(`${viewport.name} ${theme}`, () => {
      test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch, isMobile: viewport.touch && viewport.width < 1024 });

      test(`${viewport.width}x${viewport.height} ${theme}`, async ({ page }) => {
        const problems = watchConsole(page);
        await page.addInitScript((value) => {
          localStorage.setItem("theme", value);
          (window as unknown as { __cls: number }).__cls = 0;
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries() as Array<PerformanceEntry & { value: number; hadRecentInput: boolean }>) {
              if (!entry.hadRecentInput) (window as unknown as { __cls: number }).__cls += entry.value;
            }
          }).observe({ type: "layout-shift", buffered: true });
        }, theme);
        await openTerminal(page);
        expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
        expect(await horizontalOverflow(page), "horizontal overflow on load").toBeLessThanOrEqual(0);

        // Essential controls.
        await expectReachable(page, page.getByRole("button", { name: /^Market:/ }), "market selector");
        await expectReachable(page, page.getByRole("group", { name: "Terminal view" }), "Simple/Advanced");
        await expectReachable(page, page.getByRole("button", { name: /change chart type/ }), "chart type");
        await expectReachable(page, page.getByRole("button", { name: "Reset chart view" }), "reset view");
        await expectReachable(page, page.getByRole("button", { name: "Full screen chart" }), "full screen");
        await expectReachable(page, page.getByRole("group", { name: "Chart interval" }), "interval");
        const chartBox = await plotBox(page);
        await expectReachable(page, page.getByRole("group", { name: "How long?" }), "duration");
        await expectReachable(page, page.getByRole("textbox", { name: "How much?" }), "amount");
        await expectReachable(page, page.getByRole("button", { name: "UP" }), "UP");
        await expectReachable(page, page.getByRole("button", { name: "DOWN" }), "DOWN");
        await expectReachable(page, page.getByTestId("expiry-preview"), "expiry preview");
        await expectReachable(page, page.getByText("Demo data", { exact: true }), "demo badge");
        if (viewport.width < 768) await expectReachable(page, page.getByRole("navigation").last(), "bottom navigation");
        // The interval strip scrolls sideways on narrow screens; every option must be reachable inside it.
        const lastInterval = page.getByRole("group", { name: "Chart interval" }).getByText("1W", { exact: true });
        await lastInterval.scrollIntoViewIfNeeded();
        await expectReachable(page, lastInterval, "last interval option");

        // Readable chart: a usable plot area.
        // At 320px the page padding and price axis leave about two thirds of the width; 200px is the floor.
        expect(chartBox.width, "plot width").toBeGreaterThanOrEqual(Math.min(240, 200 + (viewport.width - 320)));
        // The chart section bottoms out at 17rem by design; on a 568px-tall phone that leaves a ~170px plot.
        expect(chartBox.height, "plot height").toBeGreaterThanOrEqual(viewport.width < 1024 ? (viewport.height < 600 ? 160 : 180) : 250);

        // Indicator sheet fits and works; panes resize.
        const section = page.getByRole("region", { name: "Chart" });
        const before = (await section.boundingBox())!.height;
        const sheet = await openIndicators(page);
        const sheetBox = (await sheet.boundingBox())!;
        expect(sheetBox.x).toBeGreaterThanOrEqual(-1);
        expect(sheetBox.x + sheetBox.width).toBeLessThanOrEqual(viewport.width + 1);
        expect(sheetBox.y).toBeGreaterThanOrEqual(-1);
        await expectReachable(page, sheet.getByRole("button", { name: "Close" }), "sheet close");
        await expectReachable(page, sheet.getByRole("button", { name: "Add Volume" }), "add volume (bottom of list)");
        await closeSheet(page);
        await addIndicator(page, "Relative Strength Index");
        await addIndicator(page, "Volume");
        await expect.poll(() => paneCount(page)).toBe(3);
        const after = (await section.boundingBox())!.height;
        if (viewport.width < 1024) expect(after - before, "stacked layouts grow per pane").toBeGreaterThan(150);
        else expect(after, "side-by-side layouts keep the height").toBeCloseTo(before, -1);
        const panes = await page.locator('[aria-roledescription="chart"] table tr td:nth-child(2)').evaluateAll((cells) =>
          cells.map((cell) => Math.round(cell.getBoundingClientRect().height)).filter((height) => height > 0),
        );
        // Price pane, separators excluded: price pane stays the largest and indicator panes are visible.
        const sized = panes.filter((height) => height > 5);
        expect(sized[0], "price pane is largest").toBe(Math.max(...sized));
        expect(Math.min(...sized.slice(0, 3)), "smallest pane").toBeGreaterThanOrEqual(30);

        // Drawing with touch or mouse.
        await pickTool(page, "Horizontal line");
        await expectReachable(page, page.getByRole("toolbar", { name: "Drawing" }), "drawing bar");
        const box = await plotBox(page);
        const point = { x: box.x + box.width * 0.5, y: box.y + box.height * 0.5 };
        if (viewport.touch) await page.touchscreen.tap(point.x, point.y);
        else await page.mouse.click(point.x, point.y);
        await expect.poll(async () => (await layoutFor(page, "btc-usdt", "1m"))?.drawings.length).toBe(1);
        const bar = page.getByRole("toolbar", { name: "Drawing" });
        await expect(bar).toContainText("Drawing selected");
        for (const name of ["Undo", "Redo", "Delete", "Done"]) await expectReachable(page, bar.getByRole("button", { name }), `bar ${name}`);
        expect(await horizontalOverflow(page), "horizontal overflow after interactions").toBeLessThanOrEqual(0);

        // Full screen overlay keeps controls reachable.
        await page.getByRole("button", { name: "Full screen chart" }).click();
        await expectReachable(page, page.getByRole("button", { name: "Exit full screen" }), "exit full screen");
        await page.getByRole("button", { name: "Exit full screen" }).click();
        await expect(page.getByRole("button", { name: "Full screen chart" })).toBeVisible();

        const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls);
        test.info().annotations.push({ type: "metrics", description: JSON.stringify({ cls: Number(cls.toFixed(4)), plot: [Math.round(chartBox.width), Math.round(chartBox.height)], chartSection: [Math.round(before), Math.round(after)], panes: sized }) });
        if (shots) await page.screenshot({ path: `${shots}/${viewport.name}-${theme}.png`, fullPage: true });
        expect(cls, "cumulative layout shift").toBeLessThan(0.1);
        expect(problems).toEqual([]);
      });
    });
  }
}
