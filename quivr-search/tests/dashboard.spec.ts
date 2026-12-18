import { test, expect, type Page } from "@playwright/test";
import { fakeEngine, type Engine } from "./fake-engine";

// The monitoring dashboard's flows against a fake engine behind the facade
// routes (tests/fake-engine.ts): the real bundle and synthetic data, no core.
// The real-stack specs (feed, alerts, sources) cover the same pages end to end.

let engine: Engine;
test.beforeEach(async ({ page }) => {
  engine = await fakeEngine(page);
});
test.afterEach(async () => {
  await engine.close();
});

const rows = (page: Page) =>
  page.getByRole("list", { name: "Latest items" }).locator(".row");
const row = (page: Page, title: string) =>
  rows(page).filter({ hasText: title });
const chips = (page: Page) => page.getByRole("group", { name: "Filter the feed" });
const side = (page: Page) => page.getByRole("complementary", { name: "Trends" });
// The panel of a filter menu of the feed's top bar, opened.
async function menu(page: Page, title: string) {
  const button = chips(page).getByRole("button", { name: new RegExp(`^${title}`) });
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
  return page.getByRole("dialog", { name: title });
}
// Ticks (or unticks) one option of a filter menu, then closes it.
async function pick(page: Page, title: string, option: RegExp) {
  await (await menu(page, title)).getByRole("button", { name: option }).click();
  await page.keyboard.press("Escape");
}
const sent = (path: string) =>
  engine.sent.filter((s) => s.path === path).map((s) => s.body);
// The body of the next POST to path. Start it before the click that sends it:
// the click returns before the browser has sent the request (THE-773).
const posted = (page: Page, path: string) =>
  page
    .waitForRequest(
      (r) => r.method() === "POST" && new URL(r.url()).pathname === path,
      { timeout: 10_000 },
    )
    .then((r) => r.postDataJSON());
const noOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
// The top bar's title side and action side each fit their place: neither
// spills over the search between them.
const barFits = (page: Page) =>
  page.evaluate(() =>
    [".bar-view", ".bar-actions"].every((selector) => {
      const part = document.querySelector(selector);
      if (!part) return true;
      const left = part.getBoundingClientRect().left;
      // Spilling right shows in its scroll width; spilling left (the actions
      // end at the right) shows in where its children start.
      return (
        part.scrollWidth <= part.clientWidth + 1 &&
        [...part.children].every((child) => child.getBoundingClientRect().left >= left - 1)
      );
    }),
  );

test("the feed marks unread articles, filters by alert and by source, and holds arrivals while paused", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(rows(page)).toHaveCount(8);
  await expect(page.locator(".bar-live")).toHaveText("Live");
  // A first visit counts the last hour as unread.
  await chips(page).getByRole("button", { name: /^Unread/ }).click();
  await expect(rows(page)).toHaveCount(5);
  await pick(page, "Alerts", /^All alerts/);
  await expect(rows(page)).toHaveCount(3);
  await chips(page).getByRole("button", { name: "Clear all" }).click();
  await expect(rows(page)).toHaveCount(8);

  // Alerts and sources filter the feed, several of each at once.
  await pick(page, "Alerts", /^Storms and hail/);
  await expect(rows(page)).toHaveCount(2);
  await pick(page, "Alerts", /^Storms and hail/);
  await pick(page, "Sources", /^Technical review/);
  await expect(rows(page)).toHaveCount(2);
  await expect(row(page, "Batteries")).toBeVisible();
  await pick(page, "Sources", /^Local weather/);
  await expect(rows(page)).toHaveCount(3);
  await chips(page).getByRole("button", { name: "Clear all" }).click();
  await expect(rows(page)).toHaveCount(8);

  // The last hour folds away and comes back (the five articles under an hour old).
  const lastHour = page.getByRole("button", { name: /^Last hour/ });
  await lastHour.click();
  await expect(lastHour).toHaveAttribute("aria-expanded", "false");
  await expect(rows(page)).toHaveCount(3);
  await lastHour.click();
  await expect(rows(page)).toHaveCount(8);

  // An alert's tag on an article filters on that alert; a second click undoes it.
  const tag = () => row(page, "Storms: hail").getByRole("button", { name: /Storms and hail/ });
  await tag().click();
  await expect(rows(page)).toHaveCount(2);
  await tag().click();
  await expect(rows(page)).toHaveCount(8);

  // A muted source leaves the feed until it is put back.
  const sources = await menu(page, "Sources");
  await sources.getByRole("button", { name: "Hide Example dispatches from the feed" }).click();
  await expect(rows(page)).toHaveCount(4);
  await sources.getByRole("button", { name: "Show again Example dispatches in the feed" }).click();
  await page.keyboard.press("Escape");
  await expect(rows(page)).toHaveCount(8);

  // A topic of the moment searches it.
  await side(page).getByRole("button", { name: /^Hail/ }).click();
  await expect(page.getByRole("searchbox")).toHaveValue("hail");
  await page.getByRole("searchbox").fill("");

  // Reading an article marks it read, in this browser.
  await row(page, "Storms: hail").getByRole("link").click();
  await expect(row(page, "Storms: hail")).not.toHaveAttribute("data-unread");
  // A second click on the open article closes it; a third opens it again.
  await row(page, "Storms: hail").getByRole("link").click();
  await expect(page.locator(".peek")).toHaveCount(0);
  await row(page, "Storms: hail").getByRole("link").click();
  await expect(page.locator(".peek")).toHaveCount(1);
  // A click beside it, outside the feed's rows, closes it too.
  await page.locator(".bar-view").click();
  await expect(page.locator(".peek")).toHaveCount(0);
  await row(page, "Storms: hail").getByRole("link").click();
  await expect(page.locator(".peek")).toHaveCount(1);

  // Even with an article open, an arrival goes straight to the top, unread.
  const first = engine.arrive();
  await expect(rows(page)).toHaveCount(9);
  await expect(rows(page).first()).toContainText(first.title);
  await expect(rows(page).first()).toHaveAttribute("data-unread", "true");

  // The reader closed, the filters are back and count what is left to read.
  await page.keyboard.press("Escape");
  await expect(chips(page).getByRole("button", { name: /^Unread/ })).toContainText("5");

  // Paused, arrivals wait; resuming shows them at once.
  await page.getByRole("button", { name: "Live" }).click();
  await expect(page.locator(".bar-live")).toHaveText("Paused");
  const second = engine.arrive();
  await expect(page.locator(".toast")).toContainText("when you resume");
  await expect(rows(page)).toHaveCount(9);
  await page.getByRole("button", { name: "Paused" }).click();
  await expect(rows(page).first()).toContainText(second.title);

  await page.reload();
  await expect(row(page, "Storms: hail")).toBeVisible();
  await expect(row(page, "Storms: hail")).not.toHaveAttribute("data-unread");

  // The Alerts tab counts only the unread articles an alert caught, and
  // "All marquer comme lu" reads every article shown.
  const badge = page.getByRole("navigation", { name: "Sections" }).locator('.rail-badge[data-kind="alerts"]');
  await expect(badge).toContainText("2 unread articles caught by your alerts");
  await chips(page).getByRole("button", { name: "Mark all as read" }).click();
  await expect(chips(page).getByRole("button", { name: /^Unread/ })).toContainText("0");
  await expect(badge).toHaveCount(0);
  await expect(chips(page).getByRole("button", { name: "Mark all as read" })).toHaveCount(0);
});

