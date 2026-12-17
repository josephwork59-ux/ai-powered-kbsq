import { test, expect } from "@playwright/test";

// The usage section against the real core (make verify-demo), which records
// query text and flushes its counts every 200 ms: searches made through the
// facade show up in the counts and in the top queries. Synthetic content only.
const run = Date.now().toString(36);
const query = `tide readings ${run}`;
const SEARCHES = 5;

test.beforeEach(async ({ page }) => {
  await page.request.post("/app/login", {
    data: { password: process.env.QUIVR_APP_PASSWORD || "local-browser-app" },
  });
});

test("searches made in the application appear in the usage and the frequent queries", async ({
  page,
}, info) => {
  const { corpus_id } = await (await page.request.get("/app/session")).json();
  // The same search several times, as the top bar sends it: more often than
  // any query the earlier specs typed, so it ranks in the top ten shown.
  for (let i = 0; i < SEARCHES; i++) {
    const response = await page.request.post("/v0/search", {
      // The facade takes writes from its own origin only.
      headers: { Origin: new URL(test.info().project.use.baseURL!).origin },
      data: {
        query: `  ${query.toUpperCase()} `,
        mode: "lexical",
        profile: "default",
        limit: 10,
        corpus_ids: [corpus_id],
      },
    });
    expect(response.status(), await response.text()).toBe(200);
  }

  await page.setViewportSize({ width: 1440, height: 1600 });
  const usage = page.getByRole("region", { name: "Usage" });
  const top = usage.getByRole("region", { name: "Frequent queries" });
  // The core flushes its counts every 200 ms, but the facade caches a read
  // for 10 s and an earlier spec may have read this one: reload until the
  // counts show, at worst about 11 s, leaving the rest of the 15 s budget.
  await expect(async () => {
    await page.goto("/?view=admin");
    await page.getByRole("tab", { name: "Usage" }).click();
    await expect(
      top
        .getByRole("listitem")
        .filter({ hasText: query })
        .locator(".usage-query-count"),
    ).toHaveText(new RegExp(`^${SEARCHES}\\s*times$`), { timeout: 2000 });
  }).toPass({ timeout: 12000 });
  const searches = usage.getByRole("region", { name: "Searches" });
  await expect(
    searches
      .getByRole("table", { name: /response times by mode/ })
      .getByRole("row", { name: /Exact words/ }),
  ).toBeVisible();
  // Every read of the section is relayed: documents per source and alerts too.
  await expect(
    usage.getByRole("region", { name: "Documents received" }),
  ).toContainText(/\d documents? /);
  await expect(
    usage.getByRole("region", { name: "Alerts triggered" }),
  ).toContainText(/\d articles? caught/);
  await usage.screenshot({ path: info.outputPath("usage-stack.png") });
});
