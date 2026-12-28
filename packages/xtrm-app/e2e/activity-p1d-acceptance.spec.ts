import { expect, test, type Page } from "@playwright/test";
import { capture } from "./scale-capture.ts";
import { shotPath } from "./shots.ts";

// XTRM-1371 (Global Activity P1-D): the acceptance capture matrix and the
// keyboard/focus/accessible-name/non-color-cue checks in both themes.
// Regenerate the committed set with:
//   XTRM_SCREENSHOTS_DIR=docs npx playwright test e2e/activity-p1d-acceptance.spec.ts

const CAPTURES = "activity-p1d-captures";
const THEMES = ["light", "dark"] as const;

async function setTheme(page: Page, theme: (typeof THEMES)[number]) {
  await page.addInitScript((value) => localStorage.setItem("xtrm.console.theme.v1", value), theme);
}

async function waitForFeed(page: Page) {
  const feed = page.getByRole("list", { name: /activity feed/i });
  await expect(feed).toBeVisible();
  await expect(feed.locator("> li[data-activity-row-id]").first()).toBeVisible();
  await page.waitForTimeout(150);
  return feed;
}

async function closeInspector(page: Page) {
  if (await page.getByTestId("inspector-drawer").isVisible()) {
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("inspector-drawer")).toBeHidden();
  }
}

for (const theme of THEMES) {
  test(`P1-D capture matrix (${theme})`, async ({ page }, testInfo) => {
    await setTheme(page, theme);
    await page.setViewportSize({ width: 1440, height: 900 });

    for (const width of [1440, 1000] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/activity?time=all");
      await waitForFeed(page);
      const closed = shotPath(testInfo, CAPTURES, `global-${width}-${theme}-closed.png`);
      await page.screenshot({ path: closed });
      await capture(page, closed);

      const target = page.locator("li[data-activity-row-id] [data-testid='activity-target'] button").first();
      await expect(target).toBeVisible();
      await target.click();
      await expect(page.getByTestId("inspector-drawer")).toBeVisible();
      await page.waitForTimeout(250);
      const open = shotPath(testInfo, CAPTURES, `global-${width}-${theme}-inspector.png`);
      await page.screenshot({ path: open });
      await capture(page, open);
      await closeInspector(page);
    }

    for (const width of [700, 480] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/activity?time=all");
      await waitForFeed(page);
      const narrow = shotPath(testInfo, CAPTURES, `global-${width}-${theme}-closed.png`);
      await page.screenshot({ path: narrow });
      await capture(page, narrow);
    }
  });

  test(`repository Activity after capture (${theme})`, async ({ page }, testInfo) => {
    await setTheme(page, theme);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/rep/xtrm-dev/xtrm/code/activity?time=all");
    await waitForFeed(page);
    const path = shotPath(testInfo, CAPTURES, `repo-1440-${theme}-after.png`);
    await page.screenshot({ path });
    await capture(page, path);
  });

  test(`keyboard, focus and accessible names (${theme})`, async ({ page }) => {
    await setTheme(page, theme);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/activity?time=all");
    const feed = await waitForFeed(page);

    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
    await expect(page.getByRole("heading", { name: "Global activity" })).toBeVisible();
    await expect(page.getByRole("tablist", { name: "Activity source" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Organizations filter" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Repositories filter" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Event types filter" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Time filter: All available" })).toBeVisible();

    const firstRow = feed.locator("> li[data-activity-row-id]").first();
    await expect(firstRow.locator("time")).toHaveAttribute("aria-label", /^\d{2}:\d{2}:\d{2} local time, .+ UTC$/);
    await expect(firstRow.getByTestId("activity-repo")).toHaveAttribute("aria-label", /^Repository [^/]+\/.+$/);
    await expect(firstRow.getByTestId("activity-target").locator("button")).toHaveAttribute(
      "aria-label",
      /^(Issue|Pull request|GitHub issue) /,
    );
    const separator = page.getByTestId("activity-day-separator").first();
    await expect(separator).toHaveAttribute("aria-label", /.+/);

    // Non-colour cue: every visible row states its kind as text, and the
    // actions are named even while the hover/focus affordance is hidden.
    const visibleKinds = await feed.locator("> li[data-activity-row-id] [data-testid='activity-kind']").allTextContents();
    expect(visibleKinds.length).toBeGreaterThan(0);
    expect(visibleKinds.every((label) => label.trim().length > 0)).toBe(true);
    const namedActions = await feed
      .locator("> li[data-activity-row-id] [data-testid='activity-row-actions'] button")
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label") ?? ""));
    expect(namedActions.length).toBeGreaterThan(0);
    expect(namedActions.every((label) => label.length > 0)).toBe(true);
    const actor = firstRow.getByTestId("activity-actor");
    if ((await actor.count()) > 0) await expect(actor).toHaveAttribute("aria-label", /^Actor /);

    // Keyboard: filter popover opens and returns focus on Escape; tabs move with arrows.
    const orgTrigger = page.getByRole("button", { name: "Organizations filter" });
    await orgTrigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "Organizations options" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Organizations options" })).toBeHidden();
    await expect(orgTrigger).toBeFocused();

    const tabs = page.getByRole("tablist", { name: "Activity source" });
    await tabs.getByRole("tab", { name: /^All/ }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(tabs.getByRole("tab", { name: /^GitHub/ })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowLeft");
    await expect(tabs.getByRole("tab", { name: /^All/ })).toHaveAttribute("aria-selected", "true");

    // Keyboard: Space on the chevron expands without opening the Inspector.
    const rowItem = feed.locator("> li[data-activity-row-id]").filter({ has: page.getByTestId("activity-expand") }).first();
    const expand = rowItem.getByTestId("activity-expand");
    await expand.focus();
    await page.keyboard.press("Space");
    await expect(rowItem.getByTestId("activity-body")).toBeVisible();
    await expect(page.getByTestId("inspector-drawer")).toHaveCount(0);

    // Keyboard: Enter inspects the row; Escape closes and returns focus to the row.
    const row = rowItem.getByTestId("activity-row");
    await row.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("inspector-drawer")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("inspector-drawer")).toHaveCount(0);
    await expect(row).toBeFocused();
  });
}
