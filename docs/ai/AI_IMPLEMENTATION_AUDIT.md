# AI Intelligence: implementation audit (Phase 0) and foundation (Phase 1)

Status: Phase 1 implemented and tested locally. Not deployed, not verified against staging. Sprint 2 (assistant UI,
feedback, privacy notice): see `SPRINT_2_ASSISTANT_UI.md`. Hardening of 2026-12-03 (cancellation, concurrency-safe
allowances, notice terms, retention job, status view, write limiter, CI): section 15 below, and `SECURITY_REVIEW.md`,
`PRIVACY_AND_RETENTION.md`, `TESTING_AND_CI.md`, `DEPLOYMENT_CHECKLIST.md`, `RELEASE_READINESS.md`.
Source specification: *GSC Peoples - AI-Powered HR & People Intelligence, PRD v1.0* (the "AI PRD").
Date: 2026-12-01.

This document records what the existing repository actually does (from source, not from README files), where the
AI PRD disagrees with it, and how the AI foundation was built on top of it.

---

## 1. Existing architecture (verified from source)

| Layer | What exists | Where |
|---|---|---|
| Monorepo | pnpm workspaces: `apps/api`, `apps/web`, `packages/contracts`, `packages/shared`, `packages/config` | `pnpm-workspace.yaml` |
| Backend | Express 5, TypeScript ESM, bundled by tsup, run on Render | `apps/api/src/app.ts`, `server.ts`, `render.yaml` |
| API prefix | `/api/v1` | `apps/api/src/shared/constants/index.ts` |
| Database | PostgreSQL, schema `hr`. Local PostgreSQL in development, Supabase PostgreSQL in production (database only) | `config/env.ts` (`DB_TARGET`) |
| ORM | Prisma 7.10 with `@prisma/adapter-pg`; migrations are hand-reviewed SQL in `src/database/migrations` | `src/database/prisma/schema.prisma` |
| DB roles | `hr_app` (runtime, NOSUPERUSER, NOBYPASSRLS, owns nothing) and `hr_migrator` (owner, migrations only) | `scripts/db/setup-local-db.sql` |
| Frontend | Next.js 16 App Router, React 19, Tailwind 4, shadcn-style components, on Vercel. Same-origin `/api/v1/*` rewrite to Render | `apps/web/next.config.ts` |
| Shared contracts | Zod schemas and the permission registry, consumed as TypeScript source by API and web | `packages/contracts/src` |
| Background jobs | BullMQ/ioredis scaffolding only: queue factory, one queue name, **no workers**; disabled when `REDIS_URL` is empty | `apps/api/src/queues` |
| CI | **None in the repository** (no `.github/workflows`) | n/a |
| Tests | Vitest unit tests (no database), Vitest integration tests on a throwaway scratch database `hr_itest`, Playwright suites in `apps/web/e2e*` | `vitest*.config.ts` |

## 2. Reusable backend services

| Concern | Reuse | Notes for AI |
|---|---|---|
| Tenant-scoped data access | `createTenantRunner` / `TenantRunner` (`database/tenant/tenant-db.ts`) | Adds `companyId` to every query, refuses relation writes, client ids and `companyId` changes, and sets `app.company_id` for RLS. The AI repositories use only this. |
| Authorization | `requirePermission`, `requireAnyPermission`, `requireCan`, `can()` (`middleware/authorization/authorize.ts`, `packages/contracts/src/authorization.ts`) | AI routes gate with `requirePermission`. Future data tools must call `can()` with server-resolved facts. |
| Team scope | `resolveTeamEmployeeIds` (`modules/authorization/team-scope.ts`) | Required by the future Manager tools (direct + indirect reports). |
| Employee read scope | `readScopeFor`, `maySeePrivate`, `toEmployeeDto` (`modules/employees/employees.service.ts`) | Reuse in `get_employee_directory`; never re-implement field masking. |
| Attendance and leave rules | `attendance.rules.ts`, `leave.rules.ts` (company day, working status, leave-day counting) | Tools must call these, never ask the model to compute balances. |
| Validation | `validate({ body, query, params })` with Zod | Used by every AI route. |
| Errors | `AppError` family and the central `errorHandler` (standard `{ error: { code, message, requestId } }`) | `AiError` extends `AppError`. |
| Rate limiting | `rateLimit()` in-memory fixed window | Reused for the per-user AI burst limit. |
| Audit | `recordAudit(db, entry)` | Not used in Phase 1 (no AI writes to HR data). Needed when write-capable workflows exist. |
| Outbound HTTP | `integrations/external/http-client.ts` (GET only, retries) | Not reused: the Groq provider needs POST, one shared deadline across retries and 429 handling. |

