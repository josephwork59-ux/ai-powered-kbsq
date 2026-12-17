import { test, expect, type Page } from "@playwright/test";

// Alerts on the real local stack: the alerts plugin decides every new article
// of the demo corpus. Each run writes its own id into its query and its
// articles, so other tests' texts never match. Described alerts are judged by
// the fake System One server (alerts.fake_system_one), never by TypeSafe.
const FEEDS = process.env.QUIVR_DEMO_FEEDS_URL || "";
const run = `r${Date.now().toString(36)}`;

test.skip(!FEEDS, "needs the local test feeds (make verify-demo)");

test.beforeEach(async ({ page }) => {
  await page.request.post("/demo/login", {
    data: { password: process.env.QUIVR_DEMO_PASSWORD || "local-browser-demo" },
  });
});

// The facade takes mutations from its own origin only, like the app sends them.
const sameOrigin = (page: Page) => ({ Origin: new URL(page.url()).origin });

/** Adds a text through the facade, as the "Ajouter du texte" dialog does, and waits until it is searchable. */
async function addText(page: Page, text: string, enriched = false) {
  const { corpus_id } = await (await page.request.get("/demo/session")).json();
  const key = `alert-${run}-${Math.random().toString(36).slice(2)}`;
  const receipt = await (
    await page.request.post("/v0/records", {
      headers: sameOrigin(page),
      data: {
        idempotency_key: key,
        source: { corpus_id, namespace: "web-demo", record_key: key },
        content: { kind: "text", text },
      },
    })
  ).json();
  await expect
    .poll(
      async () => {
        const status = await (
          await page.request.get(`/v0/ingestion-receipts/${receipt.receipt_id}`)
        ).json();
        if (status.availability?.searchable !== true) return false;
        if (!enriched) return true;
        const version = await (
          await page.request.get(`/v0/records/${receipt.record_id}/versions/${status.version_id}`)
        ).json();
        return Boolean(version.steps?.enriched_at);
      },
    )
    .toBe(true);
}

const alertRow = (page: Page, name: string) =>
  page
    .getByRole("table", { name: "Alerts" })
    .getByRole("row")
    .filter({ hasText: name });

