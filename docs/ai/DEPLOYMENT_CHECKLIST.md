# AI assistant: deployment checklist (staging, then production)

Date: 2026-12-03. Nothing in this list has been executed. Every step needs the named approval first. Do not print
environment variable values in terminals, logs, tickets or chat.

## 1. Environment variables (API on Render only)

None of these belong on Vercel. No `NEXT_PUBLIC_*` variable may hold any of them. The web app needs no AI setting.

| Variable | Default | Purpose | Staging | Production |
|---|---|---|---|---|
| `AI_ENABLED` | `false` | Master switch. `false`: chat answers 503 `AI_DISABLED`; history, delete, notice, feedback keep working | `false` first, `true` only for the smoke test with synthetic text | **`false` until P1-P3 are approved** |
| `AI_PROVIDER` | `groq` | Which provider implementation. Part of the notice version | `groq` | `groq` |
| `GROQ_API_KEY` | - | **Secret.** Required when `AI_ENABLED=true` (startup fails otherwise) | Separate staging key | Render secret (`sync: false`) |
| `GROQ_MODEL` | `openai/gpt-oss-20b` | Model id | default | default |
| `GROQ_BASE_URL` | `https://api.groq.com/openai/v1` | Must be https in production; no credentials/query/fragment | default | default |
| `AI_MAX_OUTPUT_TOKENS` | `1500` | Output cap per answer (64-8192) | default | default |
| `AI_REQUEST_TIMEOUT_MS` | `20000` | One deadline across retries (1000-120000). Keep well under Vercel's 120 s origin wait | default | default |
| `AI_DAILY_USER_LIMIT` | `30` | Requests per user per UTC day | default | per approval |
| `AI_DAILY_COMPANY_LIMIT` | `200` | Requests per company per UTC day | default | per approval |
| `AI_RATE_LIMIT_PER_MINUTE` | `10` | Chat burst limit per user | default | default |
| `AI_WRITE_RATE_LIMIT_PER_MINUTE` | `60` | Feedback/notice/delete per user per minute | default | default |
| `AI_HR_TOOLS_ENABLED` | `false` | HR data tools (Sprint 3). Part of the notice version: changing it asks users to accept the notice again. With `true`, `AI_REQUEST_TIMEOUT_MS` must be at most 36666 (3 provider calls within 110 s) | `false`, then `true` only for the synthetic-data check | **`false` until P8** |
| `AI_MIN_GROUP_SIZE` | `5` | Small-group suppression threshold for HR figures sent to the provider (2-100; cannot be switched off) | default | per P8 decision |
| `AI_CONVERSATION_RETENTION_DAYS` | empty | Automatic deletion period. **Set only after the purge job is scheduled** (PRIVACY_AND_RETENTION.md section 4) | empty | empty until P4 + job |

Startup validation (`apps/api/src/config/env.ts`) refuses: `AI_ENABLED=true` without a key, a non-https provider URL
in production, a provider URL with credentials/query/fragment, unknown `AI_PROVIDER`, out-of-range limits.

`render.yaml` was not changed. Proposed additions (all non-secret except the key):

```yaml
      - key: AI_ENABLED
        value: "false"
      - key: AI_PROVIDER
        value: groq
      - key: GROQ_API_KEY #                                                        [SECRET]
        sync: false
```

## 2. Migrations to apply (in order)

1. `20261201090000_ai_foundation`
2. `20261202090000_ai_feedback_notice`
3. `20261203090000_ai_notice_terms_cancelled`
4. `20261204090000_ai_usage_reservations` (shared daily allowance across instances: new table, RLS, grants without UPDATE)
5. `20261204100000_ai_hr_tools` (`ai_messages.metadata` JSONB with size CHECK; notice version CHECK accepts `.hr`)

All five are additive (new tables, enums, policies, grants, one nullable column; one enum value added; CHECK constraints widened). They
have been applied only to throwaway local databases (`hr_itest*`, `hr_itest_e2e`).

### Staging procedure

