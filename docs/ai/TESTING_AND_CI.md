# AI assistant: testing and CI

Date: 2026-12-03. All runs local on Windows 10, Node v24.19.0 (the repo asks for 22; no failure was attributable to
it), sequential, Vitest with `--maxWorkers=2` (this machine has little free commit memory). No test used a real
provider key or contacted Groq, Supabase, Render or Vercel.

## Sprint 4: Workforce Intelligence (`/dashboard/ai-insights`)

Added unit, API, PostgreSQL integration, web component, and Playwright E2E coverage:
- `apps/api/src/modules/insights/overview.insights.test.ts` (4 tests: reconstructed headcount with missing joining/exit dates, small-group suppression on `byDepartment`, `byStatus`, `byEmploymentType`)
- `apps/api/src/modules/insights/attendance.insights.test.ts` (2 tests: accumulator totals, `rateChange`, `byDepartment` suppression, `self` scope)
- `apps/api/src/modules/insights/leave.insights.test.ts` (2 tests: working-day counting, `approvedDaysChange`, pending age, `byType` and `pendingByDepartment` suppression)
- `apps/api/src/modules/insights/onboarding.insights.test.ts` (2 tests: task totals, cohort on-time rate, `overdueByDepartment` suppression)
- `apps/api/src/modules/insights/observations.insights.test.ts` (2 tests: deterministic candidates, suppression of small groups, no numbers in `insufficient`)
- `apps/api/src/modules/insights/observations.ai.test.ts` (3 tests: fact-only validation, rejection of invented numbers and causal/prescriptive words)
- `apps/api/src/modules/insights/insights.api.test.ts` (3 tests: RBAC/scope enforcement, range validation, 428 notice gate, fake provider wording & fallback)
- `apps/api/src/modules/insights/insights.integration.test.ts` (real PostgreSQL + RLS + company isolation + suppression + AI wording)
- `apps/web/src/modules/insights/insights-page.test.tsx` (2 tests: company view with suppressed rows + notice + rephrase; employee self view)
- `apps/web/e2e-scratch/ai-insights.spec.ts` (Playwright E2E: HR view, suppression, observations, notice + AI wording, employee scope)

## 0. Sprint 3 final verification (2026-12-03)

Final state of the branch (after small-group suppression, the usage lock fix and the leave-count fix). Local only,
sequential; fake AI providers only; no Groq, staging, production or hosted database contacted.

| Check | Command | Result |
|---|---|---|
| Typecheck | `pnpm -r typecheck` | 4 packages clean |
| Lint | `pnpm -r lint` | 4 packages clean |
| Contracts unit | `cd packages/contracts && npx vitest run --maxWorkers=2` | 3 files, **65/65 passed** |
| API unit | `cd apps/api && npx vitest run --maxWorkers=2` | 37 files, **415/415 passed** |
| Web unit | `cd apps/web && npx vitest run --maxWorkers=2` | 40 files, **388/388 passed** |
| API integration, full, fresh database | `cd apps/api && INTEGRATION_DB=hr_itest_s3final pnpm test:integration -- --maxWorkers=1` | 23 files, **468 passed, 1 todo, 0 failed**, exit 0, 530 s. Global setup created `hr_itest_s3final`, applied all migrations in name order (latest five: `20261201090000_ai_foundation` ... `20261204100000_ai_hr_tools`), teardown dropped it. Tables, CHECKs, indexes, RLS policies and grants are pinned by `schema-objects`, `rls` and `runtime-privileges` |
| Browser, full scratch suite | `PW_CHROMIUM_EXECUTABLE=... E2E_REUSE_BUILD=1 npx playwright test --config playwright.scratch.config.ts` | **86/86 passed**, exit 0, 8.8 min (production build made earlier in the same session from the current source) |
| Browser, HR data tools | `... npx playwright test --config playwright.scratch-ai-hr.config.ts` | **11/11 passed**, exit 0 |
| API build | `pnpm --filter @gsc/api build` | success |

The two long-standing browser failures are resolved; both were test problems, not product defects:

