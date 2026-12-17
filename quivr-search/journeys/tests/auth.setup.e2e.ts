import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { appPassword } from '../support/password.ts';

// Signs in once for every journey. The runner posts the password itself and
// hands the browser the session cookie: the model and the page never see the
// password, and screenshots stay available, which a password typed into the
// page would withhold for the rest of the run. The password form is owned by
// quivr-search/tests/demo.spec.ts, wrong passwords by tests/access.spec.ts.
test.setup('sign in to the app', { sessions: ['home'] }, async ({ app, browser, screen, session }) => {
  const base = app.baseUrl!;
  // Opened first so that an app that is not running fails here, naming its address.
  await app.open('/');
  const password = appPassword(new URL(base).origin);
  if (password) {
    const login = new URL('/app/login', base);
    const response = await fetch(login, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    if (!response.ok) throw new Error(`POST ${login} answered ${response.status}: check the app password`);
    const cookie = response.headers.getSetCookie().find((header) => header.startsWith('quivr_app='));
    if (!cookie) throw new Error(`POST ${login} set no quivr_app cookie`);
    const value = cookie.split(';')[0].slice('quivr_app='.length);
    // Set by url, the cookie is Secure exactly when the app is served over https.
    await browser.setCookies([{ url: base, name: 'quivr_app', value, httpOnly: true, sameSite: 'Strict' }]);
    await app.open('/');
  }
  const fil = screen.getByRole('navigation', 'Sections').getByRole('link', 'Feed');
  try {
    await expect(fil).toHaveAttribute('aria-current', 'page', { timeout: 15_000 });
  } catch (error) {
    if (await screen.getByLabel('Password').isVisible())
      throw new Error(
        `${base} asks for a password: set QUIVR_APP_PASSWORD, or store it in the keychain (service quivr-app, account ${new URL(base).origin})`,
      );
    throw error;
  }
  await session.save('home');
});
