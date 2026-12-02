import { defineConfig } from 'vitest/config';
import { dbTestConfig } from '@crm/db/test/vitest';

export default defineConfig({ test: dbTestConfig() });
