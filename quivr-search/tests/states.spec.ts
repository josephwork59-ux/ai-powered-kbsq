import { test, expect, type Page } from "@playwright/test";

// "Add text" is a card on the Sources tab: the rail link keeps the page loaded.
async function openAddText(page: Page) {
  await page.getByRole("link", { name: /^Sources/ }).click();
  await page.getByRole("button", { name: /^Add text/ }).click();
}

test.beforeEach(async ({ page }) => {
  await page.request.post("/app/login", {
    data: { password: process.env.QUIVR_APP_PASSWORD || "local-browser-app" },
  });
  await page.goto("/");
  await expect(page.getByRole("link", { name: /^Sources/ })).toBeVisible();
});

test("dark mobile, keyboard and draft", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({
    path: info.outputPath("mobile-dark.png"),
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.keyboard.press("/");
  await expect(page.getByRole("searchbox")).toBeFocused();
  await openAddText(page);
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Your text").fill("Draft to keep 🌟");
  await page.screenshot({
    path: info.outputPath("mobile-add.png"),
    fullPage: true,
  });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: /^Add text/ })).toBeFocused();
  // The reload stays on the Sources tab, whose card reopens the draft.
  await page.reload();
  await page.getByRole("button", { name: /^Add text/ }).click();
  await expect(dialog.getByLabel("Your text")).toHaveValue(
    "Draft to keep 🌟",
  );
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
});

test("empty search, network failure and explicit recovery", async ({
  page,
}, info) => {
  // Exact words only: "Similar ideas" off.
  await page.getByRole("searchbox").fill("unfindableword" + Date.now());
  await page.getByRole("switch", { name: "Similar ideas" }).click();
  await expect(page.getByText("No articles mention this.")).toBeVisible();
  await page.route("**/v0/search", (route) => route.abort());
  await page.getByRole("searchbox").fill("ferries");
  await expect(page.getByRole("alert")).toBeVisible();
  await page.screenshot({
    path: info.outputPath("search-error.png"),
    fullPage: true,
  });
  await page.unroute("**/v0/search");
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: /articles? for “ferries”/ }),
  ).toBeVisible();
});

test("a submission whose answer is lost is replayed without a second addition", async ({
  page,
}) => {
  await openAddText(page);
  await page
    .getByLabel("Your text")
    .fill("A lost network answer must not duplicate this text.");
  const ids: string[] = [];
  let first = true;
  await page.route("**/v0/records", async (route) => {
    ids.push(route.request().postDataJSON().idempotency_key);
    if (first) {
      first = false;
      await route.fetch();
      await route.abort();
    } else await route.continue();
  });
  await page.getByRole("button", { name: "Add to My documents" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Add to My documents" }).click();
  await expect(page.getByText("Text saved")).toBeVisible();
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
});

test("unavailable draft storage does not block an addition", async ({
  page,
}) => {
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("Storage unavailable", "QuotaExceededError");
    };
  });
  await openAddText(page);
  await page
    .getByLabel("Your text")
    .fill("A browser without local storage can add this text.");
  await expect(page.getByRole("status").filter({ hasText: "will not keep this draft" })).toBeVisible();
  await page.getByRole("button", { name: "Add to My documents" }).click();
  await expect(page.getByText("Text saved")).toBeVisible();
});

test("a blocked enrichment keeps keyword search without announcing a wait", async ({
  page,
}) => {
  // Supported receipt state injected at the public HTTP boundary; no core internals mocked.
  await page.route("**/v0/records", (route) =>
    route.fulfill({
      json: {
        receipt_id: "fixture",
        state: "resolved",
        outcome: "created",
        source: route.request().postDataJSON().source,
        record_id: "record",
        version_id: "version",
        availability: { searchable: true, state: "retrieval_ready", is_current: true },
        processing: { state: "blocked" },
        diagnostics: [{ code: "derivation_conflict", message: "Conflicting derivation output", retryable: false }],
      },
    }),
  );
  await openAddText(page);
  await page
    .getByLabel("Your text")
    .fill("Text whose search by meaning is blocked.");
  await page.getByRole("button", { name: "Add to My documents" }).click();
  await expect(
    page.getByText("Available for search", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Keyword search is still available. Search by meaning could not be prepared.",
    ),
  ).toBeVisible();
  await expect(page.getByText(/is still being prepared/)).toHaveCount(0);
});
