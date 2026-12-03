# AI assistant: security review and threat model

Date: 2026-12-03. Scope: `apps/api/src/modules/ai`, `apps/web/src/modules/ai`, `packages/contracts/src/ai.ts`, the
three AI migrations, and the test configurations that touch AI. Method: source review of every AI file plus the
shared middleware the AI routes depend on (`authenticate`, `requireCsrf`, `resolveTenant`, `requirePermission`,
`rateLimit`, `validate`, `errorHandler`), and the automated tests listed per control.

Legend: **Verified** = implemented and covered by an automated test that was run. **Implemented** = in code, not
independently tested. **Open** = not done. **Decision** = needs an owner, legal or business decision.

## 1. Assets and trust boundaries

| Asset | Where | Sensitivity |
|---|---|---|
| Conversation text (user questions, model answers) | `ai_messages`; sent to the provider per request | Whatever users type: may include personal data despite the notice |
| Feedback comments | `ai_feedback` | User-written text; never sent to the provider |
| Usage metadata | `ai_usage_logs` | Ids, model, token counts, status, latency. No content |
| Notice acknowledgements | `ai_notice_acknowledgements` | Evidence record |
| Provider API key | Render environment only | Secret |

Boundaries: browser -> Vercel same-origin rewrite -> Express API (session cookie, CSRF) -> PostgreSQL as `hr_app`
(RLS) and -> provider over HTTPS (bearer key). The model is treated as an untrusted component on the far side of the
provider boundary.

## 2. Controls

### Authentication, membership, permissions

| Control | Status | Evidence |
|---|---|---|
| Every `/api/v1/ai/*` route sits behind `authenticate` + `resolveTenant` (ACTIVE user, ACTIVE membership) | Verified | `ai.api.test.ts` (401 on every endpoint, suspended membership 403), `ai.integration.test.ts` (suspended membership, disabled user) |
| Company and user come only from the validated membership; client-supplied ids ignored | Verified | `ai.api.test.ts` "ignores identity and company supplied by the client"; chat/notice/feedback schemas are strict (unknown fields 400) |
| `ai:chat` gates chat, history, delete, notice, feedback, own usage | Verified | route table in `ai.routes.ts`; role tests for all four roles + unknown role 403 |
| `ai-usage:read:all` (Super Admin only) gates company usage and `GET /ai/status` | Verified | `ai.api.test.ts` "company scope is Super Admin only", "GET /ai/status ... company administrators only" |
| CSRF on every AI write | Verified | `ai.integration.test.ts` (chat, notice, feedback without token -> 403) |

### Tenant isolation and ownership

| Control | Status | Evidence |
|---|---|---|
| Every AI query runs through the tenant runner (adds `companyId`, sets `app.company_id`) | Verified | repositories use only `TenantRunner`; `assertTenantMeta` covers all AI models |
| RLS on all five AI tables, fail closed without tenant context | Verified | `rls.integration.test.ts` catalogue + fail-closed + cross-company checks |
| Conversation privacy within a company (user filter on every query; same 404 for missing / other user / other company) | Verified | unit + integration ownership tests incl. guessed ids, upper-cased ids, message id used as conversation id |
| Feedback only on the caller's own ASSISTANT messages | Verified | `findOwnedAnswer`; unit + integration 404 tests; composite FK refuses cross-company feedback (23503) |
| Append-only usage logs and acknowledgements (no UPDATE/DELETE/TRUNCATE for `hr_app`) | Verified | `runtime-privileges.integration.test.ts`; new test: `hr_app` UPDATE on `ai_usage_logs` -> 42501 |
| Retention job deletes only one company's rows per call, through RLS | Verified | `ai-retention.test.ts`; `ai.integration.test.ts` "conversation retention (real database)" |

Residual: user-level isolation is application-enforced (RLS knows only the company). A bug in a future repository
method that forgets the `userId` filter would expose colleagues' conversations within the same company. Mitigated by
tests on every current method. Recommendation unchanged (audit C7): add `app.user_id` RLS as a separate change.

### Web security

| Control | Status | Evidence |
|---|---|---|
| Input size limits: message 4,000 chars, comment 1,000, JSON body 1 MB, DB CHECK backstops | Verified | contract schemas; `ai.api.test.ts` validation tests |
| Model output rendered without raw HTML; links shown as text | Verified | `markdown-lite.tsx`; `ai-assistant-page.test.tsx` markdown safety tests |
| Burst limit on chat (default 10/min/member) | Verified | `ai.api.test.ts` "per-minute burst limit" |
| **New:** write limit on feedback, notice, delete (default 60/min/member, `AI_WRITE_RATE_LIMIT_PER_MINUTE`) | Verified | `ai.api.test.ts` "write rate limit" |
| Fixed, user-safe error messages; provider status/text never returned | Verified | provider failure mapping tests assert no internals in the body |
| Every response validated against its contract before sending | Implemented | `send()` in `ai.controller.ts` |
| `Cache-Control: no-store` on all API responses | Implemented | `app.ts` (pre-existing) |

### Provider and secrets

