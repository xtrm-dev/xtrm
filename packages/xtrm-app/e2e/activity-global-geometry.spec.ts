import { expect, test, type Page } from "@playwright/test";

// XTRM-1370 (P1-C): the global Activity row geometry is a rendered fact jsdom
// cannot see — fixed column anchors, no horizontal overflow, measured
// expanded rows, and anchor preservation across the wide/narrow breakpoint.
// These assertions measure bounding boxes in a real browser at the fixture
// app, following e2e/activity-row-indent.spec.ts.

async function scrollerOf(page: Page) {
  const feed = page.getByRole("list", { name: /activity feed/i });
  await expect(feed).toBeVisible();
  return feed.locator("xpath=ancestor::*[contains(@class,'overflow-y-auto')][1]");
}

test("global rows anchor the actor column at one x and never overflow sideways", async ({ page }) => {
  await page.goto("/activity?time=all");
  const feed = page.getByRole("list", { name: /activity feed/i });
  await expect(feed).toBeVisible();

  const rows = feed.locator("> li[data-activity-row-id]");
  await expect(rows.first()).toBeVisible();
  const count = await rows.count();
  expect(count).toBeGreaterThan(4);

  // Actor starts at the same x on href rows (GitHub PR/issue, two row
  // actions) and no-href rows (push/substrate, one action): the actions
  // reserve a fixed two-button width so the grid cannot shift per row.
  const actorXs: number[] = [];
  for (let i = 0; i < Math.min(count, 12); i += 1) {
    const actor = rows.nth(i).locator("[data-testid='activity-actor']");
    if ((await actor.count()) === 0) continue;
    const box = await actor.first().boundingBox();
    if (box !== null && box.width > 0) actorXs.push(box.x);
  }
  expect(actorXs.length).toBeGreaterThan(3);
  expect(Math.max(...actorXs) - Math.min(...actorXs)).toBeLessThanOrEqual(1.5);

  const scroller = await scrollerOf(page);
  const overflow = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test("expanding a row pushes the following rows down (measured variable height)", async ({ page }) => {
  await page.goto("/activity?time=all");
  const feed = page.getByRole("list", { name: /activity feed/i });
  await expect(feed).toBeVisible();

  const expandable = feed.locator("> li[data-activity-row-id]").filter({ has: page.getByTestId("activity-expand") }).first();
  await expandable.scrollIntoViewIfNeeded();
  const next = expandable.locator("xpath=following-sibling::*[1]");
  const before = await next.boundingBox();
  await expandable.getByTestId("activity-expand").click();
  await expect(expandable.getByTestId("activity-body")).toBeVisible();
  await page.waitForTimeout(300);
  const after = await next.boundingBox();
  expect(before).not.toBeNull();
  expect(after).not.toBeNull();
  expect(after!.y).toBeGreaterThan(before!.y + 10);
});

test("the visible anchor row survives the wide-to-narrow breakpoint crossing", async ({ page }) => {
  await page.goto("/activity?time=all");
  const feed = page.getByRole("list", { name: /activity feed/i });
  await expect(feed).toBeVisible();
  const scroller = await scrollerOf(page);

  // Scroll the wide feed partway down, then record the row at the top edge.
  await scroller.evaluate((el) => { el.scrollTop = 640; });
  await page.waitForTimeout(300);
  const anchorId = await feed.evaluate((list) => {
    const scrollerEl = list.closest(".overflow-y-auto") as HTMLElement;
    const top = scrollerEl.getBoundingClientRect().top;
    const rows = [...list.querySelectorAll<HTMLElement>("li[data-activity-row-id]")];
    const hit = rows.find((row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > top + 8 && rect.top < top + 200;
    });
    return hit?.getAttribute("data-activity-row-id") ?? null;
  });
  expect(anchorId).not.toBeNull();

  // Crossing below the 820px container breakpoint switches rows to the 48px
  // narrow form; the anchor row must remain the visible row at the top edge
  // (within one narrow row), not jump away.
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.waitForTimeout(600);
  const layout = await feed.locator(`> li[data-activity-row-id='${anchorId}'] [data-testid='activity-row']`).getAttribute("data-activity-layout");
  expect(layout).toBe("narrow");
  const offsetAfter = await feed.evaluate((list, id) => {
    const scrollerEl = list.closest(".overflow-y-auto") as HTMLElement;
    const row = list.querySelector<HTMLElement>(`li[data-activity-row-id='${id}']`);
    if (row === null) return null;
    return row.getBoundingClientRect().top - scrollerEl.getBoundingClientRect().top;
  }, anchorId);
  expect(offsetAfter).not.toBeNull();
  expect(Math.abs(offsetAfter!)).toBeLessThanOrEqual(64);
});