**Finding:** dashboard aggregates are computed inline in `modules/dashboard/dashboard.routes.ts`, not in a reusable
service. Sprint 3 tools (`get_employee_statistics`, `get_attendance_summary`, ...) must first extract those queries
into services that both the dashboard route and the AI tools call. Otherwise HR business logic gets duplicated, which
the AI PRD forbids.

## 3. Authentication and authorization flow

1. `authenticate` (`middleware/auth/authenticate.ts`): the `gsc_session` httpOnly cookie is checked against
   `user_sessions` (or a bearer token in `sso`/`development` modes). This sets `req.identity` and proves who the caller is.
2. `requireCsrf`: double-submit CSRF check on cookie-authenticated writes.
3. `resolveTenant` (`middleware/auth/resolve-tenant.ts`): finds the ACTIVE membership of the ACTIVE user in the company
   named by the verified identity, and sets `req.user` (`userId`, `companyId`, `employeeId`, `roles`, `permissions`).
   Permissions come from the code registry (`ROLE_PERMISSIONS`), not from the `role_permissions` table. Request
   headers, params, query and body never set the company. The rest of the request runs inside `runInTenantContext`.
4. The route gate (`requirePermission`) runs next, then the row-level checks (`can()`) in services.

Inactive memberships (`INVITED`, `SUSPENDED`, `REVOKED`) and `DISABLED` users get 403 or 401 before any AI code runs.

## 4. Tenant isolation mechanisms

- **Application layer:** the tenant facade `TenantDb` scopes every operation. `assertTenantMeta()` refuses to start the
  API if any model other than `Company`/`User` lacks `companyId`.
- **Database layer:** RLS on every tenant table, `USING/WITH CHECK ("companyId" = current_company_id())`, which fails
  closed without `app.company_id`. Append-only tables have only SELECT and INSERT policies, and `hr_app` has no
  UPDATE/DELETE grant on them.
- **Referential layer:** composite foreign keys `(companyId, xId) -> (companyId, id)`, so no row can reference another
  company's row.
- **Tests:** `rls.integration.test.ts` and `runtime-privileges.integration.test.ts` pin the exact list of RLS tables,
  policies and grants. Any new table must be registered there.

## 5. Existing database models

`Company` (tenancy root), `User` (global identity), `Role`, `RolePermission`, `CompanyMembership`, `Department`,
`Designation`, `Holiday`, `Employee`, `EmployeeNumberSequence`, `EmployeeAuditLog`, `OnboardingTemplateTask`,
`OnboardingTask`, `AttendanceRecord`, `AttendanceCorrection`, `LeaveType`, `LeaveBalance`, `LeaveRequest`,
`EmployeeDocument`, `EmployeeIdentityDocument` (encrypted government ID), `Notification`, `UserSession`,
`PasswordResetToken`, `InvitationToken`, `AuditLog`. Ids are `TEXT` UUIDs generated by Prisma.

## 6. PRD vs repository: conflicts and recommended corrections

None of these were resolved silently. Each row states what was built and why.

