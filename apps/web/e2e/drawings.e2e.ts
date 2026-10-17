import { expect, test } from "./fixtures";
import { chart, clickPlot, drawingBar, findDrawing, layoutFor, openTerminal, pickTool, plotBox, watchConsole } from "./helpers";

const drawings = async (page: Parameters<typeof layoutFor>[0]) => (await layoutFor(page, "btc-usdt", "1m"))?.drawings ?? [];

test.describe("drawings", () => {
  test("creates all five tools by tapping", async ({ page }) => {
    const problems = watchConsole(page);
    await openTerminal(page);
    const tools: Array<[label: string, id: string, taps: Array<[number, number]>]> = [
      ["Trend line", "trend-line", [[0.2, 0.3], [0.45, 0.6]]],
      ["Ray", "ray", [[0.3, 0.7], [0.4, 0.6]]],
      ["Horizontal line", "horizontal-line", [[0.5, 0.5]]],
      ["Vertical line", "vertical-line", [[0.6, 0.5]]],
      ["Rectangle", "rectangle", [[0.65, 0.3], [0.8, 0.45]]],
    ];
    for (const [label, id, taps] of tools) {
      await pickTool(page, label);
      for (const [fx, fy] of taps) await clickPlot(page, fx, fy);
      // A placed drawing is selected and drawing mode ends.
      await expect(drawingBar(page)).toContainText("Drawing selected");
      await expect.poll(async () => (await drawings(page)).at(-1)?.tool).toBe(id);
    }
    const saved = await drawings(page);
    expect(saved.map((drawing) => drawing.anchors.length)).toEqual([2, 2, 1, 1, 2]);
    expect(problems).toEqual([]);
  });

  test("press-drag-release also creates a two-point drawing", async ({ page }) => {
    await openTerminal(page);
    await pickTool(page, "Rectangle");
    const box = await plotBox(page);
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.6, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await drawings(page)).length).toBe(1);
  });

  test("select, move, reshape and delete", async ({ page }) => {
    await openTerminal(page);
    // Horizontal line: select it, drag it down, check it is now found lower.
    await pickTool(page, "Horizontal line");
    await clickPlot(page, 0.5, 0.4);
    await expect.poll(async () => (await drawings(page)).length).toBe(1);
    const before = (await drawings(page))[0]!.anchors[0]!.price;
    const foundAt = await findDrawing(page, "column", 0.3);
    expect(foundAt).not.toBeNull();
    let box = await plotBox(page);
    const x = box.x + box.width * 0.3;
    const y = box.y + box.height * foundAt!;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 60, { steps: 10 });
    await page.mouse.up();
    await expect.poll(async () => (await drawings(page))[0]!.anchors[0]!.price).toBeLessThan(before);

    // Trend line: drag its end handle to reshape it.
    await page.keyboard.press("Delete");
    await expect.poll(async () => (await drawings(page)).length).toBe(0);
    await expect(drawingBar(page)).toBeHidden();
    await pickTool(page, "Trend line");
    await clickPlot(page, 0.2, 0.3);
    await clickPlot(page, 0.6, 0.3);
    await expect(drawingBar(page)).toContainText("Drawing selected");
    const original = (await drawings(page))[0]!.anchors;
    // Selected: the bar is up, so the layout is stable while dragging the end handle.
    box = await plotBox(page);
    const end = box.x + box.width * 0.6;
    const endY = box.y + box.height * 0.3;
    await page.mouse.move(end, endY);
    await page.mouse.down();
    await page.mouse.move(end, endY + 80, { steps: 10 });
    await page.mouse.up();
    await expect.poll(async () => (await drawings(page))[0]!.anchors[1]!.price).toBeLessThan(original[1]!.price);
    const reshaped = (await drawings(page))[0]!.anchors;
    expect(reshaped[0]).toEqual(original[0]);

    // Delete button on the bar.
    await drawingBar(page).getByRole("button", { name: "Delete" }).click();
    await expect.poll(async () => (await drawings(page)).length).toBe(0);
  });

  test("keyboard: Escape, Delete, Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y", async ({ page }) => {
    await openTerminal(page);
    // Escape leaves drawing mode without placing anything.
    await pickTool(page, "Trend line");
    await chart(page).focus();
    await page.keyboard.press("Escape");
    await expect(drawingBar(page)).toBeHidden();
    expect(await drawings(page)).toHaveLength(0);

    await pickTool(page, "Horizontal line");
    await clickPlot(page, 0.5, 0.5);
    await pickTool(page, "Vertical line");
    await clickPlot(page, 0.4, 0.5);
    await expect.poll(async () => (await drawings(page)).length).toBe(2);
    await chart(page).focus();
    // Escape deselects.
    await page.keyboard.press("Escape");
    await expect(drawingBar(page)).toBeHidden();

    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await drawings(page)).length).toBe(1);
    await page.keyboard.press("Control+Shift+z");
    await expect.poll(async () => (await drawings(page)).length).toBe(2);
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await drawings(page)).length).toBe(0);
    await page.keyboard.press("Control+y");
    await expect.poll(async () => (await drawings(page)).length).toBe(1);

    // Delete key removes the selected drawing; Backspace too.
    expect(await findDrawing(page, "column", 0.3)).not.toBeNull();
    await page.keyboard.press("Delete");
    await expect.poll(async () => (await drawings(page)).length).toBe(0);
    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await drawings(page)).length).toBe(1);
    expect(await findDrawing(page, "column", 0.3)).not.toBeNull();
    await page.keyboard.press("Backspace");
    await expect.poll(async () => (await drawings(page)).length).toBe(0);
  });

  test("undo/redo buttons and clear with confirmation", async ({ page }) => {
    await openTerminal(page);
    for (const fy of [0.3, 0.5, 0.7]) {
      await pickTool(page, "Horizontal line");
      await clickPlot(page, 0.5, fy);
    }
    await expect.poll(async () => (await drawings(page)).length).toBe(3);

    await drawingBar(page).getByRole("button", { name: "Undo" }).click();
    await expect.poll(async () => (await drawings(page)).length).toBe(2);

    await page.getByRole("button", { name: "Drawing tools" }).click();
    const sheet = page.getByRole("dialog", { name: "Drawing tools" });
    await sheet.getByRole("button", { name: "Redo" }).click();
    await expect.poll(async () => (await drawings(page)).length).toBe(3);
    await sheet.getByRole("button", { name: "Clear all drawings" }).click();
    const confirm = page.getByRole("dialog", { name: "Clear all drawings?" });
    await expect(confirm).toContainText("This removes 3 drawings");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toBeHidden();
    expect(await drawings(page)).toHaveLength(3);

    // Observed: closing the confirmation returns to the chart, not to the tools sheet.
    await page.getByRole("button", { name: "Drawing tools" }).click();
    await sheet.getByRole("button", { name: "Clear all drawings" }).click();
    await confirm.getByRole("button", { name: "Clear drawings" }).click();
    await expect.poll(async () => (await drawings(page)).length).toBe(0);
    await page.getByRole("button", { name: "Drawing tools" }).click();
    await expect(sheet.getByRole("button", { name: "Clear all drawings" })).toBeDisabled();
    await sheet.getByRole("button", { name: "Undo" }).click();
    await expect.poll(async () => (await drawings(page)).length).toBe(3);
    await expect(sheet.getByRole("button", { name: "Clear all drawings" })).toBeEnabled();
  });

  test("drawings survive zoom, pan, resize, theme change and reload", async ({ page }) => {
    const problems = watchConsole(page);
    await openTerminal(page);
    await pickTool(page, "Horizontal line");
    await clickPlot(page, 0.5, 0.5);
    await pickTool(page, "Rectangle");
    await clickPlot(page, 0.3, 0.3);
    await clickPlot(page, 0.45, 0.45);
    await expect.poll(async () => (await drawings(page)).length).toBe(2);
    const saved = await drawings(page);

    const stillThere = async (step: string) => {
      expect(await drawings(page), step).toEqual(saved);
      expect(await findDrawing(page, "column", 0.75), `${step}: horizontal line drawn and selectable`).not.toBeNull();
    };

    await chart(page).focus();
    for (const key of ["+", "+", "-", "ArrowLeft", "ArrowLeft", "ArrowRight"]) await page.keyboard.press(key);
    const box = await plotBox(page);
    await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.9);
    await page.mouse.wheel(0, -300);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.9, { steps: 6 });
    await page.mouse.up();
    await stillThere("zoom and pan");

    await page.setViewportSize({ width: 800, height: 700 });
    await stillThere("resize narrow");
    await page.setViewportSize({ width: 1280, height: 720 });
    await stillThere("resize back");

    await page.evaluate(() => localStorage.setItem("theme", "light"));
    await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
    await stillThere("light theme");
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("chart-legend")).toBeVisible({ timeout: 30_000 });
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("light");
    await stillThere("reload");
    expect(problems).toEqual([]);
  });
});
