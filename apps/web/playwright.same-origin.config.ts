import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

/**
 * The DEPLOYED TOPOLOGY, reproduced locally (docs/architecture/same-origin-deployment.md):
 *
 *   browser --> Next.js production server (Vercel stand-in, :3410) --rewrite /api/v1/*--> production API (:4410) --> hr_test
 *
 *  - Web: a real `next build` + `next start` built exactly as on Vercel: NEXT_PUBLIC_API_URL=/api/v1 (relative)
 *    and the server-only RENDER_API_URL that drives both the rewrite and the server-side session check in proxy.ts.
 *  - API: the built `dist/server.js` with the Render production settings (NODE_ENV=production, AUTH_MODE=session,
 *    https CORS origin, supabase storage driver, mail disabled). The database is the local `hr_test` ONLY: this file
 *    refuses to start otherwise. Storage points at an unreachable placeholder: this suite never uploads.
 *  - AI is forced off and no provider key is passed, whatever the repo .env holds.
 *
 * Run `pnpm --filter @gsc/api build` first so dist/server.js is current, then:
 *   pnpm --filter @gsc/web exec playwright test --config playwright.same-origin.config.ts
 */
const API_PORT = 4410;
const WEB_PORT = 3410;
const apiDir = path.resolve(__dirname, '../api');

function rootEnv(key: string): string {
  const text = readFileSync(path.resolve(__dirname, '../../.env'), 'utf8');
  const value = text
    .match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]
    ?.trim()
    .replace(/^["']|["']$/g, '');
  if (!value) throw new Error(`${key} is missing from the repo .env (run pnpm db:test:setup)`);
  return value;
}
const testDatabaseUrl = rootEnv('TEST_DATABASE_URL');
const testDirectUrl = rootEnv('TEST_DIRECT_URL');
for (const url of [testDatabaseUrl, testDirectUrl]) {
  const u = new URL(url);
  if (u.pathname.slice(1) !== 'hr_test')
    throw new Error('SAFEGUARD: this suite only runs against hr_test');
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname))
    throw new Error('SAFEGUARD: this suite only runs against a local database');
}

export default defineConfig({
  testDir: './e2e-same-origin',
  workers: 1, // one shared database
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  timeout: 90_000,
  use: { baseURL: `http://localhost:${WEB_PORT}`, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(process.env.PW_CHROMIUM_EXECUTABLE
          ? { launchOptions: { executablePath: process.env.PW_CHROMIUM_EXECUTABLE } }
          : {}),
      },
    },
  ],
  webServer: [
    {
      command: 'node dist/server.js',
      cwd: apiDir,
      url: `http://localhost:${API_PORT}/api/v1/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        NODE_ENV: 'production',
        AUTH_MODE: 'session',
        DB_TARGET: 'local',
        API_PORT: String(API_PORT),
        // Production validation requires an exact https origin; the production value is used on purpose. The browser
        // never calls the API origin directly in this topology, so CORS is not what makes the app work.
        CORS_ORIGINS: 'https://gsc-peoples.vercel.app',
        LOG_LEVEL: 'warn',
        MAIL_DRIVER: 'disabled',
        DOCUMENT_STORAGE_DRIVER: 'supabase',
        SUPABASE_STORAGE_URL: 'http://127.0.0.1:9', // unreachable placeholder, never contacted by this suite
        SUPABASE_STORAGE_SERVICE_KEY: 'placeholder-not-a-key',
        AI_ENABLED: 'false',
        AI_HR_TOOLS_ENABLED: 'false',
        GROQ_API_KEY: '',
        COOKIE_DOMAIN: '',
        // The API also reads the repo-root .env (development values); production refuses dev auth, so pin it off.
        DEV_AUTH_ENABLED: 'false',
        DATABASE_URL: testDatabaseUrl,
        DIRECT_URL: testDirectUrl,
        IDENTITY_DOC_ENCRYPTION_KEY: randomBytes(32).toString('base64'), // throwaway, this run only
      },
    },
    {
      command: `node node_modules/next/dist/bin/next build && node node_modules/next/dist/bin/next start --port ${WEB_PORT}`,
      url: `http://localhost:${WEB_PORT}/api/health`,
      reuseExistingServer: false,
      timeout: 480_000,
      env: {
        NODE_ENV: 'production',
        NEXT_DIST_DIR: '.next-same-origin',
        NEXT_TELEMETRY_DISABLED: '1',
        NEXT_PUBLIC_API_URL: '/api/v1',
        RENDER_API_URL: `http://localhost:${API_PORT}`,
      },
    },
  ],
});