| # | AI PRD says | Repository reality | Decision / recommendation |
|---|---|---|---|
| C1 | Backend: "Next.js Server Routes", suggested `src/modules/ai` | Backend is the Express API on Render; Next.js only proxies `/api/v1/*` | **Built in Express** (`apps/api/src/modules/ai`). No Next.js API routes. |
| C2 | Authentication: Supabase Auth | First-party cookie sessions; Supabase Auth deliberately not used (`docs/architecture/auth-deviation.md`) | **Reused the existing session auth.** Supabase Auth was not introduced. |
| C3 | Endpoints under `/api/ai/*` | All routes are under `/api/v1` | **`/api/v1/ai/*`.** |
| C4 | Response `{ success: true, data: {...} }` | Every endpoint returns `{ data }` / `{ error: { code, message } }` | **Existing envelope kept**, so one error handler and one client parser serve the whole app. Contract: `packages/contracts/src/ai.ts`. |
| C5 | `ai_messages` has no `company_id` | The tenant layer refuses any model without `companyId` (`assertTenantMeta`), and RLS keys on it | **`companyId` added to `ai_messages`**, with a composite FK to `ai_conversations`. |
| C6 | Table `ai_usage_logs` columns: no error detail | n/a | Kept as specified, plus `status` as an enum (`SUCCESS`, `PROVIDER_ERROR`, `RATE_LIMITED`, `TIMEOUT`, `BAD_RESPONSE`). No prompt text, no conversation id. |
| C7 | "user-level conversation access" at the RLS level | RLS knows only `app.company_id`; there is no `app.user_id` setting | **User ownership enforced in the application** (every conversation query filters by `userId`, and 404 for non-owners). Company isolation is enforced by RLS. *Recommendation:* if user-level RLS is required, add `app.user_id` to the tenant runner as a separate, reviewed change that affects all modules. |
| C8 | UUID columns typed `UUID` | All ids are `TEXT` holding UUIDs | **`TEXT`**, consistent with every existing FK. |
| C9 | Design tokens table (PRD section 5) | The PRD table's value column is shifted by one row (e.g. "White #090909") | Not relevant to Phase 1 (no UI). *Recommendation:* use the existing `apps/web` tokens when the UI is built; ask for a corrected table. |
| C10 | `GROQ_*`, `AI_*` env vars | Env is validated centrally by Zod (`config/env.ts`) | **Added to the existing schema.** `AI_ENABLED=true` without `GROQ_API_KEY` fails at startup (same pattern as `MAIL_DRIVER=smtp`). `AI_RATE_LIMIT_PER_MINUTE` added for the burst limit. |
| C11 | pgvector for embeddings (Sprint 5) | Supabase supports pgvector, but the extension is not installed and `hr_migrator` may lack the right to `CREATE EXTENSION` | **Out of scope for Phase 1.** Blocker B4. |
| C12 | Feedback endpoint and `ai_feedback` table | n/a | Done in Sprint 2 (`SPRINT_2_ASSISTANT_UI.md`). |

## 7. AI module architecture (as built)

```
apps/api/src/modules/ai/
  ai.routes.ts                  /api/v1/ai router: permission gates, validation, per-user burst limiter
  ai.controller.ts              thin handlers; every response parsed with its contract schema before sending
  ai.errors.ts                  AiProviderError (classified provider failure) and AiError (client-facing, Retry-After)
  ai.config.ts                  AiConfig from env; provider factory (null when AI is off)
  services/ai.service.ts        chat flow, history selection, conversations, usage summary
  services/ai-usage.service.ts  daily budgets (DB-counted), metering, usage summary
  providers/ai-provider.ts      provider interface (vendor-neutral)
  providers/groq.provider.ts    Groq OpenAI-compatible client: deadline, bounded retry, Zod-validated envelope
  prompts/system.prompt.ts      role-aware system prompt with no personal data
  repositories/ai.repositories.ts  conversation, message and usage repositories over the tenant runner
  testing/in-memory-ai-store.ts unit-test doubles (store + scripted provider)
apps/web/src/modules/ai/        api.ts, types.ts, errors.ts, hooks.ts (no UI yet)
packages/contracts/src/ai.ts    shared Zod contracts and AI error codes
```

**Chat request flow:**
`authenticate -> requireCsrf -> resolveTenant -> requirePermission(ai:chat) -> burst limit -> validate -> service`

