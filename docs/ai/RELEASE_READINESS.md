# AI assistant: release readiness

Date: 2026-12-03. Status: **READY FOR REVIEW**. Not ready for staging or production until the code is reviewed and
committed, and not ready for real users until the approvals in section 4 exist.

## 1. Implemented and verified (automated tests run this session)

- Session auth, ACTIVE membership, permission gates, CSRF on every AI route.
- Tenant isolation (tenant runner + RLS + composite FKs) and per-user conversation privacy.
- Server-enforced privacy notice; version includes provider and retention; stale acknowledgements refused (409).
- Feedback (rate, comment, change, remove) on own answers only.
- Daily user/company allowances, concurrency-safe on one instance; chat burst limit; write limit.
- Provider timeout, bounded retry, normalised errors, cancellation on client disconnect.
- Retention purge logic and CLI job (dry run by default).
- Company-scoped `GET /ai/status` for Super Admins; metadata-only logs with request ids.
- Startup validation of AI configuration, including HTTPS and no credentials in the provider URL.
- Assistant UI states (notice, empty, AI off, quota, error, retry, history, delete, feedback, copy, responsive).
- Daily allowances shared across API instances (advisory lock + reservations; tested with 2-3 independent clients).
- Sprint 3 HR data tools behind `AI_HR_TOOLS_ENABLED` (default off): 10 read-only, permission-scoped tools, aggregates
  only to the model, server-built cards and sources in the UI, follow-up questions (`SPRINT_3_HR_DATA_INTELLIGENCE.md`).
- Small-group suppression of HR figures sent to the provider (`AI_MIN_GROUP_SIZE`, default 5).
- Final local verification of the whole tree: integration 468/0 failed on a fresh database, browser 86/86 and HR data
  11/11 (`TESTING_AND_CI.md` section 0).

## 2. Implemented but not verified

- CI workflow (never run on GitHub).
- Behaviour behind Vercel's external rewrite and on Render (no staging environment was available).
- The real Groq API (never called, by rule; only fakes).
- Tool-calling quality of the real model (fakes only). The per-minute burst limits are still per process; the daily
  allowance (the cost guard) is shared.

## 3. Not implemented (by decision or out of scope)

- Streaming (decision in `SPRINT_2_ASSISTANT_UI.md` 5.1: needs the staging probe first).
- A scheduler for the retention job (no worker or cron exists in the repository).
- A UI for `/ai/status` (API only).
- Insights page, knowledge base, onboarding copilot, document intelligence (later stages).
- User-level RLS (C7).

## 4. Blocked by external decisions or infrastructure

| Item | Blocker |
|---|---|
| Real users | P1-P3, P5, P6 in `PRIVACY_AND_RETENTION.md` (company approval, provider terms, residency, notices) |
| HR data tools for real users | P8 + synthetic-data check on staging |
| Automatic deletion | P4 retention decision + a scheduled job |
| Staging verification | staging environment + approval to deploy |
| Production | all of the above + owner approval |

## 5. Verification summary

See `TESTING_AND_CI.md` section 1.
