# Frontend–backend integration

## 1. Topology (verified live 2026-12-04)

| Concern | How it works | Code |
|---|---|---|
| Browser origin | Only `https://gsc-peoples.vercel.app`, for both pages and API calls | `NEXT_PUBLIC_API_URL=/api/v1` (`apps/web/src/config/env.ts`) |
| API transport | Vercel rewrites `/api/v1/:path*` server-to-server to `${RENDER_API_URL}/api/v1/:path*`. Method, body, headers, cookies and every `Set-Cookie` pass through | `apps/web/next.config.ts` `rewrites()` |
| Navigation gate | Every non-auth page request: `proxy.ts` forwards `gsc_session` to `RENDER_API_URL/api/v1/me`. Result 401 → `/login?next=…` with cookies cleared. Unreachable or 5xx → 503 (fails closed). Result 200 or 403 → render. `/api/*` is excluded from the matcher so rewritten API calls are not intercepted | `apps/web/src/proxy.ts` |
| Data requests | `credentials: 'include'`. Writes send `X-CSRF-Token` taken from the readable `gsc_csrf` cookie. Any 401 → `window.location.replace('/login')` | `apps/web/src/lib/api-client.ts` |
| Cookies | Set by the API, stored **host-only** on `gsc-peoples.vercel.app` (no `Domain`): `gsc_session` (HttpOnly) and `gsc_csrf`, both `Secure; SameSite=Lax; Path=/; Max-Age=8h` | `apps/api/src/modules/auth/auth.routes.ts` |
| CORS | Not needed by the browser in this topology. Kept strict for direct callers: `CORS_ORIGINS=https://gsc-peoples.vercel.app` with credentials | `apps/api/src/app.ts` |
| API base URL in the client | One source, `publicEnv.apiUrl`. This audit replaced five duplicated `process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost…'` fallbacks with it | login, forgot/reset password, accept-invitation pages, `top-bar.tsx` |
| Build guard | `next build` refuses to run without `NEXT_PUBLIC_API_URL`, so the localhost fallback can never ship | `next.config.ts` |

**Why not cross-site cookies to `onrender.com`?**

- `vercel.app` and `onrender.com` are separate sites, and both are public suffixes, so `COOKIE_DOMAIN` cannot be shared.
- `SameSite=None` cookies on `onrender.com` would be third-party cookies, blocked by default in Safari and Firefox and subject to change in Chrome.
- Third-party cookies would also need CHIPS/partitioning work and would weaken CSRF posture.

The rewrite gives first-party cookies with no browser dependency.

## 2. Route inventory

**Frontend (Next App Router).** Public routes:

- `/login`
- `/forgot-password`
- `/reset-password`
- `/accept-invitation`
- `/api/health` (web liveness)

Protected routes (gated by `proxy.ts`):

- `/`, `/dashboard`, `/dashboard/ai-assistant`, `/dashboard/ai-insights`
- `/employees`, `/employees/new`, `/employees/[id]`, `/employees/[id]/edit`
- `/departments`, `/attendance`, `/leave`, `/documents`, `/onboarding`, `/reports`, `/profile`, `/settings`

Development only, 404 in production: `/showcase`, `/showcase/patterns`.

**API (`/api/v1`):**

| Area | Prefix | Auth |
|---|---|---|
| Health | `/health`, `/health/ready` | public, not rate-limited |
| Auth | `/auth/login`, `/logout`, `/forgot-password`, `/reset-password`, `/accept-invitation` | public, plus the `/auth` rate limit and the login limiter |
| Every route below | — | session (or bearer in `sso` mode), CSRF on writes, active membership (`resolveTenant`) |

The protected route prefixes:

- `/me`
- `/settings`, with super-admin-only sub-routes `/audit-logs` and `/users/:id/role`
- `/employees/:employeeId/identity-document`
- `/employees`, `/departments`, `/holidays`
- `/organization`, `/onboarding`, `/attendance`, `/leave`, `/documents`, `/dashboard`, `/notifications`
- `/insights`, `/ai` (chat returns 503 `AI_DISABLED` while AI is off)

Permission checks per route use `requirePermission` / `requireAnyPermission` / `requireRole`. Object-level checks live in the route handlers (documents, leave, employees). Tenant scope comes from the membership and is enforced again by Postgres RLS.