1. If AI is off, answer 503 `AI_DISABLED`.
2. Check the daily budget (user, then company) from `ai_usage_logs`. Over budget answers 429 with Retry-After.
3. If a `conversationId` was sent, look it up by `(company via tenant, userId, id)`. Not found answers 404. The same
   404 covers "someone else's" and "another company's", so the endpoint cannot be used to discover which ids exist.
4. Build the prompt: system prompt, then up to 20 prior turns within 24,000 characters, then the new message.
5. Call the provider. No database transaction is held open during the call.
6. Always write a usage row (on success or failure).
7. On success, write the conversation (if new), the user turn and the answer in one transaction. On failure, nothing
   else is written.

The model has **no tools and no database access** in Phase 1. The system prompt tells it that it cannot see company
data. The prompt is not treated as a security control.

## 8. Database models (migration `20261201090000_ai_foundation`)

| Table | Key columns | Isolation | Notes |
|---|---|---|---|
| `ai_conversations` | `id`, `companyId`, `userId` → users (CASCADE), `title` (1-200), timestamps | RLS FOR ALL | Index `(companyId, userId, updatedAt)` |
| `ai_messages` | `id`, `companyId`, `conversationId`, `role` enum USER/ASSISTANT, `content` (1-32000), `model`, `tokenUsage` JSONB, `createdAt` | RLS FOR ALL; composite FK `(companyId, conversationId)` with ON DELETE CASCADE | Index `(companyId, conversationId, createdAt)` |
| `ai_usage_logs` | `id`, `companyId`, `userId` → users (SET NULL), `model`, `requestType`, token counts, `status` enum, `latencyMs`, `createdAt` | RLS SELECT + INSERT only; `hr_app` has UPDATE/DELETE/TRUNCATE revoked (**append-only**) | Indexes `(companyId, createdAt)`, `(companyId, userId, createdAt)` |

The migration is additive and idempotent (`IF NOT EXISTS`, guarded constraint and grant blocks), and its header
contains the reversal SQL. No embedding or vector tables.

## 9. API contracts

All endpoints require a session, an ACTIVE membership and CSRF on writes. Zod schemas live in `packages/contracts/src/ai.ts`.

| Method | Path | Permission | Request | Success |
|---|---|---|---|---|
| POST | `/api/v1/ai/chat` | `ai:chat` | `{ message: string(1..4000, trimmed), conversationId?: uuid }` (strict: unknown fields give 400) | 200 `{ data: { conversationId, userMessage, message, type: 'general', sources: [], suggestedQuestions: [] } }` |
| GET | `/api/v1/ai/conversations` | `ai:chat` | `?page=1&pageSize=20` (max 50) | 200 `{ data: ConversationSummary[], page: { page, pageSize, total } }`, own only, newest first |
| GET | `/api/v1/ai/conversations/:id` | `ai:chat` | `:id` uuid | 200 `{ data: { ...summary, messages[] } }` (last 200), or 404 |
| DELETE | `/api/v1/ai/conversations/:id` | `ai:chat` | `:id` uuid | 204, or 404. Hard delete including messages |
| GET | `/api/v1/ai/usage` | `ai:chat` (self) / `ai-usage:read:all` (company) | `?scope=self\|company&days=1..90` | 200 `{ data: { scope, days, since, totals, today, enabled } }` |

