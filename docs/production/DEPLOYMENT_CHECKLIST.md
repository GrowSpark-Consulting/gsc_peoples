# Production deployment checklist

Every step that changes hosted state needs **explicit approval**. This audit deployed nothing, migrated nothing and rotated nothing.
Variable values are in `PRODUCTION_ENVIRONMENT_VARIABLES.md`.

## 0. Current production state (verified 2026-12-04, read-only)

| Item | State | How verified |
|---|---|---|
| API liveness `/api/v1/health` | 200, `database: up` | live GET |
| API readiness `/api/v1/health/ready` | 200 | live GET |
| Vercel rewrite `/api/v1/*` → Render | working | live GET through `gsc-peoples.vercel.app` |
| Web bundle API URL | relative `/api/v1` | client chunk scan |
| PostgreSQL | 17.12, runtime `hr_app` (least privilege) | catalog audit |
| Applied schema | 25 tables. **No** `employee_identity_documents`, **no** `ai_*` tables | catalog audit |
| Pending migrations vs `main` | **6**: `20261127120000_employee_identity_documents`, `20261201090000_ai_foundation`, `20261202090000_ai_feedback_notice`, `20261203090000_ai_notice_terms_cancelled`, `20261204090000_ai_usage_reservations`, `20261204100000_ai_hr_tools` | inferred from the tables present (`hr_app` cannot read `_prisma_migrations`). Consistent with the earlier preflight: 8 applied |
| Pending vs `release/sprint-4-6-ai-kb-copilot` | 7 (the six above plus `20261205090000_kb_policy_documents`) | git diff |
| Commit Render is running | **`5a52403`** (latest `main`; CI green). Deployed around 10:52 UTC on 2026-12-04 | owner confirmation, plus live `/health` uptime reset. Tables rechecked after the deploy: still 25, none of the six new ones |

> **Blocker B-01: CONFIRMED LIVE (2026-12-04).** Production runs `5a52403`, which needs the 6 pending migrations, and they are not applied. All six migrations only **create new tables** (or change those new tables), so login, employees, departments, leave, attendance, documents, dashboards and notifications are unaffected. What fails today:
> - **Adding an employee.** The employee record is created, then the mandatory government-ID upload fails, and the form shows an error with a retry that also fails. That gives a 503 if `IDENTITY_DOC_ENCRYPTION_KEY` is unset on Render (it is not declared in `render.yaml`), otherwise a 500 because the table is missing.
> - **The government-ID panel** on every employee profile.
> - **AI pages** (`/dashboard/ai-assistant`, conversation history, notice, usage) and the AI status card in Settings. AI is off, but these read the missing tables.
>
> Fix: apply the 6 migrations (§3) **and** set `IDENTITY_DOC_ENCRYPTION_KEY`, with the `hr-identity-documents` private bucket created. The alternative is to roll Render back to `f02b376` (the last commit before the identity-document migration), which removes every later feature.

## 1. Pre-flight (local, no hosted access needed)

- [ ] `pnpm install --frozen-lockfile`
- [ ] `pnpm --filter @gsc/api db:generate`
- [ ] `pnpm -r lint`, `pnpm -r typecheck`, `pnpm -r test`: all green
- [ ] `pnpm --filter @gsc/api test:integration` (local PostgreSQL): green
- [ ] `pnpm --filter @gsc/api build` and `NEXT_PUBLIC_API_URL=/api/v1 pnpm --filter @gsc/web build`
- [ ] `pnpm --filter @gsc/web exec playwright test --config playwright.same-origin.config.ts`: green
- [ ] `pnpm audit`: no high or critical findings
- [ ] CI green on the exact commit to be deployed

## 2. Security actions before any real data or users

- [ ] **S-01**: rotate the `hr_app` and `hr_migrator` passwords to long, random, *different* values. Update `SUPABASE_DATABASE_URL` on Render, then restart and check `/health/ready`. Update the operator `.env`.
- [ ] Confirm on Render that `AI_ENABLED`, `AI_HR_TOOLS_ENABLED` and `GROQ_API_KEY` are absent or false.
- [ ] Confirm on Render that `COOKIE_DOMAIN` is empty and `CORS_ORIGINS=https://gsc-peoples.vercel.app`.
- [ ] Confirm that no `DATABASE_URL`, `DIRECT_URL` or `SUPABASE_DIRECT_URL` exists on Render.

## 3. Database migration plan (approval required)

