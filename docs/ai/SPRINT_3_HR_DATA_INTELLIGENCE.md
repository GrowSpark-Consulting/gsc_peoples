# Sprint 3: HR data intelligence (assistant answers from HR data)

Date: 2026-12-03. Status: **implemented and tested locally, uncommitted, OFF by default** (`AI_HR_TOOLS_ENABLED=false`).
Switching it on for real users needs approval P8 in `PRIVACY_AND_RETENTION.md`. The tool security model is in
`AI_TOOL_SECURITY_MODEL.md`.

## 1. What it does

With `AI_HR_TOOLS_ENABLED=true`, the assistant can answer questions such as "Who is absent today?" or "Show pending
leave approvals" from live HR data, within the asking user's own access:

1. The server offers the model only the tools the caller's permissions allow (the allowlist filtered per caller).
2. The model may request a tool with arguments. The server validates the arguments against a strict schema, runs a
   fixed, parameterised query in a read-only tenant transaction, and returns aggregates only (counts, totals, names of
   departments and leave types, the caller's own balances). Employee names never go to the model.
3. Lists of people (for example who is absent) are built by the server as **cards** and shown under the answer. They
   come from the same query, not from the model, and are stored with the message so reopening the conversation shows
   them again.
4. Each answer lists its **sources** (what was queried, period, scope: company / your team / you, and the time the
   data was read) and may offer up to three **follow-up questions**, each one only if the caller can use the tool that
   answers it.

At most 2 tool rounds per question, at most 4 tool calls per provider response, 3 provider calls in total. The whole
chat counts as one request against the daily allowance; tokens of all calls are summed into one usage row.

## 2. Tools (allowlist: `apps/api/src/modules/ai/tools/hr.tools.ts`)

| Tool | Who gets it | Model receives | User sees (cards) |
|---|---|---|---|
| `get_employee_statistics` | employee read all / team | headcount by status | metrics |
| `get_employee_directory` | directory read | match count, by department | name, title, department (max 50) |
| `get_attendance_summary` | attendance read all / team / self | day counts, hours, pending corrections for a period | metrics |
| `get_absent_employees` | attendance read all / team | today's counts by status | lists per status |
| `get_leave_balance` | leave read self (own record only) | own balances per leave type | table |
| `get_pending_leave_requests` | leave decide all / team, or own requests | counts by leave type, oldest wait | requests table |
| `get_leave_calendar` | leave read all / team / self | requests in period, by leave type | table |
| `get_onboarding_progress` | onboarding read all, or own checklist | completion and overdue counts | progress table |
| `get_department_statistics` | employee read all / team | headcount per department | table |
| `get_monthly_hr_summary` | employee + attendance + leave read, all or team | joiners, leavers, attendance, leave, pending approvals | metrics, joiners/leavers |

Managers do not get onboarding (no onboarding permission, as in the PRD matrix). An account without an employee
record gets no team or self tools. Scope is resolved on the server from the session (company > team > self); team
membership uses the same `resolveTeamEmployeeIds` as the Attendance and Leave pages.

Calculations reuse the application's own logic (`modules/dashboard/workforce-metrics.ts`, extracted from the dashboard
routes without behaviour change; attendance `summarize`/`monthDays`; leave `availableDays`; onboarding progress), so a
figure in an answer matches the figure on the corresponding page. The prompt tells the model to quote figures, not
compute them.

## 3. Files

API: `modules/ai/tools/{tool.types,hr.tools,tool-runner}.ts`, `modules/dashboard/workforce-metrics.ts`, tool loop in
`services/ai.service.ts`, tool calling in `providers/{ai-provider,groq.provider}.ts`, prompt in
`prompts/system.prompt.ts`, `AI_HR_TOOLS_ENABLED` in `config/env.ts` and `ai.config.ts`.
Migration `20261204100000_ai_hr_tools`: `ai_messages.metadata` JSONB (object, at most 64 KiB) for sources and cards;
notice version format extended with `.hr`.
Contracts: `aiSourceSchema`, `aiCardSchema` (metrics | table), `sources`/`cards` on messages, `hrData` in notice terms.
Web: `modules/ai/components/answer-data.tsx` (cards, sources), follow-up chips in `chat-thread.tsx`, data prompts per
permission and notice text in `ai-assistant-page.tsx` / `privacy-notice.tsx`.

Also in this session (Stage 1): migration `20261204090000_ai_usage_reservations` makes the daily allowance correct
across several API instances (advisory lock per company + reservation rows with expiry).

## 4. Privacy notice

`hrData` is part of the notice version (`...+groq.rnone.hr`): switching the tools on asks every user to accept the
notice again. The notice then says that summaries of HR figures within the user's access are sent to the provider and
that names, contact details and ID numbers are not.

## 5. Tests

- `tools/tool-runner.test.ts` (24): unknown tool, forbidden tool, invalid/smuggled arguments, failures, size cap,
  metadata-only logs, write operations refused, role-to-tool matrix, closed schemas, period ranges.
- `tools/hr-tools.integration.test.ts` (12, real PostgreSQL with RLS): every role's results and scope, cross-company
  isolation, no names in what the model receives, writes refused by PostgreSQL in the read-only transaction, chat end to
  end with stored cards.
- `ai.api.test.ts` "HR data tools in chat" (5), `groq.provider.test.ts` tool calling (4).
- Web `ai-assistant-page.test.tsx` "HR data answers" (6): notice text, prompts per permission, cards/table/sources as
  text only (markup in data is not rendered), truncation note, follow-ups, reopened conversation.

## 6. Verification pass (before commit approval)

- **Small-group suppression** added (`tools/group-privacy.ts`, `AI_MIN_GROUP_SIZE`, default 5, 2-100): rules and
  evidence in `PRIVACY_AND_RETENTION.md` section 1.1. The provider receives "suppressed" or "Other groups" for groups
  smaller than k; the user's cards keep exact figures.
- **Fixed:** usage `record()` now takes the per-company advisory lock (a concurrent `reserve()` could otherwise miss a
  request once); details in `SECURITY_REVIEW.md` "Abuse and cost".
- **Fixed:** leave calendar (approved / pending / people on leave / by leave type) and the approval queue's leave-type
  breakdown were computed from the first 50 rows only; they now count the whole result (real-data test with 62
  requests).
- **Browser coverage:** `e2e-scratch/ai-hr-data.spec.ts` (config `playwright.scratch-ai-hr.config.ts`, API with
  `AI_HR_TOOLS_ENABLED=true`): notice and re-acknowledgement, Super Admin, HR Admin, Manager (team scope, suppressed),
  Employee (own data, empty result, company data refused, forged tool call refused), cross-company isolation, provider
  failure, follow-ups, sources, reopened conversation, 1440 / 768 / 390 px. Tools-off behaviour is a test in
  `ai-assistant.spec.ts`. The fake provider (`fake-ai-provider.mjs`) now does deterministic tool calling.

## 7. Limits and open items

- Suppression reduces but does not remove re-identification risk (differencing across questions, the user's own
  text). Part of P8.
- Not verified against the real Groq API (fakes only, by rule). Tool-calling quality of the configured model must be
  checked on staging with synthetic data before enabling.
- No streaming (unchanged decision).
