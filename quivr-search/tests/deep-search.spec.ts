import { test, expect, type Page } from "@playwright/test";
import { fakeEngine, type Engine } from "./fake-engine";

// The "Recherche approfondie" (the `deep` search profile) against the fake
// engine: never a paid re-ranker, never the live app.

let engine: Engine;
test.beforeEach(async ({ page }) => {
  engine = await fakeEngine(page);
});
test.afterEach(async () => {
  await engine.close();
});

const DEFAULT = { name: "default", provider: { kind: "plugin", plugin_id: "jev.rerank" } };
const DEEP = { name: "reranked", aliases: ["deep"], provider: { kind: "plugin", plugin_id: "jev.rerank" } };
const rows = (page: Page) =>
  page.getByRole("list", { name: "Latest items" }).locator(".row");
const deepSwitch = (page: Page) =>
  page.getByRole("switch", { name: "Deep search" });

test("without a deep profile served by a plugin, search stays normal", async ({
  page,
}) => {
  engine.options.profiles = [DEFAULT];
  await page.goto("/?q=hail");
  await expect(page.getByRole("heading", { name: /3 articles for “hail”/ })).toBeVisible();
  await expect(page.getByRole("switch", { name: "Similar ideas" })).toBeVisible();
  await expect(deepSwitch(page)).toHaveCount(0);
  expect(engine.searches.at(-1)).toEqual({ query: "hail", mode: "hybrid", limit: 50 });
});

test("deep search re-ranks, says why and what it cost, by keyboard", async ({
  page,
}) => {
  engine.options.profiles = [DEFAULT, DEEP];
  await page.goto("/?q=hail&near=0");
  await expect(page.getByRole("heading", { name: /3 articles for “hail”/ })).toBeVisible();
  await expect(deepSwitch(page)).toHaveAttribute("aria-checked", "false");
  await expect(deepSwitch(page)).toHaveAccessibleDescription(/paid call/);

  // On by keyboard: hybrid candidates, deep profile, "Similar ideas" locked on.
  await deepSwitch(page).focus();
  await page.keyboard.press("Space");
  await expect(deepSwitch(page)).toHaveAttribute("aria-checked", "true");
  await expect(deepSwitch(page)).toBeFocused();
  const near = page.getByRole("switch", { name: "Similar ideas" });
  await expect(near).toHaveAttribute("aria-checked", "true");
  await expect(near).toHaveAttribute("aria-disabled", "true");
  await expect
    .poll(() => engine.searches.at(-1))
    .toEqual({ query: "hail", mode: "hybrid", limit: 50, profile: "deep" });

  // Each result says how likely it answers; the summary, time and paid call.
  const status = page.locator(".deep-status");
  await expect(status).toContainText("re-ranked by relevance");
  await expect(status).toContainText("in 1.4 s");
  await expect(status).toContainText("1 paid call (0.4 cents)");
  await expect(rows(page).first()).toContainText("Active storm cell");
  await expect(rows(page).first().locator(".row-why")).toHaveText(/^89%\slikely to answer$/);
  await expect(rows(page).last().locator(".row-why")).toHaveText(/^12%/);

  // The re-ranker unavailable: hybrid order, said once and on every result.
  engine.options.deep = "fallback";
  await page.getByRole("searchbox").fill("storm");
  await expect(status).toContainText("not re-ranked");
  await expect(status).toContainText("no paid calls");
  await expect(status).toContainText("it did not answer in time");
  await expect(rows(page).first().locator(".row-why")).toHaveText("Not re-ranked");

  // Past its deadline: an error, and a way back to the normal search.
  engine.options.deep = "deadline";
  await page.getByRole("searchbox").fill("hail");
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("The deep search took too long");
  await alert.getByRole("button", { name: "Back to normal search" }).click();
  await expect(deepSwitch(page)).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("heading", { name: /3 articles for “hail”/ })).toBeVisible();
  expect(engine.searches.at(-1)).toEqual({ query: "hail", mode: "lexical", limit: 50 });
  await expect(page.locator(".row-why")).toHaveCount(0);

  // The choice is not remembered: a reload searches with the default profile.
  await deepSwitch(page).click();
  await expect.poll(() => engine.searches.at(-1)?.profile).toBe("deep");
  expect(page.url()).not.toContain("deep");
  await page.reload();
  await expect(deepSwitch(page)).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("heading", { name: /3 articles for “hail”/ })).toBeVisible();
  expect(engine.searches.at(-1)?.profile).toBeUndefined();
});
