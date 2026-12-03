# AI assistant: privacy, consent and data retention

Date: 2026-12-03. This document separates what the software does (verified by tests) from what still needs a
decision by an authorised person. Nothing here is legal advice, and no approval has been given.

## 1. What is sent to the AI provider

Per chat request, and only after the user has acknowledged the current notice:

| Sent | Not sent |
|---|---|
| The new message the user typed (max 4,000 characters) | User's name, email, user id, employee id, company id or company name |
| Earlier messages of the **same** conversation, owned by the same user (max 20 turns / 24,000 characters) | Any HR record: employees, attendance, leave, onboarding, documents, payroll |
| A system prompt with the user's **role label** (e.g. "Manager") and today's date | Feedback comments and ratings |
| | Other users' conversations |

Verified by `ai.api.test.ts` (prompt composition, no PII) and the Playwright spec (the fake provider records every
request and the test asserts no email, user id or company id). With `AI_HR_TOOLS_ENABLED=false` (the default) the
assistant has no tools and no database access.

### 1.1 With HR data tools on (`AI_HR_TOOLS_ENABLED=true`, Sprint 3; requires P8)

In addition, tool results within the asking user's own access are sent to the provider, as **aggregates only**:
counts and totals (headcount, present/absent/on-leave days, hours, pending approvals, onboarding completion), names of
departments and leave types, periods, and the user's **own** leave balances. Never sent: employee names, emails,
phone numbers, employee codes, ID numbers, leave reasons or notes, documents. Lists of people are built by the server
and shown to the user under the answer (stored in `ai_messages.metadata` with the conversation, so they are deleted
with it). Verified by `hr-tools.integration.test.ts` ("the model never receives employee names"). `hrData` is part of
the notice version, so switching the tools on makes every user accept the updated notice first.

**Small-group suppression** (`apps/api/src/modules/ai/tools/group-privacy.ts`, threshold `AI_MIN_GROUP_SIZE`, default
5, allowed 2-100, cannot be switched off). Before a team- or company-level result leaves the server:

| Data at risk | Rule |
|---|---|
| Absence, on-leave, leaver, overdue-onboarding, pending-request counts | 1 to k-1 becomes `"suppressed"`; 0 is shown |
| Status breakdowns that add up to a known total (present / absent / not in yet / on leave; onboarding status; current employees by status; approved / pending) | small cells hidden, plus the next smallest until the hidden cells add up to at least k (secondary suppression), so nothing can be found by subtraction |
| Department and leave-type breakdowns, department headcount | groups smaller than k are not named; they are merged into "Other groups", shown only when the merged total is at least k |
| Small populations (a team, the onboarding cohort, a short request queue) | fewer than k people: every sensitive measure of the group is suppressed, zeros included |
| Rare combinations | no tool sends two breakdown dimensions at once; absence by department is treated as one set of cells |

The threshold is server configuration, not a tool argument (strict schemas refuse extra fields), so the model cannot
change it. The model is told not to estimate or derive suppressed values. Exact figures and lists still appear in the
cards under the answer: the user is authorised to see them, and cards never reach the provider. Results about the
caller only (own balance, own attendance) are not suppressed. Verified by `group-privacy.test.ts` (rules, including
a 500-case property test that no hidden set below k is derivable) and `hr-tools.integration.test.ts` (real data).

Residual: combining several questions over time (for example this week minus last week) or the user's own typed text
can still narrow things down; suppression reduces, but does not remove, re-identification risk. Part of P8.

### 1.2 Workforce intelligence (Sprint 4: `/api/v1/insights/*` and `POST /api/v1/ai/insights/observations`)

- `/api/v1/insights/*` (`overview`, `attendance`, `leave`, `onboarding`, `observations`) runs purely on the server
  without calling any external AI provider.
- Scope is resolved independently per section from the caller's validated membership (`company > team > self`).
  Employees never access `overview` or `observations`; managers never access `onboarding`.
- Cross-group comparisons (`byDepartment`, `byStatus`, `byEmploymentType` in overview; `byDepartment` in attendance;
  `byType` and `pendingByDepartment` in leave; `overdueByDepartment` in onboarding) pass server-side small-group
  suppression (`protectRows` / `group-privacy.ts`, `AI_MIN_GROUP_SIZE` default 5). Hidden rows are returned as
  `{ hidden: true, label }` with no counts, rates, or derived percentages.
- Deterministic observations (`GET /api/v1/insights/observations`) are restricted to fixed completed periods
  (`last_month`, `last_4_weeks`) and omit any candidate whose underlying population or count is suppressed.
- Optional AI wording (`POST /api/v1/ai/insights/observations`) reuses the notice gate (428 `AI_NOTICE_REQUIRED`),
  daily quota, and usage logging. Only observation IDs, kinds, areas, periods, and unsuppressed `facts` are sent to the
  provider (never employee names, emails, IDs, or suppressed values). Every returned sentence is validated to reject
  invented numbers, unknown IDs, and causal/prescriptive language, falling back to server wording. P8 remains **Pending**.

Employee data is **not** used to train anything by this application. Whether the provider retains or uses request
content is governed by the provider's terms, which have **not** been reviewed (section 5). The application does not
claim to anonymise anything: users can type personal data, and the notice asks them not to.

## 2. The privacy notice (server-enforced)

- Shown in place of the message box until acknowledged. The API refuses chat with 428 `AI_NOTICE_REQUIRED` until the
  caller has acknowledged the **current effective version**, so the requirement cannot be skipped by a client.
- **Effective version** = notice text date + configured terms, e.g. `2026-12-03+groq.rnone` or
  `2026-12-03+groq.r90` (`aiNoticeVersion()` in `packages/contracts/src/ai.ts`). Changing the wording (bump
  `AI_NOTICE_VERSION`), the provider (`AI_PROVIDER`) or the retention period (`AI_CONVERSATION_RETENTION_DAYS`)
  produces a new version, and every user must acknowledge again before their next message.
