import { execFileSync } from 'node:child_process';

/**
 * The app password for `origin`: QUIVR_APP_PASSWORD, else the macOS keychain
 * item of service `quivr-app` and account `origin`, else empty (an app
 * without a password). `security` prints a password with non-ASCII characters
 * as hex, so keep a keychain password ASCII. Read only by the sign-in setup,
 * never by the model.
 */
export function appPassword(origin: string): string {
  if (process.env.QUIVR_APP_PASSWORD) return process.env.QUIVR_APP_PASSWORD;
  if (process.platform !== 'darwin') return '';
  try {
    return execFileSync('security', ['find-generic-password', '-s', 'quivr-app', '-a', origin, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\n$/, '');
  } catch {
    return '';
  }
}