**Error codes (standard error body):** `AI_DISABLED` 503, `AI_QUOTA_EXCEEDED` 429 (+Retry-After),
`AI_PROVIDER_BUSY` 503 (+Retry-After), `AI_TIMEOUT` 504, `AI_UNAVAILABLE` 503/502, `AI_BAD_RESPONSE` 502,
`RATE_LIMITED` 429 (burst), plus the existing `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `VALIDATION_ERROR`. Messages
are fixed, user-safe strings. Provider status codes and provider error text are never returned.

**Permissions added** (`packages/contracts/src/permissions.ts`): `ai:chat` for all four roles, and
`ai-usage:read:all` for Super Admin only (AI PRD role table: "System-level AI usage overview").

## 10. Environment variables

Server-side only, validated in `apps/api/src/config/env.ts`, placeholders in the root `.env.example`.

| Variable | Default | Notes |
|---|---|---|
| `AI_ENABLED` | `false` | `true` requires `GROQ_API_KEY` (startup fails otherwise) |
| `GROQ_API_KEY` | none | **Secret.** Render environment only. Never in `NEXT_PUBLIC_*`, never logged |
| `GROQ_MODEL` | `openai/gpt-oss-20b` | |
| `GROQ_BASE_URL` | `https://api.groq.com/openai/v1` | Must be https in production |
| `AI_MAX_OUTPUT_TOKENS` | `1500` | 64-8192 |
| `AI_REQUEST_TIMEOUT_MS` | `20000` | One deadline for all attempts |
| `AI_DAILY_USER_LIMIT` | `30` | Chat requests per user per UTC day |
| `AI_DAILY_COMPANY_LIMIT` | `200` | Per company per UTC day |
| `AI_RATE_LIMIT_PER_MINUTE` | `10` | Per-user burst limit |
| `AI_PROVIDER` | `groq` | Added 2026-12-03. Provider implementation; part of the notice version |
| `AI_WRITE_RATE_LIMIT_PER_MINUTE` | `60` | Added 2026-12-03. Feedback/notice/delete per user per minute |
| `AI_CONVERSATION_RETENTION_DAYS` | empty | Added 2026-12-03. Automatic deletion period; set only once the purge job is scheduled |

**Loading:** the API loads the repository-root `.env` (never overriding real environment variables). The root is found
from the module's own location, not the working directory, and only a directory containing `pnpm-workspace.yaml`
counts. This was verified from the repo root, `apps/api`, `apps/web`, an unrelated directory, and a bundle at `dist/`
depth. Before this change the built `dist/server.js` resolved `.env` one directory above the repository (pre-existing
bug, affected local `pnpm start` only). Unit and integration test configs pin `AI_ENABLED=false` and
`GROQ_API_KEY=''`, so a developer's real key can never reach a test.

`render.yaml` was **not** changed (no production configuration was modified). See blocker B1.

## 11. Required migrations

`apps/api/src/database/migrations/20261201090000_ai_foundation/migration.sql`. Apply with the existing workflow:
`pnpm --filter @gsc/api db:migrate:deploy` as `hr_migrator`. It has been applied only to the throwaway integration
database. It has **not** been applied to the local `hr_db` or to Supabase.

## 12. Security risks and mitigations

| Risk | Mitigation (Phase 1) | Residual |
|---|---|---|
| API key exposure | Server-side only. Lives in the provider closure and the `Authorization` header. Errors and logs carry status and a sanitized provider code only. Tests assert the key never appears in errors, request bodies or serialized providers. The web app has no reference to Groq. | Key rotation is manual (Render env) |
| Cross-company access | Tenant runner + RLS + composite FK, tested on real Postgres (incl. a direct `hr_app` insert of a cross-company message, refused with 23503) | None known |
| Cross-user access within a company | `userId` filter on every conversation query; 404 for non-owners incl. Super Admin | Application-layer only (C7) |
| Existence oracle via conversation ids | Same 404 for missing / other user / other company | None known |
| Prompt injection | No tools, no data access, no write paths in Phase 1; system prompt instructs refusal | Becomes material in Sprint 3/5: tools must enforce authorization themselves; retrieved document text must be treated as data |
| Sensitive data sent to Groq | Phase 1 sends only the user's own text, prior turns of their own conversation, and the role label. No names, emails, ids or HR records. | **Users can type anything.** Needs the PRD's user-facing AI notice and Groq data-processing review (B2) |
| Model reasoning leakage | gpt-oss `reasoning` field ignored, never stored or returned | n/a |
| Cost overrun | DB-counted daily user and company budgets, per-user burst limit, output token cap, history cap, no unbounded retries (1 retry on 5xx/network only, no retry on 429) | ~~Concurrent requests can exceed a budget by a few~~ Fixed 2026-12-03 with in-flight reservations (exact on one instance) |
| Provider outage | 503/504 with fixed messages; HR features unaffected; `AI_ENABLED=false` kill switch keeps history and deletion available | n/a |
| Usage tampering | `ai_usage_logs` append-only at both the RLS and grant level | n/a |
| Retention | User deletion is a hard delete (CASCADE); usage rows contain no content | No automatic retention window yet (B3) |