test("une alerte par mots-clés montre ce qu’elle a trouvé, puis se met en pause, se modifie et se supprime", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/?view=alerts");
  await addText(page, `Orage de grêle sur la côte ${run}, avant la création de l’alerte.`);
  // The form opens in a panel from the page's button.
  await page.getByRole("button", { name: "New alert" }).click();
  await expect(
    page.getByRole("heading", { name: "New alert" }),
  ).toBeVisible();

  // A query with groups is written in the advanced field, read as it is
  // typed; a mistake is explained before saving.
  await page.getByRole("button", { name: "Write an advanced query" }).click();
  const query = page.getByLabel("Advanced query");
  await query.fill("orage AND");
  await expect(page.locator("#alert-query-preview")).toHaveAttribute(
    "data-state",
    "invalid",
  );
  await query.fill(`${run} AND introuvable`);
  await expect(page.locator(".alert-preview-title")).toHaveText(/^Aucun sur les \d+ derniers$/);
  await query.fill(`${run} AND (orage OR grêle) NOT football`);
  const preview = page.locator("#alert-query-preview");
  await expect(preview).toHaveAttribute("data-state", "valid");
  await expect(preview.locator(".keyword")).toHaveText([
    run,
    "orage",
    "grêle",
    "football",
  ]);
  await expect(page.locator(".alert-preview-title")).toHaveText(/^1 article sur les \d+ derniers$/);
  await expect(page.getByRole("list", { name: "Articles that would have been caught" })).toContainText(`Orage de grêle sur la côte ${run}`);
  const name = `Orages ${run}`;
  await page.getByLabel("Alert name").fill(name);
  await page.screenshot({
    path: info.outputPath("alerts-compose.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Create the alert" }).click();
  const row = alertRow(page, name);
  await expect(row.getByTestId("alert-count")).toHaveText("0");
  // Saving closes the panel.
  await expect(page.getByRole("form", { name: "New alert" })).toHaveCount(0);

  // Only articles arriving after the alert count: a text without the words,
  // then one with them, then an RSS source with one article of each kind.
  await addText(page, `Le marché aux fleurs du port ${run} rouvre samedi.`);
  await addText(
    page,
    `Orage de grêle sur le port ${run} : les quais restent fermés jusqu’à demain.`,
  );
  const { corpus_id } = await (await page.request.get("/demo/session")).json();
  const source = await page.request.post("/v0/connectors", {
    headers: sameOrigin(page),
    data: {
      idempotency_key: `alerts-feed-${run}`,
      corpus_id,
      source_namespace: `vigie-${run}`,
      kind: "rss",
      config: { url: `${FEEDS}/feeds/alerts.xml?run=${run}` },
    },
  });
  expect(source.status()).toBe(201);

  // Both matches show live on the list, then on the alert's page, with the
  // words that matched and where.
  await expect(row.getByTestId("alert-count")).toHaveText("2");
  await row.getByRole("button", { name, exact: true }).click();
  await expect(page.getByRole("heading", { name, level: 2 })).toBeVisible();
  const caught = page.getByRole("list", { name: "Articles found" });
  const typed = caught
    .locator(".caught")
    .filter({ hasText: `Orage de grêle sur le port ${run}` });
  const fed = caught
    .locator(".caught")
    .filter({ hasText: `Grêle et orage sur le vignoble ${run}` });
  await expect(typed.locator(".caught-source")).toContainText(
    "Added manually",
  );
  await expect(typed.getByRole("list", { name: "Words found" })).toContainText(
    "orage dans le texte",
  );
  await expect(fed.locator(".caught-source")).toContainText(`vigie-${run}`);
  await expect(fed.getByRole("list", { name: "Words found" })).toContainText(
    "orage dans le titre et le texte",
  );
  await expect(caught.locator(".caught")).toHaveCount(2);
  await expect(caught).not.toContainText("flower market");
  await page.screenshot({
    path: info.outputPath("alerts-detail.png"),
    fullPage: true,
  });

  // Opening an article shows the whole text in the reader, over the alert's
  // page, with why the alert caught it.
  await fed.getByRole("button").first().click();
  const reader = page.getByRole("complementary", {
    name: new RegExp(`Grêle et orage sur le vignoble ${run}`),
  });
  await expect(reader).toContainText("couché les vignes");
  await expect(
    reader.getByRole("list", { name: "Why this article" }),
  ).toContainText(`Caught by your alert “${name} »`);
  await expect(page.getByRole("heading", { name, level: 2 })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(reader).toHaveCount(0);
  await page
    .getByRole("navigation", { name: "Sections" })
    .getByRole("link", { name: /^Fil/ })
    .click();

  // In the feed, the caught articles carry the alert; the others do not.
  const feed = page.getByRole("list", { name: "Latest items" });
  const marked = (text: string) =>
    feed
      .getByRole("listitem")
      .filter({ hasText: text })
      .getByRole("list", { name: "Alerts triggered" });
  await expect(marked(`Orage de grêle sur le port ${run}`)).toHaveText(name);
  await expect(marked(`Grêle et orage sur le vignoble ${run}`)).toHaveText(
    name,
  );
  await expect(
    feed
      .getByRole("listitem")
      .filter({ hasText: `Le marché aux fleurs du port ${run}` }),
  ).toBeVisible();
  await expect(marked(`Le marché aux fleurs du port ${run}`)).toHaveCount(0);
  await page.screenshot({
    path: info.outputPath("alerts-feed.png"),
    fullPage: true,
  });
  await page
    .getByRole("navigation", { name: "Sections" })
    .getByRole("link", { name: /^Alertes/ })
    .click();
  await row.getByRole("button", { name, exact: true }).click();
  await expect(page.getByRole("heading", { name, level: 2 })).toBeVisible();

  // Pause, resume, edit (applies to later articles) and delete.
  const actions = page.getByRole("group", { name: "Alert actions" });
  const active = actions.getByRole("switch", { name: "Alert on" });
  await active.click();
  await expect(active).toHaveAttribute("aria-checked", "false");
  await expect(row.locator(".alert-state")).toHaveText("Paused");
  await active.click();
  await expect(row.locator(".alert-state")).toHaveText("Active");

  // The alert fits the guided form, so it opens there.
  await actions.getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("form", { name: "Edit the alert" });
  await expect(edit.getByLabel("At least one of these words")).toHaveValue("orage grêle");
  await edit.getByLabel("All of these words").fill(`${run} tempête`);
  await edit.getByLabel("At least one of these words").fill("");
  await edit.getByLabel("None of these words").fill("");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".alert-sheet .sheet-rule .kw")).toHaveText([
    run,
    "tempête",
  ]);
  await expect(caught.locator(".caught")).toHaveCount(2);

  await actions
    .getByRole("button", { name: `More actions for ${name}` })
    .click();
  await actions.getByRole("menuitem", { name: "Delete" }).click();
  await page
    .getByRole("group", { name: "Confirm deletion" })
    .getByRole("button", { name: "Delete permanently" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Alerts", level: 1 }),
  ).toBeVisible();
  await expect(alertRow(page, name)).toHaveCount(0);
});