| Test | Root cause | Fix |
|---|---|---|
| `documents.spec.ts:20` preview | `chrome-headless-shell` has no PDF viewer, so it turns an inline PDF into a download and aborts the tab's navigation; the test waited for the tab's URL | Assert what the server answers instead: the preview link (`inline=true`), the file response (200, `application/pdf`, `Content-Disposition: inline; filename="passport.pdf"`). Stricter than before, valid with or without a viewer |
| `people-workflows.spec.ts:15` invitation replay | Next.js renders an empty `role="alert"` route announcer, so `getByRole('alert')` matched two elements | Match the page's alert by its expected text |

Comparison with `main`: these specs and the document, invitation and people code are byte-identical to `main` (HEAD
= `main`, files unmodified), so `main` has the same two test problems. A separate worktree run was not done: it needs
a fresh dependency install (network) and a second production build, and adds no information here.

Tests added or changed in this pass: `group-privacy.test.ts` (11, incl. a 500-case property test), `tool-runner.test.ts`
(+1), `env.ai.test.ts` (+1), `ai.api.test.ts` (cancellation now also asserts the reservation is consumed),
`ai.integration.test.ts` (+2: record waits for the company lock, proven to fail without the fix; UTC day boundaries
and midnight in-flight), `hr-tools.integration.test.ts` (+3: suppression with real data, configured threshold, whole-
result counts; scope tests now assert exact figures on the user's cards and the exact suppressed provider payload;
one usage row with summed tokens per tool chat), `ai-assistant.spec.ts` (+1 tools-off), `ai-hr-data.spec.ts` (11, new).
No assertion was removed or weakened.

## 1. Results of the first session

| Check | Command | Result |
|---|---|---|
| Contracts unit | `cd packages/contracts && npx vitest run --maxWorkers=2` | 3 files, **65/65 passed**, exit 0 |
| API unit | `cd apps/api && npx vitest run --maxWorkers=2` | 35 files, **368/368 passed**, exit 0 (was 347; +21 new) |
| Web unit | `cd apps/web && npx vitest run --maxWorkers=2` | 39 files, **379/379 passed**, exit 0 (was 377; +2 new) |
| API integration (scratch PostgreSQL `hr_itest*`, all migrations applied fresh) | `cd apps/api && npx vitest run --config vitest.integration.config.ts` | 22 files, **444 passed, 1 todo, 0 failed**, exit 0, 637 s (was 441; +3 new) |
| Typecheck | `pnpm -r typecheck` | 4 packages clean |
| Lint | `pnpm -r lint` | 4 packages clean |
| API build | `pnpm --filter @gsc/api build` | success; emits `server.js`, `purge-documents.js`, `purge-ai-conversations.js` |
| Retention job refusal smoke | `node dist/purge-ai-conversations.js --company <uuid>` with the variable unset | logs `ai.retention.not_configured`, exit 1, no database connection |
| Playwright full scratch suite (incl. web `next build`) | see section 3 | 85 tests: **83 passed, 2 failed**, exit 1, 11.2 min. All 13 AI specs passed (incl. 1440/1280/1024/768/390/360). The 2 failures are outside AI, see section 3 |

## 2. New and changed tests

| File | Covers |
|---|---|
| `apps/api/src/modules/ai/providers/groq.provider.test.ts` | caller cancellation before and during the call, no retry after cancellation, timeout still distinct |
| `apps/api/src/config/env.ai.test.ts` | new defaults, unknown provider, URL with credentials/query/fragment (value never echoed), retention range, fake provider URL refused in production |
| `apps/api/src/modules/ai/ai.api.test.ts` | notice terms and re-acknowledgement on provider/retention change, 409 for stale versions; concurrency (user and company allowances, reservation release); client disconnect -> `CANCELLED`, nothing stored; write limiter; `/ai/status` permissions, company-only figures, no URL/key, disabled vs degraded |
| `apps/api/src/modules/ai/services/ai-retention.test.ts` | cut-off, dry run, execute per company and any user, cascades, usage/acks kept, limit and order, no ids logged, continued conversation kept, invalid period |
| `apps/api/src/modules/ai/ai.integration.test.ts` | real PostgreSQL: `CANCELLED` insert by `hr_app` + append-only still enforced, new notice CHECK, retention with cascades and other company untouched |
| `apps/web/src/modules/ai/ai-assistant-page.test.tsx` | notice names the processor, what is and is not sent, retention text (none / 90 days), acknowledges the shown version, 409 shows the updated notice |
| `apps/web/e2e-scratch/ai-assistant.spec.ts` | seeded notice version updated to the effective format |