## 13. Testing strategy and results

| Suite | Scope | Result (local, 2026-12-01) |
|---|---|---|
| `providers/groq.provider.test.ts` | success, invalid key, 429 + Retry-After, timeout, 5 malformed shapes, 5xx retry/recover, persistent 5xx and network failure, other 4xx, no key leakage | 14/14 pass |
| `ai.api.test.ts` | real middleware chain, in-memory store: 401 on every endpoint, inactive membership, unknown role, all 4 roles, client-supplied company ignored, validation, persistence, prompt composition and PII absence, ownership/company 404s, AI disabled, 6 provider failure mappings, daily user/company budgets, burst limit, list/get/delete, usage scopes | 32/32 pass |
| `services/ai.service.test.ts`, `config/env.ai.test.ts` | history budget, title, system prompt, UTC day, env validation | 16/16 pass |
| `ai.integration.test.ts` (real PostgreSQL) | DB rows for chat, history ordering, failure writes only usage, CSRF, suspended membership, disabled user, ownership/company 404s, composite-FK refusal, hard delete + cascade + usage retained, usage totals, DB-counted budget | 13/13 pass |
| `rls.integration.test.ts`, `runtime-privileges.integration.test.ts` | extended with the 3 AI tables (catalog, fail-closed, cross-company, append-only grants) | pass |
| Web `modules/ai/ai.test.tsx` | API client (no identity sent, CSRF, contract parsing, 401 redirect), 13 error mappings, loading/success/error states, chat optimistic send, retry, double-send guard, load/reset, delete | 25/25 pass |
| Contracts `permissions.test.ts` | AI permissions per role | pass |
| Regression | full workspace `typecheck`, `lint`, unit tests; full API integration suite | see handoff report |

Not done: any test against the real Groq API; staging verification. Playwright UI tests now exist and pass locally
(Sprint 2: `SPRINT_2_ASSISTANT_UI.md` section 8, 13/13, using a local fake provider).

## 14. Missing infrastructure and blockers

| # | Blocker | Needed for | Owner action |
|---|---|---|---|
| B1 | Render has no `AI_*`/`GROQ_*` variables, and `render.yaml` does not declare them | Any deployed AI | Add them as Render secrets/vars (keep `AI_ENABLED=false` until B2 is cleared), then apply the migration on Supabase |
| B2 | Groq data-processing, retention and privacy terms not reviewed; no company approval to process real employee data | Enabling AI for real users (AI PRD section 8) | Legal/owner review. The user-facing notice now exists and is enforced by the API (Sprint 2); a user's acknowledgement is not company approval |
| B3 | No automatic retention window for AI conversations | AI PRD "retention and deletion rules" | **Partly resolved 2026-12-03:** configurable `AI_CONVERSATION_RETENTION_DAYS` + `jobs/purge-ai-conversations.ts` (tested). Still needed: the owner's retention decision and an external scheduler (none exists in the repository) |
| B4 | pgvector not installed; extension rights for `hr_migrator` on Supabase unverified | Sprint 5 knowledge base | Verify `CREATE EXTENSION vector` on Supabase |
| B5 | No CI pipeline in the repository | Automated regression on every change | **Workflow added 2026-12-03** (`.github/workflows/ci.yml`: lint, typecheck, unit, builds, integration on a Postgres service). Not yet run on GitHub (nothing pushed) |
| B6 | Dashboard aggregates live inside route handlers | Sprint 3 HR data tools without duplicated logic | Extract into services first |
| B7 | In-memory burst limiter is per process | Multi-instance Render | Fine for the documented single-instance topology; move to Redis if scaled out |
| B8 | Streaming (SSE) not implemented | AI PRD "streaming responses where supported" | Investigated in Sprint 2 (`SPRINT_2_ASSISTANT_UI.md` section 5): not implemented; needs a staging test through the Vercel external rewrite |

