# AI assistant: Sprint 2 (assistant UI, feedback, privacy notice)

Status: implemented and tested **locally only**. Nothing committed, deployed or migrated outside throwaway test
databases. Branch: `feat/ai-assistant-ui`. Builds on Phase 1 (`AI_IMPLEMENTATION_AUDIT.md`).
Date: 2026-12-02.

---

## 1. What was added

| Area | Change |
|---|---|
| Page | `/dashboard/ai-assistant` (`apps/web/src/app/(dashboard)/dashboard/ai-assistant/`), component `apps/web/src/modules/ai/ai-assistant-page.tsx` |
| Navigation | "AI Assistant" under *Insights*, shown only with `ai:chat`. `findNavItem` now picks the **longest** matching href, otherwise `/dashboard/ai-assistant` highlighted "Dashboard" |
| UI | conversation history (sidebar at >= 1024px, drawer below), new conversation, open, delete with confirmation, suggested prompts, chat thread, composer, privacy notice, daily allowance, AI-off state, loading / empty / error / retry states, answer feedback (helpful / not helpful, optional comment), copy answer |
| Rendering | `components/markdown-lite.tsx`: React elements only, never raw HTML; links are shown as text (an answer cannot send the user to a URL) |
| Backend | answer feedback and privacy-notice acknowledgement: repositories, service methods, routes, contracts |
| Database | migration `20261202090000_ai_feedback_notice`: `ai_feedback`, `ai_notice_acknowledgements`, enum `AiFeedbackRating` |

Not added (out of scope, unchanged): HR data tools, analytics, actions, approvals, SQL, streaming, any production change.

## 2. Repository vs handoff: conflicts found

| # | Handoff | Repository | Decision |
|---|---|---|---|
| S1 | Route `/dashboard/ai-assistant` | Every other page is top level (`/leave`, `/attendance`); nav matched the first prefix | Built at the requested path; nav matcher changed to longest prefix (tested) |
| S2 | "Add integration tests proving User A cannot read/delete User B's conversations, Company A cannot access B" | Phase 1 `ai.integration.test.ts` already proved read/continue/delete 404s for same-company users, admins and another company | Kept; added guessed-id, id-confusion and feedback ownership tests |
| S3 | "Persist acknowledgement if the architecture supports it" | No user-preference store exists | New append-only table, and the API **enforces** it: chat answers 428 `AI_NOTICE_REQUIRED` until the current version is acknowledged |
| S4 | Integration harness | `Harness.api` had no `put` (PUT is used by employees and identity documents) | Added `'put'` to the test harness type only |

## 3. API changes (all under `/api/v1/ai`, session + ACTIVE membership, CSRF on writes)

| Method | Path | Permission | Request | Success | Errors |
|---|---|---|---|---|---|
| GET | `/notice` | `ai:chat` | - | `{ data: { version, acknowledgedAt \| null } }` | 401, 403 |
| POST | `/notice` | `ai:chat` | `{ version }` strict; since 2026-12-03 the **effective** version from GET (text date + provider + retention) | same shape; idempotent, first time kept | 400 malformed / unknown field; **409** stale version (since 2026-12-03) |
| PUT | `/messages/:messageId/feedback` | `ai:chat` | `{ rating: HELPFUL\|NOT_HELPFUL, comment?: string(<=1000, trimmed; '' clears) }` strict | `{ data: { messageId, rating, comment, updatedAt } }` | 404 not own answer, 400 |
| DELETE | `/messages/:messageId/feedback` | `ai:chat` | - | 204 | 404 not own answer |
| POST | `/chat` (changed) | `ai:chat` | unchanged | unchanged | **new** 428 `AI_NOTICE_REQUIRED` (checked after `AI_DISABLED`, before quota; costs nothing, writes nothing) |
| GET | `/conversations/:id` (changed) | `ai:chat` | unchanged | ASSISTANT messages now carry `feedback: HELPFUL\|NOT_HELPFUL\|null` (optional field, backward compatible) | unchanged |

