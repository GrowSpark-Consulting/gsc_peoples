import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

/**
 * Session authentication through the DEPLOYED topology: Next.js production server rewriting /api/v1/* to the built
 * production API (see playwright.same-origin.config.ts). Real Chromium, real PostgreSQL (`hr_test`), nothing mocked.
 *
 * What this proves, and the unit/integration suites cannot:
 *  - the browser talks to ONE origin; the API origin is never contacted from the page;
 *  - the session cookies set by the API survive the rewrite and land host-only on the web origin;
 *  - the server-side navigation gate (proxy.ts -> RENDER_API_URL/me) accepts and rejects sessions correctly;
 *  - CSRF, refresh, browser restart, logout and revoked-session replay behave as designed.
 */

const WEB = 'http://localhost:3410';
const API_ORIGIN = 'http://localhost:4410';
const PASSWORD = 'E2e-Test-Pass-1!'; // throwaway credential, hr_test only
const HR = { email: 'hana.admin@dev.local' };

const apiDir = path.resolve(__dirname, '../../api');
const tsx = path.join(apiDir, 'node_modules/tsx/dist/cli.mjs');
const fx = (...args: string[]) =>
  execFileSync(process.execPath, [tsx, 'scripts/e2e-testdb.ts', ...args], {
    cwd: apiDir,
    encoding: 'utf8',
  }).trim();

test.use({ viewport: { width: 1280, height: 900 } });
test.beforeAll(() => expect(fx('database')).toBe('hr_test'));
test.beforeEach(() => {
  fx('prepare');
  fx('set-passwords', PASSWORD);
});

/** Fails the test if the page ever sends a request straight to the API origin. */
function forbidDirectApiCalls(page: Page) {
  const direct: string[] = [];
  page.on('request', (r) => {
    if (r.url().startsWith(API_ORIGIN)) direct.push(r.url());
  });
  return () => expect(direct, 'browser must only talk to the web origin').toEqual([]);
}

async function signIn(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(HR.email);
  await page.getByLabel('Role').selectOption({ label: 'HR Admin' });
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/dashboard$/, { timeout: 30_000 });
}

const cookie = async (context: BrowserContext, name: string) =>
  (await context.cookies(WEB)).find((c) => c.name === name);

test('the web origin proxies the API (rewrite is active, health answers through it)', async ({
  request,
}) => {
  const res = await request.get(`${WEB}/api/v1/health`);
  expect(res.status()).toBe(200);
  expect((await res.json()).service).toBe('gsc-peoples-api');
  expect(res.headers()['cache-control']).toBe('no-store');
});

test('anonymous: protected pages redirect to /login, API answers 401 through the proxy', async ({
  page,
  request,
}) => {
  for (const url of ['/dashboard', '/employees', '/settings']) {
    const res = await request.get(`${WEB}${url}`, { maxRedirects: 0 });
    expect(res.status(), url).toBe(307);
    expect(res.headers().location, url).toMatch(/\/login/);
  }
  await page.goto('/employees');
  await expect(page).toHaveURL(/\/login\?next=%2Femployees/);
  expect((await request.get(`${WEB}/api/v1/me`)).status()).toBe(401);
});

test('login: cookies are host-only on the web origin, HttpOnly session, readable CSRF, SameSite=Lax, Secure; refresh persists', async ({
  page,
  context,
}) => {
  const assertNoDirect = forbidDirectApiCalls(page);
  await signIn(page);

  const session = await cookie(context, 'gsc_session');
  const csrf = await cookie(context, 'gsc_csrf');
  expect(session).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/' });
  expect(csrf).toMatchObject({ httpOnly: false, secure: true, sameSite: 'Lax', path: '/' });
  // Host-only: no Domain attribute, so the browser stores the bare host (a Domain cookie would start with ".").
  expect(session!.domain).toBe('localhost');
  expect(csrf!.domain).toBe('localhost');
  // Persistent (Max-Age 8 h), not a browser-session cookie.
  expect(session!.expires).toBeGreaterThan(Date.now() / 1000 + 7 * 3600);
  expect(await page.evaluate(() => document.cookie)).not.toContain('gsc_session');

  await page.reload();
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/employees');
  await expect(page.getByTestId('employee-table')).toBeVisible({ timeout: 30_000 });
  // Direct URL navigation to a nested protected route also passes the server-side gate.
  await page.goto('/settings');
  await expect(page).toHaveURL(/\/settings$/);
  assertNoDirect();
});

