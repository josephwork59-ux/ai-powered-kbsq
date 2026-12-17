import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { resultsFor } from '../support/headline.ts';
import { WRITES_ONLY_LOCALLY, runWord, writable } from '../support/target.ts';

// Journey 9 of Spec 26: a pasted note is found by search. The form's rules
// are owned by quivr-search/tests/demo.spec.ts and feed.spec.ts.
test('a pasted note is found by search', { session: 'demo', tags: ['local'] }, async ({ app, screen }) => {
  test.skip(!writable(app.baseUrl), WRITES_ONLY_LOCALLY);
  const word = runWord();
  await app.open('/');
  await screen.getByRole('button', 'Add text').first().tap();
  const dialog = screen.getByRole('dialog', 'Add text');
  await dialog.getByLabel('Your text').fill(`Note ${word}\nUne note collée par un parcours de test.`);
  await dialog.getByRole('button', 'Add to My documents').tap();
  await expect(dialog.getByText('Available for search')).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', 'Fermer l’ajout de texte').tap();

  const box = screen.getByRole('searchbox', 'Search the feed');
  await box.fill(word);
  await box.press('Enter');
  await expect(screen.getByRole('heading', resultsFor(word))).toBeVisible({ timeout: 15_000 });
});
