import { test, expect } from "../support/fixtures";

/**
 * Onboarding opens from the user's REAL prefs only (Onboarding.tsx). It used to open from the query's initialData
 * (onboarded: false) for every returning user until the fetch landed, covering the app and swallowing taps on the
 * bottom navigation (WebKit iPhone 15 Pro Max: "bottom navigation reaches the main tabs").
 */
test.describe("onboarding gate", () => {
  test.describe("a user who has not onboarded", () => {
    test.use({ seedTables: { user_prefs: [{ onboarded_at: null }] } });

    test("sees onboarding once their prefs load", async ({ authedPage: page }) => {
      await page.goto("/dashboard");
      await expect(
        page.getByRole("heading", { name: "Sleep like the sun never moved." }),
      ).toBeVisible();
    });
  });

  test("a returning user never sees onboarding flash while the app starts", async ({
    authedPage: page,
  }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __onboardingSeen?: boolean };
      new MutationObserver(() => {
        if (
          [...document.querySelectorAll("h2")].some((h) =>
            h.textContent?.includes("Sleep like the sun never moved."),
          )
        )
          w.__onboardingSeen = true;
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    await page.goto("/dashboard");
    await expect(page.locator("h1, h2").first()).toBeVisible();
    // Long enough for prefs to load and any wrongly opened overlay to have rendered.
    await page.waitForLoadState("networkidle");
    expect(
      await page.evaluate(
        () => (window as unknown as { __onboardingSeen?: boolean }).__onboardingSeen ?? false,
      ),
    ).toBe(false);
  });

  test("a failed prefs read never sends a returning user through onboarding", async ({
    authedPage: page,
  }) => {
    let failedReads = 0;
    await page.route("**/rest/v1/user_prefs*", (route) => {
      if (route.request().method() !== "GET") return route.continue();
      failedReads += 1;
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: '{"message":"unavailable"}',
      });
    });
    await page.goto("/dashboard");
    await expect(page.locator("h1, h2").first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(
      page.getByRole("heading", { name: "Sleep like the sun never moved." }),
    ).toHaveCount(0);
  });
});
