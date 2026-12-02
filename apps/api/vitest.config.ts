import { defineConfig } from 'vitest/config';
import { dbTestConfig } from '@crm/db/test/vitest';

const base = dbTestConfig();

export default defineConfig({
  test: {
    ...base,
    env: {
      ...base.env,
      // fixed test values: tests never use the real Meta secret
      META_APP_SECRET: 'test-app-secret',
      WHATSAPP_WEBHOOK_VERIFY_TOKEN: 'test-verify-token',
    },
  },
});
