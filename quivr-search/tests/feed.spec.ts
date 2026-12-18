import { test, expect, type Page } from "@playwright/test";

// Synthetic content only. The RSS item comes from the local test site that
// scripts/demo.py starts (scripts/fake_feeds.py), which the facade allows as
// a private feed origin; the tests never reach the internet.
const FEEDS = process.env.QUIVR_APP_FEEDS_URL || "";
const run = Date.now().toString(36);
const handTitle = `Feed note ${run}`;
const rssTitle = "Cartographers redraw the lagoon";
const rssBody = "A sonar survey corrects the old maps of the lagoon.";
const namespace = `feed-${run}`;

test.beforeEach(async ({ page }) => {
  await page.request.post("/app/login", {
    data: { password: process.env.QUIVR_APP_PASSWORD || "local-browser-app" },
  });
});

// "Add text" is a card on the Sources tab: the rail link keeps the page loaded.
async function openAddText(page: Page) {
  await page.getByRole("link", { name: /^Sources/ }).click();
  await page.getByRole("button", { name: /^Add text/ }).click();
}

// The old ?view=veille address still opens the feed.
async function openFeed(page: Page) {
  await page.goto("/?view=veille");
  await expect(page.getByRole("heading", { name: "Feed", level: 1 })).toBeAttached();
}

