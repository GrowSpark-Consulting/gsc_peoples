# AI assistant: next-session handoff

Updated 2026-12-03 (second session: foundation hardening + Sprint 3). Read in this order: `RELEASE_READINESS.md`,
`SPRINT_3_HR_DATA_INTELLIGENCE.md`, `AI_TOOL_SECURITY_MODEL.md`, `TESTING_AND_CI.md`, `SECURITY_REVIEW.md`,
`PRIVACY_AND_RETENTION.md`, `DEPLOYMENT_CHECKLIST.md`, `AI_OPERATIONS_RUNBOOK.md`. Background:
`AI_IMPLEMENTATION_AUDIT.md` (sections 15-16), `SPRINT_2_ASSISTANT_UI.md`.

## Branch and working tree

- Branch `feat/ai-assistant-ui`, HEAD `9e019ef` (= `main`). **Nothing is committed or staged.** Do not reset, clean or
  stash. Phase 1, Sprint 2, hardening and Sprint 3 are all uncommitted.
- Backup of the tree as it was at the start of the second session: in the session scratchpad (`tracked.diff`,
  `untracked.tgz`); not durable.
- Local `.env` has `AI_ENABLED=true` and a real key: local `pnpm dev` calls Groq for real. Tests and Playwright
  override it. `AI_HR_TOOLS_ENABLED` is not set locally (default false).

## Done in the second session

- Stage 1: daily allowance shared across instances (migration `20261204090000_ai_usage_reservations`); dashboard
  aggregates extracted to `workforce-metrics.ts` (B6); `/ai/status` gains `hrDataTools` and `inFlight` and a Super
  Admin section in Settings (`modules/ai/components/ai-status-section.tsx`); operations runbook with a retention cron
  proposal (not applied; `render.yaml` unchanged).
- Stage 2 / Sprint 3: 10 read-only HR tools, tool runner, provider tool calling, tool loop, cards/sources/follow-ups
  stored in `ai_messages.metadata` (migration `20261204100000_ai_hr_tools`), notice `hrData`, web rendering.
  Off by default (`AI_HR_TOOLS_ENABLED=false`); real-user enablement needs P8.

## Sprint 3 final verification (done)

All suites green on the final tree (`TESTING_AND_CI.md` section 0): full integration on a fresh database 468 passed /
0 failed; browser 86/86 + HR data 11/11. Added small-group suppression (`AI_MIN_GROUP_SIZE`), fixed the usage
`record()` lock race and the 50-row leave counts, fixed the two old browser test problems.

## Done in Sprint 4 (`feat/sprint-4-workforce-intelligence`, based on `3407568`)

- Contracts (`packages/contracts/src/insights.ts`): added small-group suppression (`insightGroupRowSchema`) to overview `byDepartment`, `byStatus`, `byEmploymentType` in addition to attendance, leave, onboarding, and observations.
- Backend (`apps/api/src/modules/insights/`): `overview.insights.ts`, `attendance.insights.ts`, `leave.insights.ts`, `onboarding.insights.ts`, `observations.insights.ts`, `observations.ai.ts`, `insights.service.ts`, `insights.routes.ts`, mounted at `/api/v1/insights/*` and `POST /api/v1/ai/insights/observations` in `ai.routes.ts` / `ai.controller.ts` / `ai.service.ts`.
- Web (`apps/web/src/modules/insights/`, `apps/web/src/app/(dashboard)/dashboard/ai-insights/page.tsx`, `apps/web/src/config/navigation.ts`): `/dashboard/ai-insights` page with date range controls, pure HTML/Tailwind metrics/bars (no chart dependency), suppressed-row rendering, deterministic observations, and optional AI rephrasing with inline privacy notice.
- Tests: unit, API, PostgreSQL integration (`insights.integration.test.ts`), web unit (`insights-page.test.tsx`), and Playwright spec (`apps/web/e2e-scratch/ai-insights.spec.ts`).

## Next (only after commit approval)

Sprint 4 `/dashboard/ai-insights`, Sprint 5 knowledge base (pgvector on Supabase unverified), Sprint 6 onboarding
copilot (human approval for any write), document intelligence, QA, staging prep.

## Environment notes

Vitest with `--maxWorkers=2`, one suite at a time; integration with `pnpm test:integration` (about 11 min). Playwright
needs `PW_CHROMIUM_EXECUTABLE=C:\Users\PC\AppData\Local\ms-playwright\chromium_headless_shell-1243\chrome-headless-shell-win64\chrome-headless-shell.exe`.
Node v24 in use (repo asks for 22).

## Decisions needed from the owner

Approval to commit; P1-P8 (P8 now includes the suppression threshold) (`PRIVACY_AND_RETENTION.md` section 5); staging environment and approval to deploy.
