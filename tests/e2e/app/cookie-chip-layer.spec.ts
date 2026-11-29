import { test, expect } from "../support/fixtures";

/**
 * QA R5: the collapsed cookie-preferences chip was drawn above sheets and dialogs (z-[70]) and covered the Companion
 * intro sheet's Skip button on phone widths (iPhone 11, 414 pt). The chip now sits below the sheet layer.
 */
test.describe("cookie chip layering (R5)", () => {
  test.use({
    cookieConsent: false,
    companionIntroSeen: false,
    viewport: { width: 414, height: 896 },
    isMobile: true,
    hasTouch: true,
  });

  test("the collapsed cookie chip never covers the Companion intro sheet", async ({
    authedPage: page,
  }) => {
    await page.goto("/companion");
    const skip = page.getByRole("button", { name: "Skip", exact: true });
    await expect(skip).toBeVisible();
    // The banner collapses to its chip after 6s without interaction.
    const chip = page.getByRole("button", { name: "Cookie preferences" });
    await expect(chip).toBeVisible({ timeout: 15_000 });
    const [s, c] = [await skip.boundingBox(), await chip.boundingBox()];
    expect(s && c).toBeTruthy();
    const x1 = Math.max(s!.x, c!.x);
    const y1 = Math.max(s!.y, c!.y);
    const x2 = Math.min(s!.x + s!.width, c!.x + c!.width);
    const y2 = Math.min(s!.y + s!.height, c!.y + c!.height);
    if (x2 > x1 && y2 > y1) {
      // Where they overlap, the sheet's Skip button must be on top.
      const onTop = await page.evaluate(
        ({ x, y }) => {
          const el = document.elementFromPoint(x, y);
          return el?.closest("button")?.textContent?.trim() ?? null;
        },
        { x: (x1 + x2) / 2, y: (y1 + y2) / 2 },
      );
      expect(onTop).toBe("Skip");
    }
    await skip.click({ trial: true, timeout: 5_000 });
  });
});
