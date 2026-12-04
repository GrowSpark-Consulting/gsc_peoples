# Security audit: GSC Peoples (2026-12-04)

Scope: the `main` branch at `9f98088` plus the working-tree fixes listed below, and the live deployments.

Each finding is labelled with how it was verified:

- **[CODE]**: inspected in code.
- **[TEST]**: confirmed by a test run.
- **[LIVE]**: observed with read-only requests against production.
- **[CATALOG]**: from the read-only production catalog audit (`apps/api/scripts/supabase-audit.ts`, run as `hr_app` inside `BEGIN READ ONLY`).

No secret value is reproduced in this document.

## Findings

| ID | Severity | Area | Finding | Status |
|---|---|---|---|---|
| S-01 | **Critical** | Database credentials | The production `hr_app` and `hr_migrator` passwords (in the operator's local, git-ignored `.env`, variables `SUPABASE_DATABASE_URL` and `SUPABASE_DIRECT_URL`) are short and guessable, and **identical for both roles**. The Session Pooler host is public, so the database is protected only by these passwords. The value also appeared in this audit session's tool output | **OPEN, manual.** Rotate both passwords in Supabase to long random values (different per role). Update `SUPABASE_DATABASE_URL` on Render and the operator `.env` |
| S-02 | **High** | Login brute force | The failed-login limiter was keyed on `req.ip + email` only. In production `req.ip` is a rotating Vercel egress address: [LIVE] `RateLimit-Remaining` reset on successive requests through the Vercel host. Each new egress IP therefore granted 5 fresh guesses for the same account | **FIXED.** Added an account-wide ceiling of 20 failed attempts per 15 minutes that does not depend on the IP (`apps/api/src/modules/auth/login-attempts.ts`). The PRD's 5 per IP+email limit is kept. [TEST] 7 unit tests plus the existing login integration tests |
| S-03 | Medium | IP rate limits | The general limiter (600/min) and the `/auth` limiter (30 per 15 min) are also keyed on `req.ip`, which is the Vercel egress IP for browser traffic. Effect: weaker per-client limits, plus possible shared 429s between users who land on the same egress IP. Raising `TRUST_PROXY_HOPS` to 2 is **not** safe: requests sent directly to `onrender.com` could then spoof `X-Forwarded-For` ([LIVE]: with the current value 1, a spoofed header is ignored, as intended) | OPEN. The S-02 account ceiling covers the brute-force risk. A proper fix is a proxy-authenticated client-IP header (shared secret between Vercel and Render), which needs a Vercel-side test before rollout |
| S-04 | Medium | Scaling | Rate limiter and login counters are in memory | OPEN by design. Keep **one** Render instance |
| S-05 | High (dependency) | Supply chain | `pnpm audit`: `cross-spawn` <7.1.0, 1 critical and 1 high, via `@prisma/client > prisma > @prisma/dev`. Not used at API runtime, and the advisories target Windows | **FIXED.** Added a pnpm override `cross-spawn@>=7.0.0 <7.1.0 → ^7.1.2`. [TEST] `pnpm audit`: no known vulnerabilities |
| S-06 | Low | RLS | RLS is **enabled but not FORCED** on the 18 tenant tables [CATALOG]. The owner is `hr_migrator`; the runtime role `hr_app` is not the owner, is not a superuser and lacks `BYPASSRLS`, so RLS applies to every runtime query. FORCE would matter only for the migrator | Accepted. Optional hardening: `ALTER TABLE … FORCE ROW LEVEL SECURITY` in a future approved migration |
| S-07 | Low | Schema privileges | `hr_app` has `USAGE` on schema `public` (the Supabase default) [CATALOG]. It has no `CREATE` on `hr` and no access to `sales`/`project` | Accepted, low |
| S-08 | Low | Repository hygiene | `apps/api/err.txt` (a startup error trace with no secrets) and the empty `apps/api/out.txt` are committed | OPEN, cosmetic |
| S-09 | Info | Local AI | The local `.env` has `AI_ENABLED=true` and a Groq key. This is local only, but running the local API against real data would send prompts to Groq. Production (`render.yaml`) leaves AI at its default `false` | Keep local AI off when using real data. Confirm on Render (manual action M-05) |

## Controls verified

| Control | Evidence |
|---|---|
| No secrets in git history (23 commits, all refs) | [CODE] `git log -p -G` for Postgres URLs with passwords, Groq/Resend/Brevo keys, JWT-like service keys, private keys: no hits. `.env` was never tracked |
| No secrets in the client bundle | [LIVE] Scan of all `/_next/static` chunks on `/login`: no `service_role`, keys, `onrender`, or `localhost` |
| Session cookie flags | [CODE] `gsc_session` is `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=8h`, host-only. `gsc_csrf` has the same flags minus `HttpOnly`. Cleared on logout with matching attributes. [TEST] New same-origin Playwright suite (see FRONTEND_BACKEND_INTEGRATION.md) |
| Session lifetime | [CODE] 8 h absolute, 8 h idle, revocable rows in `hr.user_sessions`. Password reset revokes all sessions |
| CSRF | [CODE] Double-submit token **bound to the session row** (hash compare), required on POST/PUT/PATCH/DELETE for cookie-authenticated requests. A bearer header cannot switch it off. JSON-only body parser blocks form-based login CSRF |
| CORS | [LIVE] Preflight from `https://gsc-peoples.vercel.app` gets `Access-Control-Allow-Origin` and credentials. From `https://evil.example` it gets no `Allow-Origin`. [CODE] Production requires exact https origins |
| Security headers | [LIVE] Web: `X-Frame-Options: DENY`, CSP `frame-ancestors 'none'`, HSTS, `nosniff`, Referrer-Policy (and `no-referrer` on token pages). API: helmet defaults plus `Cache-Control: no-store` |
| Error handling | [CODE] Production 500 bodies are generic. Database outages return 503 with `Retry-After`. Body-parser messages are never echoed. Query strings are not echoed on 404 |
| Log redaction | [CODE] pino redacts `authorization`, `cookie`, `x-csrf-token`, `set-cookie` and dev token headers. URL query strings and signed-file tokens are stripped from request logs |
| Request limits | [CODE] JSON body 1 MB. Multipart: 1 file, 10 MB with streaming cut-off, at most 10 fields |
| Upload validation | [CODE] MIME allow-list, magic-byte signature check (PDF/PNG/JPEG/DOCX with Word package parts), filename sanitisation, random object keys `companyId/owner/uuid`, `x-upsert: false`, object removed if the database insert fails |
| Document authorisation | [CODE] Permission plus ownership/team check **before** a 60-second signed URL is issued. Soft-deleted documents return 404. The storage key is never returned. [TEST] `documents.integration.test.ts` |
| Least-privilege database role | [CATALOG] Runtime `current_user = hr_app`, `rolsuper=false`, `rolbypassrls=false`, no `CREATE` on `hr`. All 25 tables are owned by `hr_migrator`. `hr_app` cannot read `_prisma_migrations` |
| Tenant isolation | [CODE] Company comes from the validated membership, never from request input. `withRequestTenantContext` sets `app.company_id` for RLS. [TEST] `rls.integration.test.ts`, `tenant-db.integration.test.ts`, `runtime-privileges.integration.test.ts` |
| Open redirect | [CODE] `safeNextPath` (with unit tests) restricts `?next=` to same-site paths |
| Graceful shutdown | [CODE] SIGTERM drains in-flight requests (10 s cap). Keep-alive 65 s, above Render's 60 s. `uncaughtException` triggers a controlled exit |

## Credential exposure note (S-01)

During this audit a redaction mistake printed the two `SUPABASE_*` connection strings from the local, git-ignored `.env` into the audit session's output. They were not committed and were not sent anywhere else. The password was already weak, so **rotation is recommended regardless**. This audit did not rotate credentials, as instructed.
