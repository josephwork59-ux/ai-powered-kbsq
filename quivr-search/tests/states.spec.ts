import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.request.post("/demo/login", {
    data: { password: process.env.QUIVR_DEMO_PASSWORD || "local-browser-demo" },
  });
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Add text", exact: true }),
  ).toBeVisible();
});

test("mobile sombre, clavier et brouillon", async ({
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
  await page
    .getByRole("button", { name: "Add text", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Your text").fill("Brouillon à conserver 🌟");
  await page.screenshot({
    path: info.outputPath("mobile-add.png"),
    fullPage: true,
  });
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Add text", exact: true }),
  ).toBeFocused();
  await page.reload();
  await page
    .getByRole("button", { name: "Add text", exact: true })
    .click();
  await expect(dialog.getByLabel("Your text")).toHaveValue(
    "Brouillon à conserver 🌟",
  );
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
});

test("recherche vide, panne réseau et reprise explicite", async ({
  page,
}, info) => {
  // Exact words only: "Idées proches" off.
  await page.getByRole("searchbox").fill("motintrouvable" + Date.now());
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
    page.getByRole("heading", { name: /articles? sur « ferries »/ }),
  ).toBeVisible();
});

test("un envoi dont la réponse est perdue se rejoue sans nouvel ajout", async ({
  page,
}) => {
  await page
    .getByRole("button", { name: "Add text", exact: true })
    .click();
  await page
    .getByLabel("Your text")
    .fill("Une réponse réseau perdue ne doit pas dupliquer ce texte.");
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

test("le stockage de brouillon indisponible ne bloque pas un ajout", async ({
  page,
}) => {
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("Storage unavailable", "QuotaExceededError");
    };
  });
  await page
    .getByRole("button", { name: "Add text", exact: true })
    .click();
  await page
    .getByLabel("Your text")
    .fill("Un navigateur sans stockage local peut ajouter ce texte.");
  await expect(page.getByRole("status").filter({ hasText: "ne conserve pas ce brouillon" })).toBeVisible();
  await page.getByRole("button", { name: "Add to My documents" }).click();
  await expect(page.getByText("Text saved")).toBeVisible();
});

test("un enrichissement bloqué conserve la recherche lexicale sans annoncer une attente", async ({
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
  await page
    .getByRole("button", { name: "Add text", exact: true })
    .click();
  await page
    .getByLabel("Your text")
    .fill("Texte dont la recherche par sens est bloquée.");
  await page.getByRole("button", { name: "Add to My documents" }).click();
  await expect(
    page.getByText("Available for search", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Keyword search is still available. Search by meaning could not be prepared.",
    ),
  ).toBeVisible();
  await expect(page.getByText(/se prépare encore/)).toHaveCount(0);
});