No assertion was weakened and no test was removed. Existing notice assertions changed only because the acknowledged
version now includes the terms (the old bare-date acknowledgement correctly no longer unlocks chat).

## 3. Browser suites

Run (Playwright's own browser revision is not installed on this machine; the config's override uses the installed
headless shell, nothing is downloaded):

```
cd apps/web
PW_CHROMIUM_EXECUTABLE=<ms-playwright>\chromium_headless_shell-1243\chrome-headless-shell-win64\chrome-headless-shell.exe \
  npx playwright test --config playwright.scratch.config.ts
```

The scratch config creates and drops its own database, starts a local mail catcher and the **local fake AI provider**
(`e2e-scratch/fake-ai-provider.mjs`, 127.0.0.1 only, throwaway key) and points the API at it with real environment
variables, which override the repository `.env`. No other Playwright config enables AI (`live`, `live-testdb`,
`prod-live` force `AI_ENABLED=false`, `GROQ_API_KEY=''`).

Result 2026-12-03: 85 tests, 83 passed, 2 failed (exit 1). The web production build ran as part of the run and
succeeded. All 13 tests in `ai-assistant.spec.ts` passed, including the six responsive widths.

The two failures are the same two tests, with the same symptoms, as in the previous session's full run (2026-12-02,
before any change in this session):

| Test | Symptom | Assessment |
|---|---|---|
| `documents.spec.ts:20` preview through a signed link | the preview popup never reaches `/documents/local-file/` (`waitForURL` timeout; previous run `ERR_ABORTED`) | Not AI code; this session changed no document code. Root cause not investigated. Unresolved |
| `people-workflows.spec.ts:15` invitation replay | `getByRole('alert')` strict-mode violation: it matches the page's alert **and** Next.js's empty `__next-route-announcer__` (`role="alert"`) | Test locator issue, not a product defect: the expected message is shown. Fix would be scoping the locator; left unchanged because it is outside AI scope |

Neither was proven to fail on `main` (that would need a separate worktree and install). They are reported as
unresolved, not as passing.

## 4. Fake provider isolation

- Lives only in `apps/web/e2e-scratch/`, which no build includes.
- Is plain http on 127.0.0.1; production startup refuses any non-https provider URL (`env.ai.test.ts`).
- The API unit and integration configs pin `AI_ENABLED=false` and `GROQ_API_KEY=''`; AI tests inject in-process fakes.
- No reference to the fake outside test files (`grep` of `apps/api/src`, `apps/web/src`, `packages`).

## 5. CI (`.github/workflows/ci.yml`, new, not yet run on GitHub)

| Job | Steps | Notes |
|---|---|---|
| `checks` | pnpm install (frozen lockfile), Prisma generate, lint, typecheck, all unit tests, API build, web build | Node 22, no secrets |
| `integration` | Postgres 16 service, roles + base database via `scripts/db/setup-local-db.sql`, `pnpm --filter @gsc/api test:integration` | throwaway passwords for the CI container only |

Deliberately not in CI: the Playwright suites (~20 min, mail catcher, scratch database, browser). Run them locally
before a release, or add a separate manually-triggered job later. The workflow has never executed: its first run on
GitHub must be watched (action versions, Postgres service health, `psql` availability on the runner).

## 6. Known environment issues (not code)

- `VirtualAlloc failed` / out-of-memory when Vitest runs with default workers or suites run in parallel: use
  `--maxWorkers=2`, one suite at a time.
- Earlier sessions saw `login ... expected 500 to be 200` in `foundation` / `leave-authorization` only under concurrent
  CPU load; not reproduced in this session's sequential runs.
