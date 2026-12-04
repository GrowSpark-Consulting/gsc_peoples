# Production readiness audit: GSC Peoples

Date: 2026-12-04. Branch `main` at `9f98088` plus uncommitted working-tree fixes (nothing committed, deployed or migrated).
Companion documents:

- [PRODUCTION_ENVIRONMENT_VARIABLES.md](PRODUCTION_ENVIRONMENT_VARIABLES.md)
- [SECURITY_AUDIT.md](SECURITY_AUDIT.md)
- [FRONTEND_BACKEND_INTEGRATION.md](FRONTEND_BACKEND_INTEGRATION.md)
- [DEPLOYMENT_CHECKLIST.md](DEPLOYMENT_CHECKLIST.md)
- [ROLLBACK_AND_RECOVERY.md](ROLLBACK_AND_RECOVERY.md)

## A. Executive status: **NOT READY**

The code base is in strong shape. Lint, typecheck, unit, integration, builds, the dependency audit and the real-browser session tests are all green after this audit's fixes. The live deployment answers healthy, uses the least-privileged database role, and runs the correct same-origin architecture.

Production readiness is blocked by operational items that code cannot fix:

1. **The production database passwords are weak and shared between `hr_app` and `hr_migrator`** (S-01, critical).
2. ~~6 pending migrations (B-01)~~: **applied 2026-12-04 after a rehearsal on a production copy.** Identity documents still need `IDENTITY_DOC_ENCRYPTION_KEY` on Render and the private `hr-identity-documents` bucket before employees can be added.
3. **Backup and restore have not been verified.**
4. **Supabase Storage has not been verified in production.**
5. **No PostgreSQL 17 migration rehearsal was run.**

## Baseline (Phase 1)

| Item | Finding |
|---|---|
| Git | `main`, clean at start, HEAD `9f98088`. A separate worktree `C:/Users/PC/gsc_peoples_release` (branch `release/sprint-4-6-ai-kb-copilot`, 2 commits ahead, 1 extra migration) holds in-progress work. **It was not touched** |
| Monorepo | pnpm 10.34.9 workspaces: `apps/api` (Express 5, TS ESM, Prisma 7.10.1 + adapter-pg, tsup), `apps/web` (Next 16.4.6, React 19), `packages/{contracts,shared,config}` |
| Architecture | Same-origin: browser → Vercel (pages plus `/api/v1/*` rewrite) → Render API → Supabase PG 17.12 (`hr` schema, `hr_app`). First-party cookie sessions in `hr.user_sessions`. Postgres RLS keyed on `app.company_id` |
| Security controls present | Zod env validation that fails closed in production; HttpOnly/Secure/Lax host-only cookies; session-bound CSRF; strict CORS; helmet; Next security headers; IP and login rate limits; RLS plus tenant runner; permission and object checks; upload signature validation; 60-second signed URLs; log redaction; generic production errors; graceful shutdown |
| Tests found | 91 unit test files (api, web, contracts, shared), 24 integration files, 8 Playwright configurations, CI running lint, typecheck, unit, builds and integration on PG 16 |
| Route inventories | FRONTEND_BACKEND_INTEGRATION.md §2 |
| Environment inventory | PRODUCTION_ENVIRONMENT_VARIABLES.md |

## B. Implemented fixes

| # | Fix | Files |
|---|---|---|
| 1 | **Login brute-force bypass behind the Vercel rewrite (S-02, High).** Added an account-wide ceiling of 20 failed attempts per 15 minutes alongside the PRD's 5 per IP+email, with the same reserve, keep, clear and refund semantics. Extracted into a testable module | `apps/api/src/modules/auth/login-attempts.ts` (new), `apps/api/src/modules/auth/auth.routes.ts`, `apps/api/src/modules/auth/login-attempts.test.ts` (new, 7 tests) |
| 2 | **CI-breaking lint error:** unused import | `apps/api/src/modules/ai/tools/hr.tools.ts` |
| 3 | **Dependency vulnerabilities** (`cross-spawn`, 1 critical and 1 high): pnpm override to `^7.1.2` | `package.json`, `pnpm-lock.yaml` |
| 4 | **Consistent API URL in the frontend:** five duplicated `process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost…'` fallbacks now use `publicEnv.apiUrl` | `apps/web/src/app/(auth)/{login,forgot-password,reset-password,accept-invitation}/page.tsx`, `apps/web/src/components/layout/top-bar.tsx` |
| 5 | **Real-browser verification of the deployed topology:** a new Playwright suite runs `next build` with `NEXT_PUBLIC_API_URL=/api/v1` and `RENDER_API_URL`, in front of the built production-mode API. It covers login, refresh, restart, CSRF, logout, revoked replay, idle expiry and CORS | `apps/web/playwright.same-origin.config.ts`, `apps/web/e2e-same-origin/same-origin-session.spec.ts` |
| 6 | **Production documentation pack** plus "current status" pointers in the five older deployment docs that still describe the abandoned `COOKIE_DOMAIN` design | `docs/production/*`, `docs/deployment/{rollback-and-recovery,production-acceptance-checklist}.md`, `docs/development/{production-environment-variables,render-deployment-guide,vercel-deployment-guide}.md` |

