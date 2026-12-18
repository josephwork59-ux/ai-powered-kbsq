import { test, expect, type Page } from "@playwright/test";

// "Add text" is a card on the Sources tab: the rail link keeps the page loaded.
async function openAddText(page: Page) {
  await page.getByRole("link", { name: /^Sources/ }).click();
  await page.getByRole("button", { name: /^Add text/ }).click();
}

test("add some text, find it again and read the exact source", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  // Served over plain HTTP outside localhost, a browser has no
  // crypto.randomUUID; the forms must still make their keys (THE-2356).
  await page.addInitScript(() => {
    Object.defineProperty(Crypto.prototype, "randomUUID", { value: undefined });
  });
  const stamp = `Test statement ${Date.now()}`;
  const source = `In Marseille, ferries to Corsica are running normally.\n\nThe ship Étoile 🌟 resumes its crossings after inspection. ${stamp}.`;
  await page.goto("/");
  // Verification always sets a password, so the page asks for it.
  const password = process.env.QUIVR_APP_PASSWORD;
  if (password) {
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Open My documents" }).click();
  }
  await expect(page.getByRole("link", { name: /^Sources/ })).toBeVisible();
  await page.screenshot({
    path: info.outputPath("desktop-home.png"),
    fullPage: true,
  });
  await openAddText(page);
  const dialog = page.getByRole("dialog", { name: "Add text" });
  await expect(
    dialog.getByRole("button", { name: "Add to My documents" }),
  ).toBeDisabled();
  await dialog.getByLabel("Your text").fill(source);
  await dialog.getByRole("button", { name: "Add to My documents" }).click();
  await expect(
    dialog.getByText("Available for search", { exact: true }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Read the document" }).click();
  await expect(page.getByTestId("canonical-text")).toHaveText(source);
  expect(await page.getByTestId("canonical-text").textContent()).toBe(source);
  await page.keyboard.press("Escape");
  // Search is typed in the top bar; results replace the feed.
  await page
    .getByRole("searchbox", { name: "Search the feed" })
    .fill("ferries Corsica");
  await expect(
    page.getByRole("heading", { name: /^[1-9]\d*\+? articles? for “ferries Corsica”$/ }),
  ).toBeVisible();
  await expect(page.locator(".row").first()).toContainText("ferries to Corsica");
  await page.screenshot({
    path: info.outputPath("desktop-results.png"),
    fullPage: true,
  });
  await page.locator(".row-link").first().click();
  await expect(page.getByTestId("canonical-text")).toContainText(stamp);
  await page.screenshot({
    path: info.outputPath("desktop-document.png"),
    fullPage: true,
  });
  await page.keyboard.press("Escape");
  await expect(page.locator(".row-link").first()).toBeFocused();
});