1. **Backup.** Take a `pg_dump -n hr` (as `hr_migrator`, from the operator machine) and record its size and checksum. Confirm the Supabase plan's PITR or daily backups in the dashboard.
2. **Rehearsal on PostgreSQL 17.** Restore the backup into a disposable **PostgreSQL 17** instance and run `pnpm --filter @gsc/api db:migrate:deploy` against it with `DB_TARGET` local. Then run the API against it and the smoke tests in §5. This audit's local integration run used PostgreSQL 18 (only 18 is installed here). **A PostgreSQL 17 rehearsal is still outstanding.**
3. **Maintenance note.** The migrations are additive (new tables, enum values, columns with defaults). Per the earlier preflight rehearsal they take about 0.1 s in total. Enum additions cannot be rolled back.
4. **Apply.** On the operator machine only: `DB_TARGET=supabase pnpm --filter @gsc/api db:migrate:deploy` with `SUPABASE_DIRECT_URL` (`hr_migrator`). **Never** from Render: `preDeployCommand` stays empty.
5. **Verify.** Re-run `scripts/supabase-audit.ts` (read-only) and confirm the new tables have `rls=true` and are owned by `hr_migrator`. Then check `/api/v1/health/ready`.

## 4. Release order

1. Migrations (§3).
2. API on Render: manual deploy of the approved commit. Auto-deploy stays **off** (`autoDeployTrigger: "off"`).
3. Web on Vercel: redeploy. Env vars are baked in at build time.
4. Smoke tests (§5).

Render build and start commands (from `render.yaml`, proven by the current live deploy):

```
buildCommand: corepack pnpm install --frozen-lockfile --prod=false && corepack pnpm --filter @gsc/api db:generate && corepack pnpm --filter @gsc/api build
startCommand: corepack pnpm --filter @gsc/api start
healthCheckPath: /api/v1/health
preDeployCommand: (none)
instances: 1
```

The brief's variant (`corepack enable && pnpm install …`) is equivalent. The `corepack pnpm …` form was kept because it is the one that has actually deployed, and it does not need write access to the Node install directory.

**Render service name.** `render.yaml` names the service `gsc-peoples-api`, but the live host is `gsc-peoples.onrender.com`. Before any Blueprint sync, confirm in the dashboard that the Blueprint is linked to the existing service. If it is not, a sync could create a second, billed service.

## 5. Smoke tests (after every deploy)

Use a disposable test company and test accounts, never real employee records.

1. `GET https://gsc-peoples.vercel.app/api/v1/health` returns 200; `/health/ready` returns 200.
2. Open `/employees` signed out: you are redirected to `/login?next=%2Femployees`.
3. Sign in. DevTools → Application → Cookies → `gsc-peoples.vercel.app` shows:
   - `gsc_session`: HttpOnly, Secure, SameSite=Lax, no Domain;
   - `gsc_csrf`: Secure, SameSite=Lax, not HttpOnly;
   - no cookie for `onrender.com`.
4. In the Network tab, every request goes to `gsc-peoples.vercel.app`.
5. Reload `/employees` and you stay signed in. Close and reopen the browser, and you are still signed in (within 8 h).
6. Create a department: 201. Create a test employee with a fake identity document (needs the migrations applied).
7. Upload a fake PDF (< 1 MB), then a fake PDF of about 9 MB: both succeed. Download: the signed URL works for 60 s, then fails. **The 9 MB upload through the Vercel rewrite is NOT VERIFIED yet** (proxy body-size limit).
8. As an Employee persona, open another employee's document ID: 403/404.
9. Sign out: both cookies are gone, and the back button leads to `/login`.
10. `curl -X OPTIONS -H 'Origin: https://evil.example' -H 'Access-Control-Request-Method: POST' https://gsc-peoples.onrender.com/api/v1/auth/login` returns no `Access-Control-Allow-Origin`.

## 6. Release gates (all must be checked)

- [ ] Pre-flight green (§1)
- [ ] S-01 rotated (§2)
- [ ] Deployed commit identified (B-01)
- [ ] Backup taken **and a restore rehearsed** (ROLLBACK_AND_RECOVERY.md §4)
- [ ] PostgreSQL 17 rehearsal passed
- [ ] Migrations applied with approval
- [ ] Storage bucket `hr-documents` exists and is private; upload and download smoke test passed
- [ ] Smoke tests §5 passed on production
- [ ] AI flags confirmed off
- [ ] Release owner approval recorded