**Deliberately not changed:**

- **The cookie, CORS and API-URL architecture.** The brief's `NEXT_PUBLIC_API_URL=https://gsc-peoples.onrender.com/api/v1` would break sign-in (PRODUCTION_ENVIRONMENT_VARIABLES.md explains why).
- **The `render.yaml` build command.** It is equivalent and proven live.
- **`TRUST_PROXY_HOPS`.** Raising it would allow spoofing (S-03).
- **RLS FORCE and other schema changes.** These need an approved migration.

## C. Test results

| Check | Command | Result |
|---|---|---|
| Lint | `pnpm -r lint` | Pass (it failed before fix 2) |
| Typecheck | `pnpm -r typecheck` | Pass |
| Unit | `pnpm -r test` | 899/899 |
| Integration (PG 18, local scratch DB) | `pnpm --filter @gsc/api test:integration` | 469 passed, 1 todo |
| API build | `pnpm --filter @gsc/api build` | Pass |
| Web build | `NEXT_PUBLIC_API_URL=/api/v1 pnpm --filter @gsc/web build` | Pass |
| Dependency audit | `pnpm audit` | 0 known vulnerabilities (1 critical and 1 high before fix 3) |
| E2E, deployed topology | `playwright.same-origin.config.ts` | 8/8 |
| **Not run** | The full scratch E2E suite (leave, documents, people workflows, responsive, accessibility), the PG 17 rehearsal, and production upload/download | Not run; see FRONTEND_BACKEND_INTEGRATION.md §5 |

Full details: FRONTEND_BACKEND_INTEGRATION.md §3–4.

## D. Security findings

Summary below; details and remediation are in SECURITY_AUDIT.md.

| ID | Severity | Area | Status | Remaining risk |
|---|---|---|---|---|
| S-01 | Critical | Weak, shared production database passwords | Open, manual | Database takeover by password guessing against the public pooler |
| S-02 | High | Login brute force through Vercel egress rotation | **Fixed** | Targeted 15-minute account lockout (accepted trade-off) |
| S-05 | High/Critical (dependency) | `cross-spawn` | **Fixed** | None |
| S-03 | Medium | IP limits keyed on Vercel egress | Open | Weaker per-client throttling; S-02 covers brute force |
| S-04 | Medium | In-memory limiter | Open by design | Requires a single instance |
| S-06 | Low | RLS enabled but not forced | Accepted | None for the runtime role |
| S-07 | Low | `hr_app` USAGE on `public` | Accepted | Minimal |
| S-08 | Low | Committed debug files | Open | Cosmetic |

## E. Deployment configuration

Exact names and values: PRODUCTION_ENVIRONMENT_VARIABLES.md. The essentials:

- **Render:**
  - `NODE_ENV=production`, `AUTH_MODE=session`, `DB_TARGET=supabase`
  - `SUPABASE_DATABASE_URL=<hr_app pooler URL>`, `SUPABASE_CA_CERT_PATH=/opt/render/project/src/supabase-ca.crt`
  - `CORS_ORIGINS=https://gsc-peoples.vercel.app`, with `COOKIE_DOMAIN` empty
  - `DOCUMENT_STORAGE_DRIVER=supabase`, `SUPABASE_STORAGE_URL=https://<ref>.supabase.co`, `SUPABASE_STORAGE_SERVICE_KEY=<secret>`, `SUPABASE_STORAGE_BUCKET=hr-documents`
  - `MAIL_DRIVER=smtp|disabled` (plus SMTP settings), `WEB_APP_URL=https://gsc-peoples.vercel.app`
  - `AI_ENABLED=false`, `AI_HR_TOOLS_ENABLED=false`, `AI_EMBEDDINGS_ENABLED=false`
- **Vercel:** `NEXT_PUBLIC_API_URL=/api/v1`, `RENDER_API_URL=https://gsc-peoples.onrender.com`, `ENABLE_EXPERIMENTAL_COREPACK=1`.

## F. Manual actions (dashboard access or approval needed)