test("a text added by hand, then an RSS article, arrive live, can be filtered and read", async ({
  page,
  baseURL,
}, info) => {
  test.skip(!FEEDS, "needs the local test feeds (make verify-demo)");
  await page.setViewportSize({ width: 1280, height: 900 });
  await openFeed(page);
  // The badge reads "Reconnecting…" until the facade follows the change feed.
  try {
    await expect(page.locator(".bar-live")).toHaveText("Live");
  } catch (error) {
    await page.screenshot({
      path: info.outputPath("feed-not-live.png"),
      fullPage: true,
    });
    console.log(
      "Feed when not live:",
      await page.locator("main").innerText(),
    );
    throw error;
  }
  // Scoped to the list: the live region also announces new titles.
  const list = page.getByRole("list", { name: "Latest items" });
  const items = list.locator(".row");

  // 1. A text added by hand appears at the top without reloading.
  await openAddText(page);
  const dialog = page.getByRole("dialog", { name: "Add text" });
  await dialog
    .getByLabel("Your text")
    .fill(`${handTitle}\nA text pasted from the application.`);
  await dialog.getByRole("button", { name: "Add to My documents" }).click();
  await expect(dialog.getByText("Text saved")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: /^Feed/ }).click();
  await expect(items.first()).toContainText(handTitle);
  await expect(items.first()).toContainText("Added manually");

  // 2. An RSS Connector Instance collects an item, which lands above it.
  const { corpus_id } = await (await page.request.get("/app/session")).json();
  const created = await page.request.post("/v0/connectors", {
    headers: { Origin: baseURL! },
    data: {
      idempotency_key: `feed-${run}`,
      corpus_id,
      source_namespace: namespace,
      kind: "rss",
      config: { url: `${FEEDS}/feeds/world.xml?run=${namespace}` },
      // One poll is enough; the first starts at creation.
      schedule: { interval_seconds: 3600 },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { connector_id } = await created.json();
  try {
    await expect(items.first()).toContainText(rssTitle);
    await expect(items.first()).toContainText(namespace);
    const titles = await items.locator(".row-title").allTextContents();
    expect(titles.indexOf(rssTitle)).toBeLessThan(titles.indexOf(handTitle));
    await page.screenshot({
      path: info.outputPath("feed-desktop.png"),
      fullPage: true,
    });

    // 3. A source picked in the Sources menu shows its articles only. The
    // menu rereads the sources as it opens, so one created behind the page's
    // back can be picked at once.
    const filters = page.getByRole("group", { name: "Filter the feed" });
    await filters.getByRole("button", { name: /^Sources/ }).click();
    const sources = page.getByRole("dialog", { name: "Sources" });
    const rss = sources.getByRole("button", { name: new RegExp(`^${namespace}`) });
    await expect(rss).toBeVisible();
    const hand = sources.getByRole("button", { name: /^Added manually/ });
    await hand.click();
    await expect(list.getByText(handTitle)).toBeVisible();
    await expect(list.getByText(rssTitle)).toHaveCount(0);
    await hand.click();
    await rss.click();
    await page.keyboard.press("Escape");
    await expect(list.getByText(rssTitle)).toBeVisible();
    await expect(list.getByText(handTitle)).toHaveCount(0);
    await expect(items).toHaveCount(1);

    // 4. An item opens in the reader, without its HTML source.
    await page.getByRole("link", { name: rssTitle }).click();
    const reader = page.getByRole("complementary", { name: rssTitle });
    await expect(reader.getByTestId("canonical-text").first()).toBeVisible();
    await expect(reader).toContainText(rssBody);
    await expect(reader).not.toContainText("<");
    await page.keyboard.press("Escape");
    await filters.getByRole("button", { name: "Clear all" }).click();

    await page.setViewportSize({ width: 375, height: 812 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: info.outputPath("feed-mobile.png"),
      fullPage: true,
    });
  } finally {
    await page.request.post(`/v0/connectors/${connector_id}/disable`, {
      headers: { Origin: baseURL! },
      data: { idempotency_key: `feed-disable-${run}` },
    });
  }
});

// The Date filter reads Quivr itself: its counts and a day's articles come
// from the core's date listing, not from the articles the feed loaded.
test("the Date filter counts and lists today from Quivr", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // The page counts the days as it loads; opening the menu within 15 s reuses
  // those counts and adds what arrived since.
  const counted = page.waitForResponse((r) => new URL(r.url()).pathname === "/app/feed/days");
  await openFeed(page);
  expect((await counted).status()).toBe(200);
  const filters = page.getByRole("group", { name: "Filter the feed" });
  const dates = page.getByRole("dialog", { name: "Date" });
  const today = dates.getByRole("button", { name: /^Today/ });
  const todayCount = async () => Number(await today.locator(".menu-count").textContent());
  await filters.getByRole("button", { name: /^Date/ }).click();
  await expect(today.locator(".menu-count")).toHaveText(/^\d/);
  const before = await todayCount();
  await page.keyboard.press("Escape");
  const title = `Note of the day ${run}`;
  await openAddText(page);
  const dialog = page.getByRole("dialog", { name: "Add text" });
  await dialog.getByLabel("Your text").fill(`${title}\nA text dated by Quivr.`);
  await dialog.getByRole("button", { name: "Add to My documents" }).click();
  await expect(dialog.getByText("Text saved")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: /^Feed/ }).click();
  const list = page.getByRole("list", { name: "Latest items" });
  await expect(list.getByText(title)).toBeVisible();

  await filters.getByRole("button", { name: /^Date/ }).click();
  // Quivr counted before the text arrived: today adds it to Quivr's count.
  await expect.poll(todayCount).toBeGreaterThanOrEqual(before + 1);
  const listed = page.waitForResponse((r) => new URL(r.url()).pathname === "/app/feed/page");
  await today.click();
  const day = await listed;
  expect(day.status()).toBe(200);
  expect((await day.json()).items.map((i: { title: string }) => i.title)).toContain(title);
  await page.keyboard.press("Escape");
  await expect(list.getByText(title)).toBeVisible();
  await page.screenshot({ path: info.outputPath("feed-today.png") });
});

// The verify Corpus is shared by every spec, so an empty feed is simulated.
test("an empty feed explains how to add a source or a text", async ({
  page,
}, info) => {
  await page.route("**/app/feed", (route) =>
    route.fulfill({ json: { items: [], live: true } }),
  );
  await page.route("**/app/feed/stream", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: "retry: 60000\n\n",
    }),
  );
  await openFeed(page);
  await expect(
    page.getByRole("heading", { name: "Nothing has arrived yet." }),
  ).toBeVisible();
  await expect(page.getByText(/an RSS feed, or paste a text/)).toBeVisible();
  await page.screenshot({
    path: info.outputPath("feed-empty.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Add text" }).last().click();
  await expect(
    page.getByRole("dialog", { name: "Add text" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Add a source" }).click();
  await expect(
    page.getByRole("heading", { name: "Sources", level: 1 }),
  ).toBeAttached();
});