test("the Date filter lists each day back to the first article, counted by Quivr, and loads an old day", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(rows(page)).toHaveCount(8);
  // All counts what Quivr holds, not the articles the feed loaded.
  const total = engine.ws.articles.length + engine.ws.archive.length;
  const all = chips(page).getByRole("button", { name: /^All\b/ }).first();
  await expect(all.locator(".chip-count")).toHaveText(String(total));
  await expect(page.getByText(/Older articles stay in Quivr/)).toBeVisible();
  // An article arriving live after Quivr counted adds one, once.
  engine.arrive();
  await expect(rows(page)).toHaveCount(9);
  await expect(all.locator(".chip-count")).toHaveText(String(total + 1));

  // Every day back to the first article, five days ago, newest first.
  const label = (iso: string) => {
    const day = new Date(iso);
    const text = new Intl.DateTimeFormat("en-GB", {
      weekday: "long",
      day: "numeric",
      month: "short",
      ...(day.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
    }).format(day);
    return text[0].toUpperCase() + text.slice(1);
  };
  // Labels come from the fixture's own times, so a run across midnight holds.
  const [port, , , first] = engine.ws.archive;
  const portDay = new Date(port.received_at!);
  const dayBefore = new Date(portDay);
  dayBefore.setDate(dayBefore.getDate() - 1);
  const firstDay = new Date(first.received_at!).toDateString();
  const earlier: string[] = [];
  for (let n = 2; earlier.length < 30; n++) {
    const at = new Date();
    at.setHours(12, 0, 0, 0);
    at.setDate(at.getDate() - n);
    earlier.push(label(at.toISOString()));
    if (at.toDateString() === firstDay) break;
  }
  const dates = await menu(page, "Date");
  const options = dates.locator(".menu-option");
  await expect(options.locator(".menu-label")).toHaveText([
    "Every day",
    "Today",
    "Yesterday",
    ...earlier,
  ]);
  await expect(options.first().locator(".menu-count")).toHaveText(String(total + 1));
  const old = options.filter({ hasText: label(port.received_at!) });
  await expect(old.locator(".menu-count")).toHaveText("3");
  await expect(options.filter({ hasText: label(dayBefore.toISOString()) }).locator(".menu-count")).toHaveText("0");
  await page.screenshot({ path: info.outputPath("date-menu-light.png") });

  // A day older than the feed loads from Quivr, newest first, page by page.
  await old.click();
  await page.keyboard.press("Escape");
  await expect(rows(page).locator(".row-title")).toHaveText([
    "The port reopens after three days of closure",
    "A suspension bridge inspected by drone",
    "The covered market reopens its doors",
  ]);
  await expect(all.locator(".chip-count")).toHaveText("3");
  await expect(page.getByText(/Older articles stay in Quivr/)).toHaveCount(0);
  await expect(chips(page).getByRole("button", { name: /^Date/ })).toHaveAttribute(
    "aria-label",
    `Date: ${label(port.received_at!)}`,
  );
  // The source filter still applies to a day read from Quivr.
  await pick(page, "Sources", /^Technical review/);
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, "A suspension bridge")).toBeVisible();
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: info.outputPath(`date-day-${scheme}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
  await chips(page).getByRole("button", { name: "Clear all" }).click();
  await expect(rows(page)).toHaveCount(9);

  await page.setViewportSize({ width: 390, height: 844 });
  await pick(page, "Date", new RegExp(`^${label(first.received_at!)}`));
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, "The municipal archives")).toBeVisible();
  expect(await noOverflow(page)).toBe(true);
  await (await menu(page, "Date")).waitFor();
  await page.screenshot({ path: info.outputPath("date-menu-mobile.png"), animations: "disabled" });
});

test("the topics, the bars and the sources also count articles older than the feed", async ({
  page,
}) => {
  // The feed loads 8 articles; 3 more of "Example dispatches" are days older.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(rows(page)).toHaveCount(8);
  const topics = side(page).getByRole("list").first().locator(".topic-label");
  // Two older titles share "rouvre": a topic of the last seven days.
  await expect(side(page).locator(".side-total").first()).toHaveText("Last 7 days");
  await expect(topics.filter({ hasText: /^Reopens$/ })).toHaveCount(1);

  // A source narrows the menus, the bars and the topics over every article.
  const sources = await menu(page, "Sources");
  await expect(
    sources.getByRole("button", { name: /^Example dispatches/ }).locator(".menu-count"),
  ).toHaveText("7");
  await page.keyboard.press("Escape");
  await pick(page, "Sources", /^Example dispatches/);
  // Bars run oldest first: three days ago holds the port and the market.
  await expect(side(page).locator(".pulse-column").nth(3)).toHaveAttribute("aria-label", /: 2 articles$/);
  await expect(topics.filter({ hasText: /^Reopens$/ })).toHaveCount(1);
  await pick(page, "Sources", /^Example dispatches/);
  await pick(page, "Sources", /^Technical review/);
  await expect(side(page).locator(".pulse-column").nth(3)).toHaveAttribute("aria-label", /: 1 article$/);
  await expect(topics.filter({ hasText: /^Reopens$/ })).toHaveCount(0);

  // The Sources page counts the source's articles in all, not the feed's.
  await page.goto("/?view=sources");
  const card = page.locator(".source-card").filter({ hasText: "Example dispatches" });
  await expect(card.locator(".sc-stats dd").nth(1)).toHaveText("7");
});

test("the search goes from exact words to similar ideas and becomes an alert", async ({
  page,
}) => {
  await page.goto("/");
  const box = page.getByRole("searchbox", { name: "Search the feed" });
  // With "Similar ideas" on, a word no article uses still finds the subject.
  await box.fill("tempest");
  await expect(page.getByRole("heading", { name: /articles for “tempest”/ })).toBeVisible();
  await expect(row(page, "Floods").locator(".row-near")).toHaveText(
    "Same topic, other words",
  );
  expect(engine.searches.at(-1)).toEqual({ query: "tempest", mode: "hybrid", limit: 50 });
  await page.getByRole("switch", { name: "Similar ideas" }).click();
  await expect(page.getByRole("heading", { name: "No articles mention this." })).toBeVisible();
  expect(engine.searches.at(-1)?.mode).toBe("lexical");

  // Exact words, highlighted, most recent first on demand.
  await box.fill("hail");
  await expect(page.getByRole("heading", { name: /3 articles for “hail”/ })).toBeVisible();
  await expect(rows(page).first().locator("mark").first()).toBeVisible();
  await page.getByRole("group", { name: "Sort" }).getByRole("button", { name: "Recent" }).click();
  await expect(rows(page).first()).toContainText("Storms: hail");

  // A source picked while searching is searched on its own by the engine.
  await pick(page, "Sources", /^Local weather/);
  await expect
    .poll(() => engine.searches.at(-1))
    .toEqual({ query: "hail", mode: "lexical", limit: 50, sources: ["Local weather"] });
  await expect(page.getByRole("heading", { name: /1 article for “hail”/ })).toBeVisible();
  await expect(rows(page).first()).toContainText("Active storm cell");
  // Several sources are searched together. A corpus the engine cannot filter
  // yet: the top 50 of every source, narrowed here.
  engine.options.sourceFilter = false;
  const before = engine.searches.length;
  await pick(page, "Sources", /^Example dispatches/);
  await expect.poll(() => engine.searches.slice(before)).toEqual([
    { query: "hail", mode: "lexical", limit: 50, sources: ["Local weather", "Example dispatches"] },
    { query: "hail", mode: "lexical", limit: 50 },
  ]);
  await expect(page.getByRole("heading", { name: /3 articles for “hail”/ })).toBeVisible();
  await chips(page).getByRole("button", { name: "Clear all" }).click();

  await page.getByRole("button", { name: "Create an alert" }).click();
  await expect(page.getByRole("button", { name: "Alert created ✓" })).toBeVisible();
  await expect(page.locator(".toast")).toContainText("“hail”");
  expect(sent("/app/alerts").at(-1)).toMatchObject({
    name: "hail",
    expression: { kind: "keywords", match: { term: "hail" } },
  });

  // Escape clears the search when nothing is open.
  await box.blur();
  await page.keyboard.press("Escape");
  await expect(box).toHaveValue("");
  await expect(page.getByRole("heading", { name: / for “/ })).toHaveCount(0);
  await expect(rows(page).first()).toBeVisible();
});

test("the feed controls stay in place when the search gets longer or a counter loses a digit", async ({
  page,
}) => {
  // A large corpus: 4205 unread articles in all, 225 from one source.
  await page.route("**/app/feed/stats", (route) => {
    const body = route.request().postDataJSON();
    const n = body.sources?.length ? 225 : 4205;
    const buckets = (body.buckets || []).slice(1).map(() => 0);
    return route.fulfill({
      json: { total: n, all: n, unread: n, sources: {}, alerts: {}, any_alert: 0, buckets, building: false },
    });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const place = (locator: ReturnType<Page["locator"]>) =>
    locator.evaluate((e) => {
      const r = e.getBoundingClientRect();
      return [Math.round(r.left), Math.round(r.top)];
    });

  // The search's options stay where they are, however long the search.
  const box = page.getByRole("searchbox", { name: "Search the feed" });
  await box.fill("hail");
  await expect(page.getByRole("heading", { name: /articles for “hail”/ })).toBeVisible();
  const near = page.getByRole("switch", { name: "Similar ideas" });
  const follow = page.getByRole("button", { name: "Create an alert" });
  const at = [await place(near), await place(follow)];
  await box.fill("hail over the valley orchards after last night's storms in the region");
  await expect(page.getByRole("heading", { name: /for “hail over the valley orchards/ })).toBeVisible();
  expect([await place(near), await place(follow)]).toEqual(at);
  await box.fill("");

  // A source that drops Non lus from four digits to three leaves the menus in place.
  const unread = chips(page).getByRole("button", { name: /^Unread/ });
  await expect(unread).toContainText("4205");
  const date = chips(page).getByRole("button", { name: /^Date/ });
  const before = await place(date);
  await pick(page, "Sources", /^Local weather/);
  await expect(unread).toContainText("225");
  expect(await place(date)).toEqual(before);
});

test("the reader says why the article was caught, offers the same topic and is driven by keyboard", async ({
  page,
}) => {
  await page.goto("/");
  await row(page, "Tram drivers").getByRole("link").click();
  const reader = page.getByRole("complementary", { name: /Tram drivers/ });
  await expect(reader.getByRole("list", { name: "Why this article" })).toContainText(
    "Caught by your alert “Transport strikes” — Quivr judged that it matches your description (confidence 91%).",
  );
  // A corrected article says what changed, word by word, and keeps the
  // earlier text readable.
  const updated = reader.locator(".reader-updated");
  await expect(updated).toContainText("Corrected article 4 min ago");
  await expect(updated).toContainText("9 words removed, 10 words added.");
  await updated.getByRole("button", { name: "See the changes" }).click();
  const titleDiff = updated.getByLabel("Title changes");
  await expect(titleDiff.locator("del")).toHaveText(["threaten to stop "]);
  await expect(titleDiff.locator("ins")).toHaveText(["have stopped "]);
  await expect(updated.getByLabel("Text changes").locator("del")).toContainText(["tomorrow."]);
  await updated.getByRole("button", { name: "Read the previous version" }).click();
  await expect(reader.getByRole("heading", { level: 2 })).toHaveText("Tram drivers threaten to stop work");
  await expect(reader.getByTestId("canonical-text")).toContainText("The lines stay open.");
  await updated.getByRole("button", { name: "Back to the current version" }).click();
  await expect(reader.getByTestId("canonical-text")).toContainText("until further notice");
  const original = reader.getByRole("link", { name: "Open the original" });
  await expect(original).toHaveAttribute("href", "https://news.example.org/tram");
  await expect(original).toHaveAttribute("target", "_blank");

  // ↑ ↓ move through the feed; the storm article says which words matched
  // and lists articles on the same subject from a semantic search.
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("heading", { name: "Minutes of the morning meeting", level: 2 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open the original" })).toHaveCount(0);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  const storm = page.getByRole("complementary", { name: /Storms: hail/ });
  await expect(storm.getByRole("list", { name: "Why this article" })).toContainText(
    "It contains “storm”, “hail”.",
  );
  await expect(storm.getByTestId("canonical-text").locator("mark")).toHaveText(["storm"]);
  const near = storm.getByRole("region", { name: "On the same topic" });
  await expect(near.getByRole("button")).toHaveCount(3);
  expect(engine.searches.some((s) => s.mode === "semantic")).toBe(true);
  await near.getByRole("button", { name: /Active storm cell/ }).click();
  await expect(page.getByRole("heading", { name: /Active storm cell/, level: 2 })).toBeVisible();

  // Escape closes the reader and puts the focus back on the article's row.
  await page.keyboard.press("Escape");
  await expect(side(page)).toBeVisible();
  await expect(row(page, "Active storm cell").getByRole("link")).toBeFocused();

  await row(page, "Batteries").getByRole("link").click();
  await page.getByRole("button", { name: "Explore the topic" }).click();
  await expect(page.getByRole("searchbox")).toHaveValue("Batteries: a pilot plant announced");
  await expect(page.getByRole("switch", { name: "Similar ideas" })).toHaveAttribute("aria-checked", "true");
});

test("the guided form combines all of these words, a phrase, one of these words and none of these words, and keeps the advanced query", async ({
  page,
}) => {
  await page.goto("/?view=alerts");
  // The form opens in a panel from the page's button.
  await page.getByRole("button", { name: "New alert" }).click();
  const form = page.getByRole("form", { name: "New alert" });
  // Each field of the guided form writes its part of the query, shown live
  // with the sentence of what it will catch.
  await form.getByLabel("All of these words").fill("storm");
  await form.getByLabel("This exact phrase").fill("gale force");
  await form.getByLabel("At least one of these words").fill("hail, gusts");
  await form.getByLabel("None of these words").fill("football advertising");
  await form.getByRole("button", { name: "Watched sources: All sources" }).click();
  await form.getByRole("dialog", { name: "Watched sources" }).getByRole("button", { name: "Local weather" }).click();
  await page.keyboard.press("Escape");
  await expect(form.getByRole("button", { name: "Watched sources: Local weather" })).toBeVisible();
  await expect(form.locator(".query-built-code")).toHaveText(
    'storm AND "gale force" AND (hail OR gusts) AND source:"Local weather" AND NOT football AND NOT advertising',
  );
  await expect(form.locator(".query-built .query-preview")).toHaveText(
    "Articles that contain storm, the phrase gale force and at least one of the words hail or gusts, from Local weather, except those that mention football or advertising.",
  );
  await form.getByLabel(/Alert name/).fill("Wind and storm");
  await form.getByRole("button", { name: "Create the alert" }).click();
  await expect(page.locator(".toast")).toContainText("“Wind and storm”");
  expect(sent("/app/alerts").at(-1)).toMatchObject({
    name: "Wind and storm",
    expression: {
      kind: "keywords",
      match: {
        all: [
          { term: "storm" },
          { term: "gale force" },
          { any: [{ term: "hail" }, { term: "gusts" }] },
          { field: "source", equals: "Local weather" },
          { not: { term: "football" } },
          { not: { term: "advertising" } },
        ],
      },
    },
  });
  const table = page.getByRole("table", { name: "Alerts" });
  const rowOf = (name: string) => table.getByRole("row").filter({ hasText: name });
  const sheet = page.locator(".alert-sheet");
  const actions = sheet.getByRole("group", { name: "Alert actions" });
  // Saving closes the panel and selects the new alert: its sheet shows the rule.
  await expect(form).toHaveCount(0);
  await expect(sheet.getByRole("heading", { level: 2 })).toHaveText("Wind and storm");
  await expect(sheet.locator(".sheet-rule .alert-query")).toHaveText(
    'storm AND "gale force" AND (hail OR gusts) AND source:"Local weather" AND NOT football AND NOT advertising',
  );

  // An alert the guided form cannot show opens in the advanced query; it can be renamed.
  await rowOf("Ports and quays").getByRole("button", { name: "Ports and quays" }).click();
  await expect(sheet.locator(".rule-created")).toHaveCount(0);
  await actions.getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("form", { name: "Edit the alert" });
  await expect(edit.getByLabel("Advanced query")).toHaveValue(
    "(port OR quay) AND strike AND NOT (football OR rugby)",
  );
  await expect(edit.getByLabel(/Alert name/)).toHaveValue("Ports and quays");
  await edit.getByLabel(/Alert name/).fill("Strikes on the quays");
  await edit.getByLabel("Advanced query").fill("(port OR quay) AND strike");
  const saved = posted(page, "/app/alerts/alert_port/edit");
  await edit.getByRole("button", { name: "Save" }).click();
  const body = await saved;
  expect(body.expression).toEqual({
    kind: "keywords",
    match: { all: [{ any: [{ term: "port" }, { term: "quay" }] }, { term: "strike" }] },
  });
  expect(body.name).toBe("Strikes on the quays");
  await expect(rowOf("Strikes on the quays")).toHaveCount(1);
  await expect(rowOf("Ports and quays")).toHaveCount(0);

  // The sheet's numbers: everything it caught, the last seven days against
  // the seven before, how often, and when it was created (noted by the facade).
  const storm = rowOf("Storms and hail");
  await storm.getByRole("button", { name: "Storms and hail" }).click();
  // The facade's index reaches five days back, the archive beyond the feed
  // included: no growth is claimed, the week says how far it goes, and the
  // share counts every article since then (2 of 12), not only the feed's.
  await expect(sheet.locator(".kpi dd")).toHaveText(["2", "2", "0.1", "17%"]);
  // Five days and some hours, rounded as the sheet does, so a late run holds.
  const oldest = Math.min(...[...engine.ws.articles, ...engine.ws.archive].map((a) => Date.parse(a.received_at!)));
  const reach = Math.round(Math.round((Date.now() - oldest) / 3600000) / 24);
  await expect(sheet.locator(".kpi dt").nth(1)).toHaveText(`for ${reach} days`);
  await expect(sheet.locator(".insight")).toHaveCount(0);
  await expect(sheet.locator(".rule-created")).toHaveText(/^created on \d{1,2} \S+$/);

  // A simple keyword alert comes back in the guided form.
  await actions.getByRole("button", { name: "Edit" }).click();
  const editing = page.getByRole("form", { name: "Edit the alert" });
  await expect(editing.getByLabel("At least one of these words")).toHaveValue("storm hail");
  await expect(editing.getByLabel("None of these words")).toHaveValue("football");
  await expect(editing.getByLabel("All of these words")).toHaveValue("");
  await page.getByRole("button", { name: "Cancel" }).click();

  // Described alerts: a sentence, limited to the chosen sources.
  await page.getByRole("button", { name: "New alert" }).click();
  await page.getByRole("group", { name: "Alert type" }).getByRole("button", { name: "A described topic" }).click();
  await page.getByLabel("Describe the topic in a sentence").fill("Strikes in public transport");
  await page.getByRole("button", { name: /^Watched sources/ }).click();
  await page.getByRole("dialog", { name: "Watched sources" }).getByRole("button", { name: "Technical review" }).click();
  await page.keyboard.press("Escape");
  await page.getByLabel(/Alert name/).fill("Strikes, technical review");
  const described = posted(page, "/app/alerts");
  await page.getByRole("button", { name: "Create the alert" }).click();
  expect((await described).expression).toEqual({
    kind: "described",
    description: "Strikes in public transport",
    sources: ["Technical review"],
  });
  await expect(sheet.locator(".rule-quote")).toHaveText("“Strikes in public transport”");
  await expect(sheet.locator(".rule-sources").getByRole("img", { name: "Technical review" })).toBeVisible();

  // Pause, then delete after a confirmation.
  await storm.getByRole("button", { name: "Storms and hail" }).click();
  await actions.getByRole("switch", { name: "Alert on" }).click();
  await expect(storm.locator(".alert-state")).toHaveText("Paused");
  await actions.getByRole("button", { name: "More actions for Storms and hail" }).click();
  await actions.getByRole("menuitem", { name: "Delete" }).click();
  await sheet
    .getByRole("group", { name: "Confirm deletion" })
    .getByRole("button", { name: "Delete permanently" })
    .click();
  await expect(rowOf("Storms and hail")).toHaveCount(0);
});

test("the guided form and the advanced query stay in step, and an error says where it is", async ({
  page,
}) => {
  await page.goto("/?view=alerts");
  await page.getByRole("button", { name: "New alert" }).click();
  const form = page.getByRole("form", { name: "New alert" });
  const query = form.getByLabel("Advanced query");
  // Words to avoid alone write no query; they survive a trip to the advanced field.
  await form.getByLabel("None of these words").fill("football");
  await form.getByRole("button", { name: "Write an advanced query" }).click();
  await expect(query).toHaveValue("");
  await form.getByRole("button", { name: "Back to the guided form" }).click();
  await expect(form.getByLabel("None of these words")).toHaveValue("football");
  await form.getByLabel("All of these words").fill("tempest");

  // The form's query goes to the advanced field as it is.
  await form.getByRole("button", { name: "Write an advanced query" }).click();
  await expect(query).toHaveValue("tempest AND NOT football");
  await expect(query).toBeFocused();

  // A mistake says where it is and is announced; pressing the marked copy
  // puts the caret on it, all from the keyboard.
  await query.fill("tempest AND (hail OR");
  const reading = form.locator("#alert-query-preview");
  await expect(reading).toContainText("The query stops after OR: add a word.");
  await expect(query).toHaveAttribute("aria-invalid", "true");
  await expect(reading.locator("mark")).toHaveText("OR");
  await expect(form.locator('[aria-live="polite"]').filter({ hasText: "stops after OR" })).toHaveCount(1);
  await expect(form.getByRole("button", { name: "Back to the guided form" })).toHaveCount(0);
  await reading.getByRole("button", { name: /Place the cursor on the error/ }).focus();
  await page.keyboard.press("Enter");
  await expect(query).toBeFocused();
  expect(await query.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([18, 20]);

  // The syntax buttons write at the caret: here, a word to close the group.
  await query.press("End");
  await form.getByRole("group", { name: "Insert into the query" }).getByRole("button", { name: /^\( \)/ }).click();
  await page.keyboard.type("wind");
  await expect(query).toHaveValue("tempest AND (hail OR (wind)");
  await query.press("End");
  await page.keyboard.type(")");
  await expect(query).not.toHaveAttribute("aria-invalid");
  await expect(reading).toHaveText(
    "Articles that contain tempest and at least one of the words hail or wind.",
  );

  // That query fits the form: going back fills its fields.
  await form.getByRole("button", { name: "Back to the guided form" }).click();
  await expect(form.getByLabel("All of these words")).toHaveValue("tempest");
  await expect(form.getByLabel("All of these words")).toBeFocused();
  await expect(form.getByLabel("At least one of these words")).toHaveValue("hail wind");
  await expect(form.getByLabel("None of these words")).toHaveValue("");

  // A query with groups inside groups does not: the form says so and the
  // query stays as typed. An example is a click away.
  await form.getByRole("button", { name: "Write an advanced query" }).click();
  await form.getByRole("button", { name: "Use the example strike (port OR airport) NOT poll" }).click();
  await expect(query).toHaveValue("strike (port OR airport) NOT poll");
  // An operator applies to the selected word.
  await query.evaluate((el: HTMLInputElement) => el.setSelectionRange(0, 6));
  await form.getByRole("group", { name: "Insert into the query" }).getByRole("button", { name: /^NOT/ }).click();
  await expect(query).toHaveValue("NOT strike (port OR airport) NOT poll");
  // Several selected words stay together under NOT.
  await query.fill("storm flower market");
  await query.evaluate((el: HTMLInputElement) => el.setSelectionRange(6, 19));
  await form.getByRole("group", { name: "Insert into the query" }).getByRole("button", { name: /^NOT/ }).click();
  await expect(query).toHaveValue("storm NOT (flower market)");
  await query.fill("(port AND strike) OR airport");
  await expect(form.locator(".query-unfit")).toContainText("The guided form cannot show this query");
  await expect(form.getByRole("button", { name: "Back to the guided form" })).toHaveCount(0);
  await expect(query).toHaveValue("(port AND strike) OR airport");
  const created = posted(page, "/app/alerts");
  await query.press("Enter");
  expect((await created).expression).toEqual({
    kind: "keywords",
    match: { any: [{ all: [{ term: "port" }, { term: "strike" }] }, { term: "airport" }] },
  });
});

test("an alert preview shows the latest articles it would have caught, without saving anything", async ({
  page,
}) => {
  await page.goto("/?view=alerts");
  await page.getByRole("button", { name: "New alert" }).click();
  const form = page.getByRole("form", { name: "New alert" });
  const preview = form.locator(".alert-preview");
  await form.getByLabel("All of these words").fill("hail");
  await expect(preview.locator(".alert-preview-title")).toHaveText(
    "3 articles of the last 8",
  );
  await expect(preview.getByRole("listitem")).toHaveCount(3);
  // The words to ignore are part of the previewed alert.
  const excluded = posted(page, "/app/alerts/preview");
  await form.getByLabel("None of these words").fill("football");
  expect((await excluded).expression).toEqual({
    kind: "keywords",
    match: { all: [{ term: "hail" }, { not: { term: "football" } }] },
  });
  await expect(preview.locator(".alert-preview-title")).toHaveText(
    "2 articles of the last 8",
  );

  // A described alert costs a classifier call per article: only on request.
  await form.getByRole("group", { name: "Alert type" }).getByRole("button", { name: "A described topic" }).click();
  await form.getByLabel("Describe the topic in a sentence").fill("A transport strike");
  const before = sent("/app/alerts/preview").length;
  const asked = posted(page, "/app/alerts/preview");
  await form.getByRole("button", { name: "Test on the latest articles" }).click();
  expect((await asked).expression).toEqual({ kind: "described", description: "A transport strike" });
  await expect(preview.locator(".alert-preview-title")).toHaveText(
    "1 article of the last 8",
  );
  await expect(preview.getByRole("listitem")).toHaveText([/Tram drivers have stopped work/]);
  expect(sent("/app/alerts/preview").length).toBe(before + 1);
  expect(sent("/app/alerts")).toEqual([]);
});

test("the preview explains failures and does not mistake a timeout for no article", async ({ page }, info) => {
  await page.goto("/?view=alerts");
  await page.getByRole("button", { name: "New alert" }).click();
  const form = page.getByRole("form", { name: "New alert" });
  const words = form.getByLabel("All of these words");
  for (const [index, sample] of [
    { status: 503, body: { code: "storage_unavailable", message: "storage unavailable" }, text: "Articles are temporarily unavailable. Try again in a moment." },
    { status: 504, body: { code: "preview_deadline_exceeded", message: "preview deadline exceeded" }, text: "Testing the alert took too long. Try again in a moment." },
    { status: 200, body: { evaluated: 0, matched: 0, complete: false, items: [] }, text: "The engine could not finish the test in time. Try again in a moment." },
  ].entries()) {
    await page.route("**/app/alerts/preview", route => route.fulfill({ status: sample.status, json: sample.body }));
    await words.fill(`storm${index}`);
    await expect(form.locator(".alert-preview-title")).toHaveText(sample.text);
    if (index === 0) await page.screenshot({ path: info.outputPath("preview-storage-failure.png"), fullPage: true });
    await page.unroute("**/app/alerts/preview");
  }
});

test("Sources: the address of a site finds its feed, a suggestion is added in one click", async ({
  page,
}) => {
  await page.goto("/?view=sources");
  // Adding opens a dialog from the "+" card; the top bar holds only the count.
  const banner = page.getByRole("banner");
  await expect(banner.locator(".head-count")).toHaveText("3 sources");
  await expect(banner.getByRole("button", { name: "Add a source" })).toHaveCount(0);
  await page.getByRole("button", { name: /^Add a source A site/ }).click();
  const adding = page.getByRole("dialog", { name: "Add a source" });
  const address = adding.getByLabel("Site address");
  await expect(address).toBeFocused();
  // Looked up as soon as typing pauses.
  await address.fill("www.example.org");
  await expect(page.getByText("Feed found")).toBeVisible();
  await expect(page.getByLabel("Source name")).toHaveValue("www.example.org — Top stories");
  await page.getByRole("group", { name: "Check for new items every…" }).getByRole("button", { name: "1 h" }).click();
  const created = posted(page, "/v0/connectors");
  await page.getByRole("button", { name: "Start collecting" }).click();
  expect(await created).toMatchObject({
    kind: "rss",
    source_namespace: "www.example.org — Top stories",
    config: { url: "https://www.example.org/rss.xml" },
    schedule: { interval_seconds: 3600 },
  });
  // Added: the dialog closes on the new card, which takes the focus.
  await expect(adding).toHaveCount(0);
  const list = page.getByRole("list", { name: "Sources" });
  await expect(list.getByRole("button", { name: "www.example.org — Top stories", exact: true })).toBeFocused();

  await page.getByRole("button", { name: /^Add a source A site/ }).click();
  await expect(address).toBeFocused();

  await page.getByRole("button", { name: "Add Example feed — International" }).click();
  await expect(adding).toHaveCount(0);
  await page.getByRole("button", { name: /^Add a source A site/ }).click();
  await expect(page.getByRole("button", { name: "Example feed — International (already followed)" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(adding).toHaveCount(0);

  // A failing source says so in plain words; pause, resume and remove.
  const weather = list.getByRole("listitem").filter({ hasText: "Local weather" });
  await expect(weather.locator('[data-state="failing"]')).toHaveText("Stopped responding");
  await expect(weather).toContainText("The site is not responding.");
  await expect(page.locator(".list-count")).toHaveText("1 to check");
  // Checking it again now reports the source answering once that check ends.
  await weather.getByRole("button", { name: "Try again: Local weather" }).click();
  await expect(weather.locator('[data-state="active"]')).toBeVisible();
  await expect(weather.getByRole("button", { name: "Try again: Local weather" })).toHaveCount(0);
  await weather.getByRole("button", { name: "Pause Local weather" }).click();
  await expect(weather.locator('[data-state="paused"]')).toBeVisible();
  await weather.getByRole("button", { name: "Resume Local weather" }).click();
  await expect(weather.locator('[data-state="paused"]')).toHaveCount(0);

  // Renamed in place, the source keeps its name in the feed's menus too.
  const wire = list.locator('[data-connector="con_wire"]');
  await wire.getByRole("button", { name: "Rename Example dispatches" }).click();
  const field = wire.getByLabel("New name for Example dispatches");
  await field.fill("The dispatch feed");
  const renamed = posted(page, "/app/sources/rename");
  await field.press("Enter");
  expect(await renamed).toMatchObject({ name: "The dispatch feed" });
  await expect(wire.getByRole("button", { name: "The dispatch feed", exact: true })).toBeVisible();
  await expect(page.locator(".toast")).toContainText("is now called “The dispatch feed”");

  // The settings change the name and how often it is read, saved together.
  await wire.getByRole("button", { name: "More actions for The dispatch feed" }).click();
  await wire.getByRole("menuitem", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings for The dispatch feed" });
  await expect(settings.getByRole("heading", { name: "The dispatch feed", level: 1 })).toBeVisible();
  await expect(settings.getByRole("link", { name: "https://news.example.org/feed.xml" })).toBeVisible();
  // A chart's bar says what it counts, drawn inside the modal (not under it).
  await settings.locator(".sc-spark [data-tip]").last().hover();
  await expect(settings.locator(".chart-tip")).toHaveText(/ · \d+ articles?$/);
  // From the keyboard, the chart reads today first, then the day before on ←.
  await settings.getByLabel("Name").focus();
  await page.keyboard.press("Shift+Tab");
  await expect(settings.locator(".chart-tip")).toHaveText(/^Today · /);
  await page.keyboard.press("ArrowLeft");
  await expect(settings.locator(".chart-tip")).toHaveText(/^Yesterday · /);
  await settings.getByLabel("Name").fill("Dispatches");
  await settings.getByRole("group", { name: "Check for new items every…" }).getByRole("button", { name: "1 h" }).click();
  const scheduled = page
    .waitForRequest((r) => r.method() === "PUT" && new URL(r.url()).pathname === "/v0/connectors/con_wire/schedule")
    .then((r) => r.postDataJSON());
  await settings.getByRole("button", { name: "Save" }).click();
  expect(await scheduled).toEqual({ interval_seconds: 3600 });
  await expect(settings).toHaveCount(0);
  await expect(wire.getByRole("button", { name: "Dispatches", exact: true })).toBeVisible();
  await expect(wire.locator(".source-state")).toHaveAttribute("title", "Checked every 1 h");

  // Removed from its settings: they close and the focus lands on the list.
  await weather.getByRole("button", { name: "Local weather", exact: true }).click();
  const weatherSettings = page.getByRole("dialog", { name: "Settings for Local weather" });
  await weatherSettings.getByRole("button", { name: "Remove" }).click();
  await weatherSettings.getByRole("group", { name: "Remove Local weather" }).getByRole("button", { name: "Yes, remove" }).click();
  await expect(weatherSettings).toHaveCount(0);
  await expect(list.getByRole("button", { name: "Local weather", exact: true })).toHaveCount(0);
  await expect(list).toBeFocused();
});

test("coming back to Alerts or Sources shows them at once, while they are read again", async ({
  page,
}) => {
  const nav = page.getByRole("navigation", { name: "Sections" });
  const alertsShown = page.getByRole("table");
  const sourcesShown = page.getByRole("list", { name: "Sources" });
  // A card's first number: "—" until the facade has counted its source.
  const perDay = sourcesShown.locator(".sc-stats dd").first();
  await page.goto("/?view=alerts");
  await expect(alertsShown).toBeVisible();
  await nav.getByRole("link", { name: /^Sources/ }).click();
  await expect(sourcesShown).toBeVisible();
  await expect(perDay).not.toHaveText("—");
  // From now on, both lists and the sources' numbers answer only once
  // released: coming back, each page is already there with its numbers, not
  // a loading state between two pages.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => ["/app/alerts", "/v0/connectors", "/app/sources/stats"].includes(url.pathname),
    async (route) => {
      await held;
      await route.fallback();
    },
  );
  try {
    await nav.getByRole("link", { name: /^Alerts/ }).click();
    await expect(alertsShown).toBeVisible();
    await nav.getByRole("link", { name: /^Sources/ }).click();
    await expect(sourcesShown).toBeVisible();
    await expect(perDay).not.toHaveText("—");
  } finally {
    release();
  }
});

test("a failed refresh keeps Alerts and Sources on screen and says so", async ({
  page,
}) => {
  await page.clock.install();
  // Keep the immediate change-feed read from refreshing the list. Its timer
  // fallback is paused below so recovery belongs to the retry click.
  await page.route("**/v0/changes*", (route) =>
    route.fulfill({ status: 403, json: { code: "forbidden", message: "forbidden", retryable: false } }),
  );
  const nav = page.getByRole("navigation", { name: "Sections" });
  const alertsShown = page.getByRole("table", { name: "Alerts" });
  const sourcesShown = page.getByRole("list", { name: "Sources" });
  await page.goto("/?view=alerts");
  await expect(alertsShown).toBeVisible();
  await nav.getByRole("link", { name: /^Sources/ }).click();
  await expect(sourcesShown).toBeVisible();
  // Let the lazy views load first, then stop polling: after unroute, an
  // automatic refresh could clear the notice before Try again is clicked.
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  // The lists now fail to load: coming back, each page keeps its last list.
  const failing = (url: URL) => ["/app/alerts", "/v0/connectors"].includes(url.pathname);
  await page.route(failing, (route) =>
    route.fulfill({ status: 503, json: { code: "unavailable", message: "unavailable", retryable: true } }),
  );
  await nav.getByRole("link", { name: /^Alerts/ }).click();
  await expect(alertsShown).toBeVisible();
  const alertsNotice = page.getByRole("alert").filter({ hasText: "The alerts could not be refreshed." });
  await expect(alertsNotice).toBeVisible();
  await nav.getByRole("link", { name: /^Sources/ }).click();
  await expect(sourcesShown).toBeVisible();
  const sourcesNotice = page.getByRole("alert").filter({ hasText: "The sources could not be refreshed." });
  await expect(sourcesNotice).toBeVisible();
  // Once the engine answers again, Try again rereads and the notice goes.
  await page.unroute(failing);
  await sourcesNotice.getByRole("button", { name: "Try again" }).click();
  await expect(sourcesNotice).toHaveCount(0);
  await expect(sourcesShown).toBeVisible();
});

for (const [name, size] of [
  ["desktop", { width: 1440, height: 900 }],
  // Just above the phone layout: the tightest top bar.
  ["tablet", { width: 770, height: 900 }],
  ["mobile", { width: 390, height: 844 }],
] as const) {
  test(`the dashboard fits in light and dark (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await page.goto("/");
    await expect(rows(page)).toHaveCount(8);
    await page.screenshot({ path: info.outputPath(`${name}-feed.png`) });
    await row(page, "Storms: hail").getByRole("link").click();
    await expect(page.getByTestId("canonical-text")).toBeVisible();
    await page.screenshot({ path: info.outputPath(`${name}-reader.png`) });
    await page.keyboard.press("Escape");
    await page.getByRole("searchbox", { name: "Search the feed" }).fill("storm");
    await expect(page.getByRole("heading", { name: /articles for “storm”/ })).toBeVisible();
    await page.screenshot({ path: info.outputPath(`${name}-search.png`) });
    for (const tab of ["Alerts", "Sources"]) {
      await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: new RegExp(`^${tab}`) }).click();
      // Alerts keeps its action in the top bar; Sources adds from its cards.
      await expect(
        tab === "Alerts"
          ? page.getByRole("banner").getByRole("button", { name: "New alert", exact: true })
          : page.getByRole("button", { name: /^Add a source / }),
      ).toBeVisible();
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        expect(await noOverflow(page), `${name} ${tab} ${scheme}`).toBe(true);
        expect(await barFits(page), `${name} ${tab} ${scheme}: top bar`).toBe(true);
      }
      await page.emulateMedia({ colorScheme: "light" });
      await page.screenshot({
        path: info.outputPath(`${name}-${tab.toLowerCase()}.png`),
        fullPage: name === "mobile",
      });
      if (tab !== "Alerts") continue;
      // The new-alert form, filled, fits its panel, which floats over the
      // page and so scrolls on its own.
      await page.getByRole("button", { name: "New alert" }).click();
      await page.getByLabel("This exact phrase").fill("flower market");
      const form = page.getByRole("complementary", { name: "Alert form" }).locator(".reader-scroll");
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        expect(await form.evaluate((el) => el.scrollWidth <= el.clientWidth), `${name} new alert ${scheme}`).toBe(true);
      }
      await page.emulateMedia({ colorScheme: "light" });
      await page.screenshot({ path: info.outputPath(`${name}-new-alert.png`), fullPage: name === "mobile" });
      await page.getByRole("button", { name: "Close", exact: true }).click();
    }
  });
}