## 15. Hardening (2026-12-03)

| Change | Files | Tests |
|---|---|---|
| Caller cancellation: `AiCompletionRequest.signal`; the chat controller aborts the provider call when the client disconnects; new provider error kind `cancelled` and usage status `CANCELLED`; nothing persisted | `providers/ai-provider.ts`, `providers/groq.provider.ts`, `ai.errors.ts`, `ai.controller.ts`, `services/ai.service.ts` | `groq.provider.test.ts`, `ai.api.test.ts` "client disconnect" |
| Provider selection: `AI_PROVIDER` (only `groq`), provider registry with the user-facing processor name; provider URL may not carry credentials/query/fragment | `config/env.ts`, `ai.config.ts` | `env.ai.test.ts` |
| Concurrency-safe daily allowances: `reserve()` counts in-flight requests in arrival order; released after the usage row is written | `services/ai-usage.service.ts`, `services/ai.service.ts` | `ai.api.test.ts` "daily allowance under concurrency" |
| Notice terms: effective version = text date + provider + retention (`aiNoticeVersion`); GET returns `terms`; POST must echo the shown version (409 if stale) | `packages/contracts/src/ai.ts`, `services/ai.service.ts`, web notice | API, integration and web tests |
| Retention: `AI_CONVERSATION_RETENTION_DAYS`, `purgeExpiredConversations`, CLI `dist/purge-ai-conversations.js` (dry run by default) | `services/ai-retention.ts`, `jobs/purge-ai-conversations.ts`, `tsup.config.ts`, repositories | `ai-retention.test.ts`, integration "conversation retention" |
| Write limiter on feedback/notice/delete (`AI_WRITE_RATE_LIMIT_PER_MINUTE`) and log events for rate-limit hits | `ai.routes.ts` | `ai.api.test.ts` "write rate limit" |
| Observability: request id and provider in every AI log event, `usageReported`, `consecutiveFailures`, events for disabled / notice / quota refusals; `GET /ai/status` (Super Admin, company-scoped figures) | `services/ai.service.ts`, `ai.controller.ts`, `ai.routes.ts`, contracts | `ai.api.test.ts` "GET /ai/status" |
| Migration `20261203090000_ai_notice_terms_cancelled`: enum value `CANCELLED`; notice version CHECK accepts `date+terms` | `database/migrations/...`, `schema.prisma` | integration "hardening migration" |
| CI workflow | `.github/workflows/ci.yml` | not yet run on GitHub |

## 16. Foundation hardening and Sprint 3 (2026-12-03, second session)

| Change | Files | Tests |
|---|---|---|
| Shared daily allowance across instances: `pg_advisory_xact_lock` per company, reservation rows with expiry, consumed in the same transaction as the usage row; in-process set removed | migration `20261204090000_ai_usage_reservations`, `repositories/ai.repositories.ts`, `services/ai-usage.service.ts` | integration "shared daily allowance across independent API instances" (2-3 Prisma clients) |
| Dashboard aggregates extracted to `modules/dashboard/workforce-metrics.ts` (resolves B6), no behaviour change | `dashboard.routes.ts`, `onboarding.routes.ts` | existing dashboard/onboarding tests unchanged and passing |
| Sprint 3 HR data tools (10), tool runner, tool calling in the provider, tool loop, sources/cards/follow-ups, notice `hrData` | see `SPRINT_3_HR_DATA_INTELLIGENCE.md` | `tool-runner.test.ts`, `hr-tools.integration.test.ts`, `ai.api.test.ts`, `groq.provider.test.ts`, web tests |
| Migration `20261204100000_ai_hr_tools`: `ai_messages.metadata`, notice CHECK accepts `.hr` | migration, `schema.prisma` | schema-objects integration |

