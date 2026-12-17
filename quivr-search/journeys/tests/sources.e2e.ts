import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { WRITES_ONLY_LOCALLY, runWord, writable } from '../support/target.ts';

// Journeys 5 and 6 of Spec 26. Discovery, intervals, errors and health rules
// are owned by quivr-search/tests/sources.spec.ts and connectors.spec.ts.
test('the Sources tab lists the demo’s sources', { session: 'demo', tags: ['live'] }, async ({ app, screen }) => {
  await app.open('/?view=sources');
  await expect(screen.getByRole('heading', { name: 'Sources', level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(screen.getByRole('list', 'Sources').getByRole('listitem').first()).toBeVisible({ timeout: 15_000 });
  await app.screenshot('sources');
});

test('a source from the local test site is added, then removed', { session: 'demo', tags: ['local'] }, async ({ app, screen }) => {
  const feeds = process.env.QUIVR_DEMO_FEEDS_URL;
  test.skip(!writable(app.baseUrl) || !feeds, `${WRITES_ONLY_LOCALLY}, with QUIVR_DEMO_FEEDS_URL`);
  const name = `Journal ${runWord()}`;
  // The test site numbers its synthetic sources; one of its own keeps this source apart.
  const site = 100 + Math.floor(Math.random() * 900);
  await app.open('/?view=sources');
  await screen.getByRole('button', 'Add a source').tap();
  const address = screen.getByLabel('Site address');
  await address.fill(`${feeds}/feeds/bulk.xml?source=${site}&items=3`);
  await address.press('Enter');
  const form = screen.getByRole('form', 'Add a source');
  await expect(form.getByText('Feed found')).toBeVisible({ timeout: 15_000 });
  await form.getByLabel('Source name').fill(name);
  await form.getByRole('button', 'Start collecting').tap();

  const card = screen.getByRole('list', 'Sources').getByRole('listitem').filter({ hasText: name });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole('button', `More actions for ${name}`).tap();
  await card.getByRole('menuitem', 'Remove').tap();
  await card.getByRole('group', `Remove ${name}`).getByRole('button', 'Yes, remove').tap();
  await expect(card).toHaveCount(0);
});
