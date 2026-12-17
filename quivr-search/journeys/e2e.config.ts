import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { agentModel } from './support/model.ts';

// The app is started outside the run: `make demo` locally, or the deployed app.
export default {
  targets: [
    {
      name: 'home',
      engine: web({ browser: 'chromium' }),
      app: { url: process.env.QUIVR_APP_URL || 'http://127.0.0.1:5183' },
    },
  ],
  // A journey that fails without a code change gets a ticket, never a retry (docs/agents/testing.md).
  retries: 0,
  agents: { default: agentModel() },
} satisfies E2EConfig;
