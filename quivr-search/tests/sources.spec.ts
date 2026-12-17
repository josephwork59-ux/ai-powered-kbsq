import { test, expect, type Locator, type Page } from "@playwright/test";

// Feeds come from the local test site started by scripts/demo.py
// (scripts/fake_feeds.py); the browser tests never reach the internet.
const FEEDS = process.env.QUIVR_APP_FEEDS_URL || "";
const run = Date.now().toString(36);

test.skip(!FEEDS, "needs the local test feeds (make verify-demo)");

test.beforeEach(async ({ page }) => {
  await page.request.post("/app/login", {
    data: { password: process.env.QUIVR_APP_PASSWORD || "local-browser-app" },
  });
});

const addressField = (page: Page) => page.getByLabel("Site address");

// The page, with the dialog that adds a source open.
async function openSources(page: Page) {
  await page.goto("/?view=sources");
  await expect(
    page.getByRole("heading", { name: "Sources", level: 1 }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Add a source", exact: true }).click();
  await expect(addressField(page)).toBeFocused();
}

// Enter looks the address up at once (typing alone looks it up after a pause).
async function discover(page: Page, address: string) {
  await addressField(page).fill(address);
  await addressField(page).press("Enter");
}

const addForm = (page: Page) =>
  page.getByRole("form", { name: "Add a source" });
const intervals = (page: Page) =>
  page.getByRole("group", { name: "Check for new items every…" });

const row = (page: Page, name: string) =>
  page
    .getByRole("list", { name: "Sources" })
    .getByRole("listitem")
    .filter({ has: page.getByRole("button", { name, exact: true }) });

/** A source's Connector Instance as the core reports it, through the facade. */
const instance = async (page: Page, id: string) => {
  const answer = await page.request.get(`/v0/connectors/${id}`);
  return answer.ok() ? await answer.json() : answer.status();
};
const shown = (source: Locator) => source.getAttribute("data-connector") as Promise<string>;

test("pasting the address of a site finds its feed, whose articles become searchable", async ({
  page,
}, info) => {
  await openSources(page);
  await page.screenshot({ path: info.outputPath("sources-empty.png") });
  await discover(page, `${FEEDS}/site/?run=${run}`);
  const confirm = addForm(page);
  await expect(confirm.getByText("Feed found")).toBeVisible();
  const name = `The Example Journal — Top stories ${run}`;
  await expect(confirm.getByLabel("Source name")).toHaveValue(name);
  await expect(
    intervals(page).locator('button[aria-pressed="true"]'),
  ).toHaveCount(1);
  await page.screenshot({
    path: info.outputPath("sources-confirm.png"),
    fullPage: true,
  });
  await confirm.getByRole("button", { name: "Start collecting" }).click();

  const source = row(page, name);
  await expect(source).toBeVisible();
  // Added: the dialog closes on the new card.
  await expect(addForm(page)).toHaveCount(0);
  // Health follows the first run live: active, with the last article time.
  await expect(source.locator('[data-state="active"]')).toBeVisible();
  await expect(source.getByText("Latest article")).toBeVisible();
  await expect(source.getByText("No articles yet")).toHaveCount(0);
  await page.screenshot({
    path: info.outputPath("sources-list.png"),
    fullPage: true,
  });

  // The articles soon become searchable.
  await expect(async () => {
    await page.goto("/?q=lighthouse%20keepers%20ochre&mode=lexical");
    await expect(page.locator(".row").first()).toContainText("shade of ochre", {
      timeout: 3000,
    });
  }).toPass({ timeout: 10000 });
});

test("a site that announces several feeds lets the user choose which one to follow", async ({
  page,
}) => {
  await openSources(page);
  await discover(page, `${FEEDS}/multi/?run=${run}`);
  const confirm = addForm(page);
  const choices = confirm.getByRole("group", { name: /2 feeds found/ });
  await expect(choices.getByRole("radio")).toHaveCount(2);
  await choices.getByRole("radio", { name: /Technology/ }).check();
  const name = `The Example Review — Technology ${run}`;
  await expect(confirm.getByLabel("Source name")).toHaveValue(name);
  await confirm.getByRole("button", { name: "Start collecting" }).click();
  const source = row(page, name);
  // The card shows no address; its name's tooltip has the feed followed.
  await expect(source.getByRole("button", { name, exact: true })).toHaveAttribute(
    "title",
    /\/feeds\/tech\.atom/,
  );
  await expect(source.locator('[data-state="active"]')).toBeVisible();
});

test("a private, broken or feedless address gets a clear error", async ({
  page,
}, info) => {
  await openSources(page);
  const alert = page.getByRole("alert");
  await discover(page, "http://10.0.0.1/feed.xml");
  await expect(alert).toContainText("private or local network");
  await expect(alert).toBeFocused();
  await page.screenshot({ path: info.outputPath("sources-private.png") });
  await discover(page, "http://169.254.169.254/latest/meta-data");
  await expect(alert).toContainText("private or local network");
  await discover(page, `${FEEDS}/missing/`);
  await expect(alert).toContainText("does not exist");
  await discover(page, `${FEEDS}/plain/`);
  await expect(alert).toContainText("No RSS or Atom feed");
  await discover(page, "http://");
  await expect(alert).toContainText("full web address");
  await expect(
    page.getByRole("button", { name: "Start collecting" }),
  ).toBeDisabled();
});

// That a disabled instance is never polled again is the core's
// (internal/connectors/acquire_test.go); this checks that the buttons drive
// it, as the core reports it.
test("pausing stops the collection, resuming restarts it, removing hides the source", async ({
  page,
}, info) => {
  const feed = `${run}-pause`;
  await openSources(page);
  await discover(page, `${FEEDS}/feeds/ticker.xml?run=${feed}`);
  const confirm = addForm(page);
  const name = `Example continuous feed ${feed}`;
  await confirm.getByLabel("Source name").fill(name);
  // The shortest interval this deployment allows (1 s in the test stack).
  await intervals(page).getByRole("button").first().click();
  await confirm.getByRole("button", { name: "Start collecting" }).click();
  const source = row(page, name);
  const first = await shown(source);
  await expect.poll(async () => (await instance(page, first)).health?.last_success_at).toBeTruthy();

  await source.getByRole("button", { name: `Pause ${name}` }).click();
  await expect(source.locator('[data-state="paused"]')).toBeVisible();
  await expect(
    source.getByRole("button", { name: `Resume ${name}` }),
  ).toBeFocused();
  expect(await instance(page, first)).toMatchObject({
    enabled: false,
    health: { state: "disabled" },
  });
  await page.screenshot({
    path: info.outputPath("sources-paused.png"),
    fullPage: true,
  });

  // Resuming is the same row, collecting again: a new instance that polls.
  await source.getByRole("button", { name: `Resume ${name}` }).click();
  await expect(source.locator('[data-state="paused"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name, exact: true })).toHaveCount(1);
  const resumed = await shown(source);
  expect(resumed).not.toBe(first);
  await expect.poll(async () => (await instance(page, resumed)).health?.last_success_at).toBeTruthy();
  expect(await instance(page, resumed)).toMatchObject({ enabled: true });

  // Removing asks first, stops collection and survives a reload.
  await source.getByRole("button", { name: `More actions for ${name}` }).click();
  await source.getByRole("menuitem", { name: "Remove" }).click();
  await source
    .getByRole("group", { name: `Remove ${name}` })
    .getByRole("button", { name: "Yes, remove" })
    .click();
  await expect(row(page, name)).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Sources" })).toBeFocused();
  // Every instance of the source is hidden, the one collecting included.
  expect(await instance(page, resumed)).toBe(404);
  expect(await instance(page, first)).toBe(404);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Sources", level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole("list", { name: "Sources" })).toBeVisible();
  await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
});

test("dark mobile: the choice of the feeds found fits in the screen", async ({ page }, info) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await openSources(page);
  await discover(page, `${FEEDS}/multi/?run=${run}-mobile`);
  await expect(page.getByRole("group", { name: /feeds found/ })).toBeVisible();
  await page.screenshot({
    path: info.outputPath("mobile-dark-sources-pick.png"),
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