No permission was added or changed. Feedback works when AI is disabled (no provider involved).

## 4. Ownership and privacy enforcement

- **Conversations:** unchanged from Phase 1: every query filters by `companyId` (tenant runner + RLS) **and** `userId`
  (application). Missing, another user's, another company's: the same 404.
- **Feedback:** `findOwnedAnswer` looks up the message (tenant-scoped, `role = ASSISTANT`) and then its conversation
  filtered by the caller's `userId`. A USER turn, another user's answer, another company's id and a random id all give
  the same 404. The database adds a composite FK `(companyId, messageId) -> ai_messages(companyId, id)`, so a
  cross-company reference is impossible even for a buggy caller, and `ON DELETE CASCADE` removes feedback with its
  conversation. One row per message and user (unique index); a concurrent duplicate falls back to an update.
- **Notice acknowledgements:** append-only (SELECT/INSERT policies only; `hr_app` has no UPDATE/DELETE). Unique per
  company, user and version. **It records that this user read the notice; it is not company approval** to process
  employee information with an external provider (blocker B2 remains open).
- Feedback comments are stored only in GSC Peoples and are never sent to the provider.

## 5. Streaming investigation (no streaming implemented)

Request path in production: browser -> Vercel (Next.js `rewrites()` maps `/api/v1/:path*` to `RENDER_API_URL`, an
**external rewrite** served by Vercel's CDN proxy, not a function) -> Render (Express). Locally the browser calls the
API directly (cross-origin, CORS).

| Question | Finding | Verified? |
|---|---|---|
| Vercel rewrite/proxy | External rewrites are proxied by the CDN. Vercel's changelog states the CDN waits up to **120 s for the origin to start sending** (raised from 30 s). Whether chunks are forwarded unbuffered through an external rewrite is not stated in Vercel's rewrite docs | Documentation only; **needs a staging test** |
| Render | Express on a Render web service can stream chunked responses; no Render-side buffering behaviour was tested | Not verified |
| Express app | `helmet` only, **no compression middleware** (compression would buffer SSE unless flushed). `server.ts` sets keep-alive/header timeouts for the proxy | Verified from source |
| Auth and CSRF | `EventSource` cannot POST or send `X-CSRF-Token`, so streaming must use `fetch()` + `ReadableStream`. Same-origin cookies flow through the rewrite as today | Design finding |
| Disconnect / cancel | Needs `req.on('close')` -> `AbortController` plumbed into the provider (today the provider aborts only on its deadline). Without it a closed tab keeps consuming tokens | Design finding |
| Error after stream starts | Status is already 200: errors must be in-band events, the client must discard the partial answer, and the exchange must be persisted only on completion. The provider's retry cannot apply after the first byte | Design finding |
| Usage metering | Token counts arrive only at the end of a stream (OpenAI-compatible `stream_options.include_usage`); Groq support for it must be confirmed. Aborted streams need an estimated or zero count, which weakens budgets | **Needs provider verification** |
| Browser support | Streaming `fetch` response bodies work in all current evergreen browsers | Known |
| Provider | Groq's OpenAI-compatible API supports `stream: true`. gpt-oss may emit `reasoning` deltas that must be dropped, as in the non-streaming path | Not tested (no real Groq call has been made) |

**Decision:** streaming was **not implemented** in Sprint 2. It cannot be shown to be reliable through the Vercel
external rewrite without a staging test. Answers are capped at 1,500 tokens and the request deadline is 20 s (well
inside the 120 s CDN window), so the current non-streaming chat works through the proxy unchanged. The UI shows a
"writing" indicator while waiting.

**To add it later (needs approval):** a separate `POST /ai/chat/stream` (SSE over fetch: `delta`, `done` with the
persisted message ids, `error`), behind a flag, with abort plumbing, persistence on completion only, and the existing
`POST /ai/chat` kept as the fallback.

### 5.1 Staging verification required before streaming is reconsidered

Re-confirmed 2026-12-02 (continuation session): keep the non-streaming implementation. Streaming must not be built
until a **throwaway probe** proves the transport. The probe is not the feature: a temporary, unauthenticated-data,
flag-guarded route on the **staging** Render service (never production) that emits one SSE event per second with
no AI call, for example `GET /api/v1/_probe/stream?seconds=N`, removed after the test.

Run every check from a browser on the staging Vercel URL (so requests go through the external rewrite), and also
with `curl -N` against both the Vercel URL and the Render URL directly, to separate Vercel from Render behaviour.

| # | Check | Pass criterion |
|---|---|---|
| T1 | First byte through Vercel rewrite | First event arrives < 2 s after the request (curl `time_starttransfer`) |
| T2 | No buffering | Events arrive ~1 s apart in the browser and in `curl -N` via Vercel; not all at the end, not in 4/8/16 KB bursts |
| T3 | Long stream | A 90 s stream completes without truncation or a 502/504 (covers the 1,500-token cap at slow decode rates) |
| T4 | Idle gap | A 25 s gap between events (model "thinking") does not close the connection; if it does, a heartbeat comment interval is required |
| T5 | Client abort | Closing the tab / `AbortController.abort()` triggers `req.on('close')` on Render within 2 s (check staging logs) |
| T6 | Headers survive | `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform` reach the browser; no `Content-Encoding` added by Vercel |
| T7 | Cookies and CSRF | A POST probe with the session cookie and `X-CSRF-Token` streams; the same POST without the token is refused 403 before any byte |
| T8 | Render limits | No Render-side timeout or buffering at 90 s on the staging instance type that production uses |
| T9 | Provider (separate, needs B2 cleared or synthetic text only) | Groq `stream: true` with `stream_options.include_usage` returns a final usage chunk; gpt-oss `reasoning` deltas can be filtered |

If T1-T8 pass, propose the streaming design above for approval with a written cost/abort policy. If T2, T3 or T4
fail, streaming stays off: the current request (20 s deadline, well inside Vercel's 120 s origin wait) is the design.

## 6. Retention: current behaviour and what an approved policy needs

> Update 2026-12-03: items 2 and 4 below are implemented (`AI_CONVERSATION_RETENTION_DAYS`, the
> `purge-ai-conversations` job, and the notice states the period and is re-acknowledged when it changes). Items 1,
> 3 and 5 still need decisions, and no scheduler runs the job. Current source of truth: `PRIVACY_AND_RETENTION.md`.

Current behaviour (as built; **no retention period has been chosen or invented**):

| Data | Kept | Deleted when |
|---|---|---|
| `ai_conversations`, `ai_messages` | Indefinitely | The user deletes the conversation (hard delete, messages cascade); the `users` row is deleted (cascade) |
| `ai_feedback` (incl. comment text) | Indefinitely | Its message is deleted (cascade), the user clears it, or the `users` row is deleted |
| `ai_notice_acknowledgements` | Indefinitely (evidence) | Only if the `users` row is deleted (cascade); `hr_app` cannot delete it |
| `ai_usage_logs` (no content) | Indefinitely | Never by the app (append-only); `userId` becomes NULL if the user row is deleted |
| Suspended/revoked members | Their conversations stay in the database but are unreachable (403); admins cannot read them through the API | - |
| Database backups (Supabase) | Deleted rows remain in backups for the provider's backup window | Outside this application's control |
| Provider (Groq) side | Unknown: depends on Groq's data-processing terms | Blocker B2 |

What must change for a company-approved policy:

1. Owner decision: retention windows for conversations/messages, feedback, usage logs and acknowledgements, and what
   happens when a membership is revoked (purge immediately or after the window).
2. A scheduled purge. BullMQ has no workers today; options are a Render cron job or `pg_cron`. RLS needs a company
   context, so the job must iterate companies with the tenant runner or run a reviewed `SECURITY DEFINER` function.
3. Usage logs and acknowledgements are append-only for `hr_app`: purging them needs the migrator role or a reviewed
   function, if the policy requires it at all (they hold no conversation content).
4. State the retention period in the privacy notice (and bump `AI_NOTICE_VERSION` so everyone re-acknowledges).
5. Decide on export / legal-hold handling before automatic deletion is switched on.

## 7. Tests added

| Suite | New coverage |
|---|---|
| `ai.api.test.ts` (unit, real middleware) | 401 on the 4 new endpoints; notice gate (428, no provider call, no usage row), per-user/per-company, idempotent, stale/unknown version, old version does not count, no permission; feedback set/replace/clear-comment/delete, detail shows rating, 404 for other user/company/USER turn/guessed id, validation, cascade on conversation delete, works with AI off |
| `ai.integration.test.ts` (real PostgreSQL) | notice gate + stored row + idempotence, CSRF on notice and feedback; feedback row contents and update, concurrent first submissions -> one row, other users/admins/other company/guessed ids -> 404 and nothing written, guessed and confused conversation ids, composite-FK refusal of cross-company feedback, cascade on conversation delete |
| `rls`, `runtime-privileges`, `schema-objects` integration | the 2 new tables in the RLS catalogue, fail-closed and cross-company checks, append-only acknowledgements, 2 new CHECK constraints |
| Web `ai-assistant-page.test.tsx` | notice before first message + version sent, 428 brings it back, Enter/Shift+Enter, empty send blocked, suggested prompt, failure keeps text + retry, AI off, daily limit, open stored conversation with feedback state, 404 on open, delete confirm/cancel, drawer on small screens, no access without `ai:chat`, rate/change/clear, comment, failed rating, markdown safety (no HTML, no links), long text wrapping |
| Playwright `e2e-scratch/ai-assistant.spec.ts` | real browser + real API + scratch DB + **local fake provider** (`e2e-scratch/fake-ai-provider.mjs`, OpenAI-compatible, 127.0.0.1 only, throwaway key; the API is pointed at it with `GROQ_BASE_URL`, and real env vars override the repo `.env`, so nothing can reach Groq): unauthenticated redirect + 401s; notice first, API 428 `AI_NOTICE_REQUIRED` before acknowledgement (no provider call, no rows), stored once; chat through the real API creates then continues one conversation (DB rows, usage rows), provider receives no email/user id/company id; conversation switching and new conversation; rate, comment, change, **remove** rating (DB row deleted), delete with cancel/confirm + cascade; AI-off state (simulated via `/ai/usage`); cross-user and cross-company isolation incl. continuing someone else's conversation and PUT/DELETE feedback; responsive at 1440/1280/1024/768/390/360: no horizontal overflow, history sidebar/drawer scrolls on its own, open drawer fits the viewport with delete visible, thread scrolls inside its own box, long unbroken text wraps, composer visible and usable (multi-line message sent). **Status: executed, 13/13 passed** (section 8). |

## 8. Verified results (continuation session, 2026-12-02)

All runs local. No commit, push, deploy, production env change or Supabase migration. Node v24.19.0 was used
(the repo's `engines` field asks for Node 22; no failure was attributable to it).

| Check | Result |
|---|---|
| Contracts unit (`packages/contracts`) | 3 files, **65/65 passed** |
| Web unit (`apps/web`, after the defect fix below) | 39 files, **377/377 passed** |
| API unit (`apps/api`, clean run 13:33, recovered from the previous session's log; no API source changed since) | 34 files, **347/347 passed** |
| API integration on real PostgreSQL (clean run 13:24, recovered; no API source changed since) | 22 files, **441 passed, 1 todo, 0 failed** |
| Workspace typecheck (`pnpm -r typecheck`) | all 4 packages clean |
| Workspace lint (`pnpm -r lint`) | all 4 packages clean, exit 0 |
| API build (`tsup`) | success |
| Web production build (`next build`, run by the Playwright scratch config) | success |
| Playwright AI spec (scratch DB `hr_itest_e2e`, dropped afterwards) | **13/13 passed** (3.4 min) |

Earlier failures, explained:

- The first full integration run (435 passed, 6 failed) failed only on `login ... expected 500 to be 200` in
  `foundation` and `leave-authorization` while the API unit suite ran concurrently. Both files pass alone (30/30)
  and the clean full rerun passed 441/441. Classified as a **load-related flake in existing suites**, not a Sprint 2
  regression. Root cause not investigated.
- The previous session's two API unit failures under concurrent load did not reproduce in the clean run (347/347).
- In this session the first contracts and web runs crashed with `VirtualAlloc failed` / `memory allocation failed`
  (about 3.3 GB of commit memory free). Rerun with `--maxWorkers=2`: both pass. Environment, not code.
- The first Playwright attempt could not launch: Playwright's browser `chromium_headless_shell-1255` is not
  installed. Runs use the installed `chromium_headless_shell-1243` through the config's existing
  `PW_CHROMIUM_EXECUTABLE` variable (nothing downloaded):
  `PW_CHROMIUM_EXECUTABLE=<ms-playwright>\chromium_headless_shell-1243\chrome-headless-shell-win64\chrome-headless-shell.exe npx playwright test --config playwright.scratch.config.ts e2e-scratch/ai-assistant.spec.ts`

Sprint 2 defect found and fixed by the browser run:

- **Delete conversation did not work with a mouse on desktop** (clicks on the upper half of the trash icon).
  The button was centred with `-translate-y-1/2`, and the shared `Button` has `active:translate-y-px`; both set the
  same CSS translate, so on mousedown the button jumped ~17 px down, mouseup landed on the row, and the click event
  went to the `<li>`. Fixed in `components/conversation-list.tsx` by centring with `inset-y-0 my-auto` (layout
  only). jsdom unit tests cannot see this (no layout); the Playwright test now covers it. Other `-translate-y-1/2`
  uses in the app are icons or plain `<button>`s without `active:translate`, so they are not affected.

Test-harness changes (no assertion weakened, no test removed):

- `playwright.scratch.config.ts`: adds the fake provider web server (port 4427) and runs the API with
  `AI_ENABLED=true`, a throwaway `GROQ_API_KEY`, `GROQ_BASE_URL=http://127.0.0.1:4427/v1` and high AI limits. No
  other scratch spec references AI. **The full scratch suite (all specs) was not re-run with this change**; only the
  AI spec was.
- `ai-assistant.spec.ts`: replaced the browser-side `/ai/chat` stub with the real API path; added the cases listed
  in section 7; seeding is one SQL statement per call (each `sql()` spawns a process, and ~120 spawns per responsive
  test made the 390/360 runs time out); scoped the comment textbox locator to its dialog (it matched two elements);
  waits for the drawer's slide-in before measuring it (earlier screenshots were taken mid-animation).

Status by environment:

| | Implemented | Locally tested | Staging verified | Production verified |
|---|---|---|---|---|
| Assistant UI, history, notice gate, feedback | yes | yes (unit, integration, Playwright) | **no** | **no** |
| Migration `20261202090000_ai_feedback_notice` | yes | applied to throwaway test DBs only | **no** | **no** |
| Real Groq provider | yes (Phase 1) | unit tests with a fake `fetch` only; never called | **no** | **no** |
| Streaming | not implemented (decision, section 5.1) | - | - | - |

## 9. Update 2026-12-03 (hardening session)

- The privacy notice now names the processor and states retention, both from `GET /ai/notice` `terms` (server
  configuration). The acknowledged version includes them, so a provider or retention change asks everyone again.
  The client sends back the version it displayed; a stale one gets 409 and the current notice is shown.
- A closed tab or dropped connection aborts the provider call (`CANCELLED` usage row, nothing stored).
- Feedback, notice and delete have their own per-user rate limit.
- New Super Admin endpoint `GET /ai/status` (no UI yet; API only).
- Streaming: decision unchanged (section 5.1); no new evidence was available without a staging environment.
- Verification results of this session: `TESTING_AND_CI.md`.