| ID | Action | Where |
|---|---|---|
| M-01 | Rotate the `hr_app` and `hr_migrator` passwords (long, random, different). Update Render `SUPABASE_DATABASE_URL` and the operator `.env` | Supabase, Render |
| M-02 | ~~Identify the deployed commit~~ **Done: `5a52403`.** Resolve B-01: apply the migrations (M-04) and set `IDENTITY_DOC_ENCRYPTION_KEY` plus the `hr-identity-documents` bucket | Render, Supabase |
| M-03 | Confirm backups/PITR, take a `pg_dump -n hr`, and rehearse a restore on PG 17 | Supabase, operator machine |
| M-04 | ~~Rehearse and apply the 6 migrations~~ **Done 2026-12-04** (rehearsed on a PostgreSQL 18 copy of production; see the runbook execution log) | — |
| M-05 | Check the Render env against the matrix: AI flags absent or false, `COOKIE_DOMAIN` empty, no `DATABASE_URL`/`DIRECT_URL`/`SUPABASE_DIRECT_URL`, one instance, auto-deploy off | Render |
| M-06 | Check the Vercel env: `NEXT_PUBLIC_API_URL=/api/v1`, and `RENDER_API_URL` equal to the live host `https://gsc-peoples.onrender.com` | Vercel |
| M-07a | **Create the private `hr-identity-documents` bucket and set `IDENTITY_DOC_ENCRYPTION_KEY` on Render** (runbook Steps 5–6). Employee creation is blocked until both are done | Supabase, Render |
| M-07 | Confirm the `hr-documents` bucket (and `hr-identity-documents`) exists and is **private**. Run the upload/download smoke test, including a ~9 MB file through the rewrite | Supabase, browser |
| M-08 | Confirm the Render Blueprint is linked to the existing service (`render.yaml` says `gsc-peoples-api`; the host is `gsc-peoples`) | Render |
| M-09 | Decide whether to schedule the document purge cron (billed) | Approval |
| M-10 | AI: separate privacy, legal and data-processing approval before any AI flag changes | Approval |

## G. Remaining blockers

- **Critical:**
  - S-01 database credentials.
  - ~~B-01 code/schema mismatch~~: migrations applied 2026-12-04. Remaining for identity documents: encryption key plus bucket (High, manual).
- **High:**
  - Backup and restore not verified.
  - Production Supabase Storage upload/download not verified.
  - PG 17 migration rehearsal not performed.
- **Medium:**
  - S-03 IP-keyed limits behind the Vercel proxy.
  - Large-upload body size through the Vercel rewrite not verified.
  - Full scratch E2E suite (leave, documents, responsive, accessibility) not re-run in this audit.
  - `playwright.prod-live.config.ts` is stale against current production validation.
- **Low:**
  - S-06, S-07, S-08.
  - Local Node 24 versus the pinned 22, for development parity.

## Acceptance criteria scorecard

| # | Criterion | Status |
|---|---|---|
| 1 | Backend production build | **Met** |
| 2 | Frontend production build | **Met** |
| 3 | Typechecks | **Met** |
| 4 | Required tests pass | **Met** for the suites run. Full scratch E2E not re-run |
| 5 | Authentication in a real browser | **Met locally** (production topology reproduced). **Not verified on production** (no test account used) |
| 6 | Cross-domain cookie behaviour | **Met locally**: host-only first-party cookies through the rewrite. Production login not exercised |
| 7 | CORS for the confirmed frontend domain | **Met** (live preflight) |
| 8 | Tenant isolation | **Met** (integration tests). Not tested on production data |
| 9 | RLS behaviour | **Met** (integration tests plus live catalog: RLS on all 18 tenant tables) |
| 10 | Least-privileged runtime role | **Met** (live catalog) |
| 11 | Supabase Storage upload/download | **Not verified** |
| 12 | Unauthorized document access rejected | **Met** (integration tests). Not on production |
| 13 | Critical frontend workflows end to end | **Partially met**: session journeys verified. Other journeys last verified in an earlier session |
| 14 | No unresolved critical or high security findings | **Not met** (S-01) |
| 15 | Production env documented and validated | **Met** |
| 16 | Health and readiness correct | **Met** (live; code confirms liveness stays 200 during a database outage) |
| 17 | Backup and recovery verified | **Not met** |
| 18 | Migration and deployment approvals explicit | **Met** (no automatic migrations; auto-deploy off) |

## H. Production approval

**Production deployment is NOT recommended** until M-01 through M-07 are complete.

Once they are, deploying the working-tree fixes needs these steps, each approved separately:

1. Commit the working-tree fixes.
2. Pass CI on that commit.
3. Apply the migrations.
4. Deploy the API manually.
5. Redeploy the web app.
6. Run the smoke tests.

AI stays disabled and is assessed separately.

## AI readiness (separate from the above)

- **Production configuration.** AI is off by default. `render.yaml` sets no AI variables, so all flags default to `false`.
- **Database.** The AI tables are not migrated in production.
- **Current behaviour.** With AI off, the chat endpoint answers 503 `AI_DISABLED`.
- **Tests.** CI and all test configurations pin `AI_ENABLED=false` with an empty `GROQ_API_KEY`.
- **Status: NOT READY for enablement.** It needs:
  - privacy, legal and data-processing approval;
  - the migrations;
  - a scheduled and approved retention job before `AI_CONVERSATION_RETENTION_DAYS` is set.