1. Take a database backup (Supabase dashboard or `pg_dump` of schema `hr`) and record its id.
2. Apply as the migration role, never `hr_app`: `pnpm --filter @gsc/api db:migrate:deploy` with `DIRECT_URL` set to
   the staging migrator URL.
3. Verify (as the migrator):

```sql
-- tables and RLS
SELECT relname, relrowsecurity FROM pg_class
 WHERE relnamespace = 'hr'::regnamespace AND relname LIKE 'ai\_%' ORDER BY 1;
-- expect ai_conversations, ai_feedback, ai_messages, ai_notice_acknowledgements, ai_usage_logs, all true

-- policies
SELECT tablename, policyname, cmd FROM pg_policies WHERE schemaname = 'hr' AND tablename LIKE 'ai\_%' ORDER BY 1, 2;
-- expect FOR ALL on conversations/messages/feedback; SELECT + INSERT only on usage_logs and notice_acknowledgements

-- append-only grants for the runtime role
SELECT table_name, privilege_type FROM information_schema.role_table_grants
 WHERE grantee = 'hr_app' AND table_schema = 'hr' AND table_name IN ('ai_usage_logs', 'ai_notice_acknowledgements') ORDER BY 1, 2;
-- expect only INSERT and SELECT

-- enum value and widened CHECK
SELECT unnest(enum_range(NULL::hr."AiUsageStatus"));   -- includes CANCELLED
SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'ai_notice_acknowledgements_version_format';
```

4. Rollback limits: the tables can be dropped (SQL in each migration header) at the cost of all AI history. The
   `CANCELLED` enum value cannot be removed in place. The CHECK can be narrowed again only if no new-format rows
   exist. Prefer leaving the schema and setting `AI_ENABLED=false`.

## 3. Release checklist

| # | Step | Gate | Status |
|---|---|---|---|
| 1 | Company approval of external processing (P1), employee notice (P5, P6) | Owner / legal | Pending |
| 2 | Provider terms and data residency review (P2, P3) | Legal | Pending |
| 3 | Retention decision (P4); if a period is chosen, schedule the purge job first | Owner | Pending |
| 4 | Commit and review this branch | Owner | Pending (nothing committed) |
| 5 | Staging API env vars with `AI_ENABLED=false` | Ops | Pending |
| 6 | Staging backup + migrations + verification queries (section 2) | Ops | Pending |
| 7 | Staging smoke (AI off): page loads, notice shows provider + retention, chat answers "turned off", history/delete work, other HR pages unaffected | QA | Pending |
| 8 | Staging smoke (AI on, **synthetic text only**, separate key): notice gate, one answer, feedback, delete, `/ai/status` = ready, usage counted; then back to off | QA | Pending |
| 9 | Authorization checks on staging: each of the four roles; a second user cannot open the first user's conversation id; Super Admin only for `/ai/status` and company usage | QA | Pending |
| 10 | Fake-provider isolation: staging/production `GROQ_BASE_URL` is https and not 127.0.0.1; `e2e-scratch/` not deployed | Ops | Pending |
| 11 | Optional: streaming probe T1-T9 (SPRINT_2_ASSISTANT_UI.md 5.1) if streaming is still wanted | Eng | Not started |
| 12 | Production backup + migrations + verification | Owner approval | Pending |
| 13 | Production env vars with `AI_ENABLED=false`, deploy, confirm health | Owner approval | Pending |
| 14 | Enable: set `AI_ENABLED=true` (only after 1-3) and redeploy | Owner approval | Pending |
| 15 | Monitor for 48 h: `ai.chat.failed` / `ai.chat.cancelled` / `ai.chat.quota_exceeded` rates and latency in Render logs, `/ai/status` per company, provider spend | Ops | Pending |

## 4. Rollback

- Feature off: set `AI_ENABLED=false` and redeploy (or restart). Chat answers 503; all other HR features, AI history,
  deletion, notice and feedback keep working. No migration rollback is needed.
- Key compromise: rotate the key at the provider, update the Render secret, restart.
- Bad release: redeploy the previous commit; the AI migrations are additive and compatible with the previous code.
