import { defineConfig } from 'vitest/config';

// Real PostgreSQL integration tests. Only ever runs against the dedicated `hr_test` database
// (see src/test/integration/helpers.ts). Requires TEST_DATABASE_URL / TEST_DIRECT_URL in .env.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.integration.test.ts'],
    globalSetup: ['src/test/integration/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Tests inject their own scratch-database clients and mailer. DATABASE_URL stays whatever the harness derives
    // from; DB_TARGET is pinned so a hosted target can never be selected from the environment.
    env: { NODE_ENV: 'test', AUTH_MODE: 'development', LOG_LEVEL: 'silent', DB_TARGET: 'local', MAIL_DRIVER: 'disabled', DOCUMENT_STORAGE_DRIVER: 'local', AI_ENABLED: 'false', GROQ_API_KEY: '' },
  },
});