## 3. Test evidence (this audit)

See §4 for the commands and results. Summary:

| Layer | Suite | Result |
|---|---|---|
| Unit | `pnpm -r test` | **899 passed**: shared 2, contracts 65, api 442 (including 7 new limiter tests), web 390 |
| Integration (real PostgreSQL 18, local scratch DB `hr_itest*`) | `pnpm --filter @gsc/api test:integration` | **469 passed, 1 todo**, 24 files: RLS, tenant isolation, runtime privileges, cross-tenant documents and leave, login resilience, sessions |
| E2E, deployed topology (real Chromium, `next start` plus rewrite, production API, local `hr_test`) | `playwright.same-origin.config.ts` | **8 passed** |

## 4. Commands and raw results

Environment: Windows 10, Node 24.19.0 (the repo targets 22; pnpm warns about the engine), pnpm 10.34.9, local PostgreSQL 18, Chromium 1243 (Playwright build).

| Command | Result |
|---|---|
| `pnpm --filter @gsc/api db:generate` | ok |
| `pnpm -r lint` | **Before:** api failed (1 error: unused `WORKING_STATUSES` in `hr.tools.ts`, which would also fail CI). **After:** all 4 packages clean |
| `pnpm -r typecheck` | **Before:** web failed on a stale `.next/types` left by a build of another branch (`knowledge-base` route), not a source error. **After** a fresh build: all clean |
| `pnpm -r test` | 899/899 passed |
| `pnpm --filter @gsc/api test:integration` | 469 passed, 1 todo, exit 0 |
| `pnpm --filter @gsc/api build` | ok (tsup) |
| `NEXT_PUBLIC_API_URL=/api/v1 pnpm --filter @gsc/web build` | ok, 23 routes plus Proxy |
| `pnpm audit` | **Before:** 1 critical, 1 high (`cross-spawn`). **After:** no known vulnerabilities |
| `PW_CHROMIUM_EXECUTABLE=<chromium> pnpm --filter @gsc/web exec playwright test --config playwright.same-origin.config.ts` | 8/8 passed (45 s) |

Same-origin E2E cases (real browser, nothing mocked):

1. `GET <web>/api/v1/health` returns the API's body, so the rewrite is active.
2. Anonymous `/dashboard`, `/employees`, `/settings` give 307 to `/login?next=…`. `/api/v1/me` through the proxy gives 401.
3. Login through the UI sets `gsc_session` (HttpOnly, Secure, Lax, host-only, Max-Age about 8 h) and `gsc_csrf` (readable). `document.cookie` cannot see the session. Reload and direct navigation stay signed in. **No request from the page reaches the API origin.**
4. CSRF through the proxy: no header gives 403, a wrong header gives 403, the cookie token gives 201.
5. Browser restart (new context from the stored state) is still signed in.
6. Logout clears both cookies. Replaying the old session cookie gives 401, and navigation redirects to `/login` and clears the cookie.
7. Expired session (idle forced past 8 h): API 401, navigation to `/login`, cookie cleared.
8. CORS preflight: the configured origin gets `Allow-Origin` and credentials; a foreign origin gets none.

Live production checks (read-only, 2026-12-04): see DEPLOYMENT_CHECKLIST.md §0 and SECURITY_AUDIT.md.

## 5. Known gaps

- **Large uploads through the rewrite.** Not exercised against Vercel. Verify a ~9 MB upload on production during the smoke test (DEPLOYMENT_CHECKLIST.md §5.7).
- **The other Playwright suites were not re-run in this audit.** These are the full scratch suite (`playwright.scratch.config.ts`, about 20 minutes, needs a mail sink), the responsive and accessibility specs (`e2e-scratch/responsive.spec.ts`) and the leave and document journeys. They were last recorded green in `docs/production-readiness-master-tracker.md` (60/60).
- **`playwright.prod-live.config.ts` is stale.** It starts the production API with an `http://` CORS origin and without `MAIL_DRIVER` or `DOCUMENT_STORAGE_DRIVER=supabase`, which current production validation rejects. `playwright.same-origin.config.ts` is the maintained production-mode suite.