test('CSRF through the proxy: missing or wrong token is refused (403), the cookie token writes', async ({
  page,
  context,
}) => {
  await signIn(page);
  const body = { name: `CSRF Dept ${Date.now()}` };
  expect(
    (await context.request.post(`${WEB}/api/v1/organization/departments`, { data: body })).status(),
  ).toBe(403);
  expect(
    (
      await context.request.post(`${WEB}/api/v1/organization/departments`, {
        data: body,
        headers: { 'x-csrf-token': 'nope' },
      })
    ).status(),
  ).toBe(403);
  const token = decodeURIComponent((await cookie(context, 'gsc_csrf'))!.value);
  const ok = await context.request.post(`${WEB}/api/v1/organization/departments`, {
    data: body,
    headers: { 'x-csrf-token': token },
  });
  expect(ok.status(), await ok.text()).toBe(201);
});

test('browser restart: a new browser context with the stored cookies is still signed in', async ({
  page,
  context,
  browser,
}) => {
  await signIn(page);
  const state = await context.storageState();
  await context.close();
  const restarted = await browser.newContext({
    storageState: state,
    viewport: { width: 1280, height: 900 },
  });
  const again = await restarted.newPage();
  await again.goto(`${WEB}/employees`);
  await expect(again).toHaveURL(/\/employees$/);
  await expect(again.getByTestId('employee-table')).toBeVisible({ timeout: 30_000 });
  await restarted.close();
});

test('logout clears both cookies; replaying the old session cookie is rejected and redirected (revoked = expired path)', async ({
  page,
  context,
}) => {
  const assertNoDirect = forbidDirectApiCalls(page);
  await signIn(page);
  const old = (await cookie(context, 'gsc_session'))!;

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/, { timeout: 30_000 });
  expect(await cookie(context, 'gsc_session')).toBeUndefined();
  expect(await cookie(context, 'gsc_csrf')).toBeUndefined();
  assertNoDirect();

  // An attacker (or a stale tab) presents the revoked token again.
  await context.addCookies([
    {
      name: 'gsc_session',
      value: old.value,
      domain: 'localhost',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    },
  ]);
  expect((await context.request.get(`${WEB}/api/v1/me`)).status()).toBe(401);
  await page.goto('/employees');
  await expect(page).toHaveURL(/\/login\?next=%2Femployees/);
  // The navigation gate also clears the dead cookie.
  expect(await cookie(context, 'gsc_session')).toBeUndefined();
});

test('expired session (8 h idle): API calls answer 401 and the next navigation lands on /login with cookies cleared', async ({
  page,
  context,
}) => {
  await signIn(page);
  fx('expire-sessions', 'dev-hr-admin');
  expect((await context.request.get(`${WEB}/api/v1/me`)).status()).toBe(401);
  await page.goto('/employees');
  await expect(page).toHaveURL(/\/login\?next=%2Femployees/);
  expect(await cookie(context, 'gsc_session')).toBeUndefined();
});

test('cross-origin: the API grants credentialed CORS only to the configured web origin', async ({
  request,
}) => {
  const preflight = (origin: string) =>
    request.fetch(`${API_ORIGIN}/api/v1/auth/login`, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-csrf-token',
      },
    });
  const allowed = await preflight('https://gsc-peoples.vercel.app');
  expect(allowed.headers()['access-control-allow-origin']).toBe('https://gsc-peoples.vercel.app');
  expect(allowed.headers()['access-control-allow-credentials']).toBe('true');
  const evil = await preflight('https://evil.example');
  expect(evil.headers()['access-control-allow-origin']).toBeUndefined();
});
