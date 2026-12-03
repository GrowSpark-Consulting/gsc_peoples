import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@playwright/test';
import base from './playwright.scratch.config';

/**
 * The scratch suite (playwright.scratch.config.ts: disposable `hr_itest_e2e` database, local fake AI provider on
 * 127.0.0.1, never Groq) with the API's HR data tools switched ON (`AI_HR_TOOLS_ENABLED=true`, default k = 5 for
 * small-group suppression). Runs only e2e-scratch/ai-hr-data.spec.ts; the main scratch suite covers the tools-OFF
 * behaviour. Run after (not alongside) the main suite: both use the same ports and database.
 *
 * Run: `npx playwright test --config playwright.scratch-ai-hr.config.ts`
 * Set E2E_REUSE_BUILD=1 to start the existing `.next-scratch` production build instead of building again.
 */
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 3400);
const reuseBuild = process.env.E2E_REUSE_BUILD === '1' && fs.existsSync(path.resolve(__dirname, '.next-scratch/BUILD_ID'));
const servers = Array.isArray(base.webServer) ? base.webServer : [];

export default defineConfig({
  ...base,
  testIgnore: [],
  testMatch: 'ai-hr-data.spec.ts',
  reporter: [['list'], ['json', { outputFile: 'test-results/e2e-scratch-ai-hr.json' }]],
  webServer: servers.map((s) => {
    if (s.command.includes('src/server.ts')) return { ...s, env: { ...s.env, AI_HR_TOOLS_ENABLED: 'true', AI_REQUEST_TIMEOUT_MS: '10000' } };
    if (s.command.includes('next start') && reuseBuild) return { ...s, command: `node node_modules/next/dist/bin/next start --port ${WEB_PORT}` };
    return s;
  }),
});