| Control | Status | Evidence |
|---|---|---|
| Key only in the provider closure and `Authorization` header; never logged, returned or serialised | Verified | `groq.provider.test.ts` (key absent from errors/details), `env.ai.test.ts` (not a readable property) |
| No provider key, URL or name in the web source | Verified (source search, 2026-12-03) | case-insensitive search of `apps/web/src` for `groq`, `gsk_`: no match outside test files. The notice shows the processor name it receives from `GET /ai/notice`; no `NEXT_PUBLIC_*` AI variable exists |
| **New:** provider URL may not contain credentials, query or fragment; HTTPS required in production | Verified | `env.ai.test.ts` |
| Fake provider cannot be configured in production (it is plain http on 127.0.0.1) | Verified | `env.ai.test.ts` "local fake provider ... cannot be configured in production"; the fake lives in `apps/web/e2e-scratch/` and is not part of any build |
| Tests never use the real key: unit/integration configs pin `AI_ENABLED=false`, `GROQ_API_KEY=''`; Playwright configs override the repo `.env` | Verified | `vitest*.config.ts`, `playwright*.config.ts` |
| Timeout (one deadline across retries), one retry on network/5xx only, no retry on 429/4xx/cancellation | Verified | `groq.provider.test.ts` |
| **New:** cancellation: a client disconnect aborts the provider call; recorded as `CANCELLED`; nothing stored | Verified | `groq.provider.test.ts`, `ai.api.test.ts` "client disconnect" |

### Prompt injection and data boundaries

| Control | Status | Evidence |
|---|---|---|
| Default (`AI_HR_TOOLS_ENABLED=false`): the model has no tools, no SQL, no database or file access, no write path | Verified | no tool definitions are sent; a forged tool call answers 502 and runs nothing (`ai.api.test.ts`) |
| With HR tools on: allowlisted, permission-filtered, strictly validated, read-only, tenant-scoped tools returning aggregates only; full model in `AI_TOOL_SECURITY_MODEL.md` | Verified locally | `tool-runner.test.ts`, `hr-tools.integration.test.ts` |
| Prompt carries no personal data: role label and date only, no name/email/ids | Verified | `ai.api.test.ts` prompt composition test; Playwright asserts the fake provider saw no email/user id/company id |
| The system prompt is not a security control | Design | Authorization never depends on model output |
| Model output is untrusted: rendered as text, not executed, not used to authorise anything | Verified | rendering tests above |
| History sent to the model is the caller's own conversation only | Verified | ownership check precedes history load |

Residual: a user can ask the model to ignore its instructions. Impact today is limited to the content of that user's
own answer (no data or tools to misuse). With HR tools on, an injected instruction can at most make the model call
tools the user may already use, within the user's own scope, read-only; results are aggregates without names.
Document retrieval (later) must follow the same pattern.

### Abuse and cost

| Control | Status | Evidence |
|---|---|---|
| Daily user and company allowances counted from `ai_usage_logs` (UTC days) | Verified | unit + integration budget tests |
| Concurrent requests cannot exceed either allowance, **also across API instances**: per-company advisory lock + reservation rows with expiry (`ai_usage_reservations`), consumed atomically with the usage row | Verified | `ai.api.test.ts` "daily allowance under concurrency"; integration "shared daily allowance across independent API instances" |
| Failed and cancelled calls count against the allowance (they may cost tokens) | Verified | "counts failed provider calls against the budget", cancellation test |
| Output tokens capped (`AI_MAX_OUTPUT_TOKENS`), history capped (20 turns, 24,000 chars) | Verified | service tests |

Shared enforcement review (second session): reserve and record both take the per-company advisory lock
(`pg_advisory_xact_lock`) in READ COMMITTED transactions. **Fixed:** `record()` previously did not take the lock, so a
`reserve()` on another instance could count usage rows before and reservations after a commit and miss that request
once (over-admission by one). Proven by a test that holds the lock and shows `record()` waits (the test fails without
the fix). Verified: atomic user and company checks; 2-3 independent instances; concurrency; UTC day boundaries
(23:59:59.999 yesterday not counted, 00:00:00 counted); requests in flight across midnight still hold a slot; expiry
and clean-up of a crashed instance's reservation; release idempotent; cancellation and provider failures recorded and
counted with the reservation consumed; one usage row (summed tokens) per chat even with tool rounds.

Residual: the per-minute burst limits are still per process (with N instances a user gets up to N times the burst,
same caveat as the login limiter, B7). The daily allowance, which bounds cost, is shared. A crashed instance's
reservation stops counting when it expires (provider timeout x 3 + 60 s).

## 3. Observability without leakage

Log events (metadata only): `ai.chat`, `ai.chat.failed`, `ai.chat.cancelled`, `ai.chat.disabled`,
`ai.chat.notice_required`, `ai.chat.quota_exceeded`, `ai.chat.rate_limited`, `ai.write.rate_limited`,
`ai.usage.record_failed`, `ai.retention.*`. Each carries the request id (`x-request-id`), company id, user id and,
where relevant, provider, model, kind, HTTP status, sanitised provider code, latency, token counts,
`usageReported`, `consecutiveFailures`. Never: prompt or answer text, provider free-text errors, keys, cookies,
session ids, emails.

`GET /api/v1/ai/status` (Super Admin) returns the provider state (`disabled`, `not_configured`, `degraded`, `ready`),
display name, model, limits, retention, notice version, and **the caller's company's** last-24h counts. It does not
expose other tenants' activity, endpoint URLs or credentials (asserted in `ai.api.test.ts`).

## 4. Residual risks (ranked)

1. **External processing of whatever users type** (Decision, blocker B2). Technical controls (notice, no automatic
   HR data, minimal prompt) reduce but cannot remove it.
2. Same-company conversation privacy is application-enforced only (C7).
3. Per-process burst limits under horizontal scaling (B7); daily allowance is shared.
3a. HR tools (when enabled): small-group counts can identify individuals in context (P8).
4. Backups retain deleted conversations for the database provider's backup window.
5. Prompt injection with tools on: bounded to the user's own read-only scope (see `AI_TOOL_SECURITY_MODEL.md`).
