# AI assistant: operations runbook

Date: 2026-12-03. For whoever operates the API on Render. Nothing here has been run against staging or production.

## 1. Switches (API environment only; never in the web app)

| Want to | Do | Effect |
|---|---|---|
| Turn AI off now | `AI_ENABLED=false`, redeploy/restart | Chat answers 503 `AI_DISABLED`. History, deletion, notice, feedback and every HR feature keep working |
| Turn HR data answers off | `AI_HR_TOOLS_ENABLED=false`, restart | Assistant answers without data. Notice version changes, so users accept the notice again |
| Turn HR data answers on | only after P8; `AI_HR_TOOLS_ENABLED=true` with `AI_REQUEST_TIMEOUT_MS` at most 36666 | Startup refuses a longer timeout |
| Reduce cost | lower `AI_DAILY_COMPANY_LIMIT` / `AI_DAILY_USER_LIMIT` | Applies on restart; counts are in the database, shared by all instances |
| Rotate the Groq key | set new `GROQ_API_KEY` in Render, restart, then revoke the old key at Groq | No data change |

## 2. Health

Settings -> **AI assistant** (Super Admin) or `GET /api/v1/ai/status` shows: state (`ready`, `degraded` after 3
consecutive provider failures, `not_configured`, `disabled`), HR data on/off, limits, retention, notice version, this
company's last-24h requests, failures by kind, cancellations, average latency, and requests being answered now.

Logs (metadata only, each with `requestId`): `ai.chat`, `ai.chat.failed` (with the provider error `kind`),
`ai.chat.cancelled`, `ai.chat.disabled`, `ai.chat.notice_required`, `ai.chat.quota_exceeded`, `ai.chat.rate_limited`,
`ai.write.rate_limited`, `ai.tool` / `ai.tool.error` (tool name, outcome, duration), `ai.usage.record_failed`,
`ai.usage.release_failed`, `ai.retention.*`.

| Symptom | Likely cause | Action |
|---|---|---|
| State `degraded`, many `timeout` | Provider slow | Check Groq status; consider `AI_ENABLED=false` |
| Many `rate_limited` | Provider account limit | Lower daily limits or raise the provider plan |
| `not_configured` | Key missing | Set `GROQ_API_KEY` (startup normally refuses this) |
| Users see "daily limit reached" early | Company allowance used | Status page last-24h; raise the limit if approved |
| `ai.tool` outcome `failed` repeatedly | Query error | Check API error logs for the request id; tools fail closed (the model is told the data is unavailable) |
| `ai.usage.record_failed` | Database write failed after a provider call | Usage undercounted for that request; investigate the database |

## 3. Conversation retention job (proposal, NOT applied)

The job exists (`dist/purge-ai-conversations.js`, see `PRIVACY_AND_RETENTION.md` section 4) but nothing schedules it,
so `AI_CONVERSATION_RETENTION_DAYS` must stay empty. Proposed Render cron service, to be added to `render.yaml` only
with approval after P4 and P7:

```yaml
  - type: cron
    name: gsc-peoples-ai-retention
    runtime: node
    region: singapore
    plan: starter
    schedule: "30 20 * * *" # 02:00 IST daily
    buildCommand: corepack pnpm install --frozen-lockfile --prod=false && corepack pnpm --filter @gsc/api db:generate && corepack pnpm --filter @gsc/api build
    startCommand: node apps/api/dist/purge-ai-conversations.js --execute --limit 1000
    envVars: # same DATABASE_URL / CA / AI_CONVERSATION_RETENTION_DAYS / PURGE_COMPANY_IDS as the API
```

Rollout: (1) run with no `--execute` (dry run) on staging and production and compare the counts with expectations;
(2) schedule with `--execute`; (3) only then set `AI_CONVERSATION_RETENTION_DAYS` on the **API** too, which changes
the notice version (users accept the notice again, now stating the period); (4) watch `ai.retention.*` logs for a week.
The cron and the API must use the same value.

## 4. Incident: suspected data exposure through the assistant

1. `AI_ENABLED=false` (stops all provider traffic; nothing else is affected).
2. Keep logs; find the request ids. Logs hold no content; the conversation itself is in `ai_messages` (owner only).
3. Tool calls are logged by name and outcome: check which tools ran for the request.
4. Follow the company's incident process; the provider's retention of the request depends on its terms (P2).

## 5. Rollback

All AI migrations are additive. Prefer `AI_ENABLED=false` to any schema change. Redeploying the previous commit is
safe: older code ignores `ai_usage_reservations` and `ai_messages.metadata`.