test("Enter starts the feed search without waiting for the typing delay", async ({ page }) => {
  await page.clock.install();
  await page.goto("/");
  await expect(rows(page).first()).toBeVisible();
  await page.clock.pauseAt(new Date(Date.now() + 1000));

  const box = page.getByRole("searchbox", { name: "Search the feed" });
  const searched = page.waitForRequest((request) => new URL(request.url()).pathname === "/v0/search");
  try {
    await box.fill("hail");
    await box.press("Enter");
    expect((await searched).postDataJSON().query).toBe("hail");
  } finally {
    await page.clock.resume();
  }
});

test("the feed search keeps the previous results while loading", async ({ page }) => {
  await page.goto("/?q=hail");
  await expect(page.getByRole("heading", { name: /3 articles for “hail”/ })).toBeVisible();

  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let arrived!: () => void;
  const asking = new Promise<void>((resolve) => (arrived = resolve));
  await page.route("**/v0/search", async (route) => {
    if (route.request().postDataJSON().query === "storm") {
      arrived();
      await held;
    }
    await route.fallback();
  });

  const box = page.getByRole("searchbox", { name: "Search the feed" });
  await box.fill("storm");
  await asking;
  try {
    const list = page.getByRole("list", { name: "Latest items" });
    await expect(list).toHaveAttribute("data-pending", "true");
    await expect(rows(page).first()).toBeVisible();
    await expect(page.locator(".loading-state")).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.getByRole("heading", { name: /articles for “storm”/ })).toBeVisible();
});
