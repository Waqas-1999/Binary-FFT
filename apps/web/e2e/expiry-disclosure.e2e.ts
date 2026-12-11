import { expect, test } from "./fixtures";
import { openTerminal, watchConsole } from "./helpers";

const disclosure = "Preview only · Based on your device clock";

for (const viewport of [
  { name: "phone-320", width: 320, height: 568, touch: true },
  { name: "desktop-1280", width: 1280, height: 800, touch: false },
]) {
  test.describe(viewport.name, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch, isMobile: viewport.touch });

    for (const mode of ["simple", "advanced"] as const) {
      test(`device-clock disclosure in ${mode} mode`, async ({ page }) => {
        const problems = watchConsole(page);
        await openTerminal(page, mode === "advanced" ? "view=advanced" : "");
        const note = page.getByTestId("expiry-disclosure");
        await expect(note).toHaveText(disclosure);
        await note.evaluate((element) => element.scrollIntoView({ block: "center" }));
        await expect(note).toBeInViewport();
        // Sits with the countdown, inside the viewport, and adds no sideways scroll.
        await expect(page.getByTestId("expiry-preview")).toContainText(disclosure);
        const box = (await note.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
        expect(problems).toEqual([]);
      });
    }
  });
}