- The client acknowledges exactly the version it displayed; a stale client gets 409 and is shown the current notice.
- Text (from `apps/web/src/modules/ai/components/privacy-notice.tsx`, provider and retention filled from the server):
  1. Answers are generated by **{provider}**, an external AI service. Each message and the earlier messages of the same
     conversation are sent to {provider}, with the user's role and today's date.
  2. Name, email address and employee ID are not sent; the assistant cannot see HR records.
  3. Do not enter passwords, sign-in codes, identity documents/ID numbers, or unneeded personal employee information.
  4. AI answers can be inaccurate or incomplete; review them before relying on or acting on them.
  5. Conversations are visible only to the user and are kept until they delete them **or**, when a retention period is
     configured, deleted automatically N days after their last message.
  6. Ratings and comments stay in GSC Peoples and are not sent to {provider}.
- Each acknowledgement is stored with company, user, effective version and timestamp in the append-only
  `ai_notice_acknowledgements` table.
- **A user's acknowledgement is not company approval** to process employee information with an external provider.

## 3. Retention (as built)

| Data | Contains content? | Kept | Removed when |
|---|---|---|---|
| `ai_conversations`, `ai_messages` | Yes | Until the user deletes the conversation; or, if `AI_CONVERSATION_RETENTION_DAYS` is set **and the job runs**, until N days after the last message | User delete (hard delete, cascade); retention job; `users` row deleted (cascade) |
| `ai_feedback` | Yes (optional comment) | With its message | Message deleted (cascade); user clears it; `users` row deleted |
| `ai_usage_logs` | No (ids, model, tokens, status, latency) | Indefinitely | Never by the app (append-only); `userId` set NULL if the user row is deleted |
| `ai_notice_acknowledgements` | No (evidence) | Indefinitely | Only with the `users` row (cascade); `hr_app` cannot delete |
| Database backups | Copies of the above | Supabase backup window | Outside this application's control |
| Provider side | Request content | Unknown | Depends on the provider's terms (pending review) |

User-requested deletion removes the conversation, its messages and its feedback in one statement. Usage rows and
acknowledgements are deliberately kept: they contain no conversation content and are needed for cost control and as
evidence. Deleting a conversation never deletes append-only records.

Suspended or revoked members: their conversations remain stored but unreachable (403 before any AI code). Nobody,
including administrators, can read them through the API. With a retention period they are purged like any other.

Company offboarding: `ai_*` tables reference `companies` with `ON DELETE RESTRICT`, like every other tenant table, so a
company cannot be deleted while AI rows exist. Offboarding therefore needs the same explicit, reviewed procedure as the
rest of the company's data (export, then deletion by the migration role). No such procedure exists in the repository
for any module; this is not AI-specific.

## 4. Retention job (implemented; not scheduled)

`apps/api/src/jobs/purge-ai-conversations.ts`, built to `dist/purge-ai-conversations.js`.

- Refuses to run unless `AI_CONVERSATION_RETENTION_DAYS` is set (1-3650).
- Same safety model as the existing document purge: runs as `hr_app` through the tenant runner (RLS), one company at a
  time from `--company <uuid>` or `PURGE_COMPANY_IDS`, **dry run unless `--execute`**, at most `--limit` (default 100,
  max 1000) conversations per company per run, oldest first, idempotent, logs counts only (never ids or content).
- Re-checks `updatedAt` at delete time, so a conversation continued after it was listed is kept.
- Verified: `ai-retention.test.ts` (unit) and `ai.integration.test.ts` "conversation retention (real database)".

**Nothing schedules it.** The repository has no worker (BullMQ is scaffolding only) and no cron configuration. The
privacy notice states the retention period as soon as the variable is set, so the order of operations is mandatory:

1. Owner approves a retention period (section 5).
2. Operator creates a scheduled job (e.g. Render cron job, daily) running
   `node dist/purge-ai-conversations.js --execute` with `PURGE_COMPANY_IDS` and the same database environment as the
   API, and confirms a dry run first.
3. Only then set `AI_CONVERSATION_RETENTION_DAYS` on **both** the API and the job, and redeploy. Every user will be
   asked to acknowledge the updated notice.

Until all three steps are done, leave `AI_CONVERSATION_RETENTION_DAYS` empty: the notice then truthfully says
conversations are kept until the user deletes them.

## 5. Approvals required before real users (all PENDING)

| # | Item | Owner | Status |
|---|---|---|---|
| P1 | Company approval to send user-typed text (which may contain employee information) to the provider (Groq) | Company owner / DPO | **Pending** |
| P2 | Review of the provider's data-processing, retention, training-use and sub-processor terms; signed DPA if required | Legal | **Pending** |
| P3 | Data residency: where the provider processes data vs. company/customer requirements (Supabase is ap-south-1) | Legal / owner | **Pending** |
| P4 | Retention period for conversations, and whether usage logs/acknowledgements need a limit | Owner / legal | **Pending** |
| P5 | Update of the company's privacy policy / employee privacy notice to mention the AI assistant and the provider | Legal / HR | **Pending** |
| P6 | Employee notice requirements in the relevant jurisdictions (works council, consultation, etc.) | Legal / HR | **Pending** |
| P7 | Legal-hold and export handling before automatic deletion is switched on | Legal | **Pending** |
| P8 | Approval to send HR aggregates (section 1.1) to the provider when `AI_HR_TOOLS_ENABLED=true`, including the small-group risk | Company owner / DPO | **Pending** |

Marked pending until an authorised person confirms each item in writing. A user clicking "I understand" satisfies
none of them.