test("une alerte décrite en langage courant trouve un article formulé autrement, avec son score", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/?view=alerts");
  await addText(page, `Les dockers cessent le travail au port ${run}, avant la création de l’alerte : un débrayage bloque les navires.`, true);
  await page.getByRole("button", { name: "New alert" }).click();
  await page
    .getByRole("group", { name: "Alert type" })
    .getByRole("button", { name: "A described topic" })
    .click();
  await expect(page.locator("#alert-described-note")).toContainText(
    "The text of articles is sent to this external service.",
  );
  await page
    .getByLabel("Describe the topic in a sentence")
    .fill("Des grèves dans les ports");
  await page.getByRole("button", { name: "Test on the latest articles" }).click();
  await expect(page.getByRole("list", { name: "Articles that would have been caught" })).toContainText(
    `Les dockers cessent le travail au port ${run}, avant la création`,
  );
  const name = `Ports ${run}`;
  await page.getByLabel("Alert name").fill(name);
  await page.screenshot({
    path: info.outputPath("alerts-described-compose.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Create the alert" }).click();
  const row = alertRow(page, name);
  // The new alert is selected: its sheet says what it looks for.
  await expect(page.locator(".alert-sheet .rule-quote")).toHaveText(
    "« Des grèves dans les ports »",
  );

  // No shared keyword: the classifier judges the meaning of each new article.
  await addText(page, `Le marché aux fleurs ${run} rouvre samedi.`);
  await addText(
    page,
    `Les dockers cessent le travail au port ${run} : un débrayage bloque les navires.`,
  );
  await row.getByRole("button", { name, exact: true }).click();
  await expect(page.getByRole("heading", { name, level: 2 })).toBeVisible();
  const caught = page.getByRole("list", { name: "Articles found" });
  const item = caught
    .locator(".caught")
    .filter({ hasText: `Les dockers cessent le travail au port ${run}` });
  await expect(item.getByTestId("caught-score")).toHaveText("Score 0,92");
  // What the score means, and the alert's threshold, on hover or focus.
  await expect(item.getByRole("tooltip")).toContainText("Very relevant");
  await expect(item.getByRole("tooltip")).toContainText("dépasse 0,50");
  await expect(caught).not.toContainText(`flower market ${run}`);
  await page.screenshot({
    path: info.outputPath("alerts-described-detail.png"),
    fullPage: true,
  });

  // A described alert is edited and deleted like a keyword alert.
  const actions = page.getByRole("group", { name: "Alert actions" });
  await actions.getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("form", { name: "Edit the alert" });
  await edit
    .getByLabel("Describe the topic in a sentence")
    .fill("Des inondations après de fortes pluies");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".alert-sheet .rule-quote")).toHaveText(
    "« Des inondations après de fortes pluies »",
  );
  await actions
    .getByRole("button", { name: `More actions for ${name}` })
    .click();
  await actions.getByRole("menuitem", { name: "Delete" }).click();
  await page
    .getByRole("group", { name: "Confirm deletion" })
    .getByRole("button", { name: "Delete permanently" })
    .click();
  await expect(alertRow(page, name)).toHaveCount(0);
});

test("sans classifieur, la page ne propose que les mots-clés et dit pourquoi", async ({
  page,
}) => {
  // The deployment's answer as a facade without DEMO_DESCRIBED_ALERTS gives it.
  await page.route("**/demo/alerts", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), described: false },
    });
  });
  await page.goto("/?view=alerts");
  await page.getByRole("button", { name: "New alert" }).click();
  await expect(page.getByLabel("All of these words")).toBeVisible();
  await expect(page.getByRole("group", { name: "Alert type" })).toHaveCount(
    0,
  );
  await expect(page.locator(".alert-kind-off")).toContainText(
    "ne sont pas activées sur ce déploiement",
  );
  // The app reads the list twice on load; the second fetch may still be in flight.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
