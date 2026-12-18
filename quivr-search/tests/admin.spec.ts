import { test, expect, type Page } from "@playwright/test";

// "Add text" is a card on the Sources tab: the rail link keeps the page loaded.
async function openAddText(page: Page) {
  await page.getByRole("link", { name: /^Sources/ }).click();
  await page.getByRole("button", { name: /^Add text/ }).click();
}

// The Admin tab against the real core (make verify-demo): a text added by
// hand shows up in the live flow, advances until it is searchable and opens its
// timeline; the documents stored read the engine's count. Synthetic content only.
const run = Date.now().toString(36);
const title = `Tracking reading ${run}`;

test.beforeEach(async ({ page }) => {
  await page.request.post("/app/login", {
    data: { password: process.env.QUIVR_APP_PASSWORD || "local-browser-app" },
  });
});

test("an added text goes through the live flow until searchable, then opens its journey", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?view=admin");
  await expect(
    page.getByRole("heading", { name: "Admin", level: 1 }),
  ).toBeVisible();
  await expect(page.locator(".admin-live")).toHaveText("Live");

  await openAddText(page);
  const dialog = page.getByRole("dialog", { name: "Add text" });
  await dialog
    .getByLabel("Your text")
    .fill(`${title}\nA text pasted to follow its steps.`);
  await dialog.getByRole("button", { name: "Add to My documents" }).click();
  await expect(dialog.getByText("Text saved")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: /^Admin/ }).click();

  // Back on Admin without a reload, the row is listed and fills in step by step.
  const row = page
    .getByRole("list", { name: "Latest documents" })
    .getByRole("button")
    .filter({ hasText: title });
  await expect(row).toBeVisible();
  await expect(row).toContainText(/searchable: in \d/);
  await expect(row).toContainText("By hand");
  await page.screenshot({
    path: info.outputPath("admin-flow.png"),
    fullPage: true,
  });

  // Its timeline opens beside the flow, with each step's duration.
  await row.click();
  const panel = page.getByRole("complementary", { name: title });
  await expect(panel.getByText("Searchable in")).toBeVisible();
  const steps = panel
    .getByRole("list", { name: "Steps" })
    .getByRole("listitem");
  await expect(steps.filter({ hasText: "Split" })).toHaveAccessibleName(
    /Split: \d/,
  );
  await expect(steps.filter({ hasText: "Searchable" })).toHaveAccessibleName(
    /Searchable: \d/,
  );
  await page.screenshot({
    path: info.outputPath("admin-timeline.png"),
    fullPage: true,
  });

  // Escape closes it and gives the focus back to the row.
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(row).toBeFocused();

  // The documents stored read the engine's count. Other specs share the
  // Corpus and totals are cached 30 s, so this text is not singled out.
  await page.getByRole("tab", { name: "Stored" }).click();
  const stored = page.getByRole("region", { name: "Stored documents" });
  await expect(stored.locator(".usage-figure").first()).toContainText(
    /^[1-9][\d\s]*documents? stored/,
  );
});
