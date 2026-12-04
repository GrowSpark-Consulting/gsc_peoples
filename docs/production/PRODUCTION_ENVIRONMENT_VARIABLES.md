# Production environment variables

Last verified: 2026-12-04, against `apps/api/src/config/env.ts`, `apps/web/next.config.ts`, `apps/web/src/proxy.ts`,
`apps/web/src/config/env.ts`, `render.yaml`, and the live deployments. This file supersedes
`docs/development/production-environment-variables.md` and `docs/deployment/production-environment-variables.md`
where they disagree.

No real secret appears here. `<...>` marks a value you supply.

## Deployment shape (verified live)

```
Browser ──► https://gsc-peoples.vercel.app            (pages AND /api/v1/*, one origin)
                 │  Next.js rewrite /api/v1/:path*  (server-to-server)
                 ▼
            https://gsc-peoples.onrender.com/api/v1  (Express API)
                 ▼
            Supabase PostgreSQL 17.12, schema hr, role hr_app (Session Pooler, verified TLS)
```

Verified on 2026-12-04:

- `https://gsc-peoples.vercel.app/api/v1/health` returns the Render API's health body, so the rewrite is active.
- The live client bundle contains only the relative `"/api/v1"`. It has no `onrender.com` URL and no `localhost` URL.

> **Important deviation from the audit brief.** The brief proposed `NEXT_PUBLIC_API_URL=https://gsc-peoples.onrender.com/api/v1`.
> That value is **wrong for this application** and would break sign-in. The reasons:
>
> - The session cookies are `SameSite=Lax`.
> - `vercel.app` and `onrender.com` are different sites, so a browser does not send the cookies on cross-site `fetch` calls.
> - Switching to `SameSite=None` would depend on third-party cookies, which Safari (ITP) and Firefox (ETP) block by default.
> - A shared `COOKIE_DOMAIN` is impossible, because both hosts sit under public suffixes.
>
> The safest working design is the one already deployed: `NEXT_PUBLIC_API_URL=/api/v1` plus the server-side rewrite.
> See `docs/architecture/same-origin-deployment.md`.

## Render: API service (`https://gsc-peoples.onrender.com`)

Values in the **Value** column are exact. Secrets are entered in the dashboard only (`sync: false` in `render.yaml`).

| Variable | Value | Secret | Required | Validation / effect |
|---|---|---|---|---|
| `NODE_VERSION` | `22.23.5` | no | yes | Render runtime; `package.json` engines `>=22 <23` |
| `NODE_ENV` | `production` | no | yes | Secure cookies, generic 500 bodies, strict validation below |
| `AUTH_MODE` | `session` | no | yes | `development` refused in production; `sso` needs `CENTRAL_AUTH_*` |
| `DB_TARGET` | `supabase` | no | yes | Requires `SUPABASE_DATABASE_URL` and `SUPABASE_CA_CERT_PATH` |
| `SUPABASE_DATABASE_URL` | `postgresql://hr_app.<project-ref>:<password>@aws-1-ap-south-1.pooler.supabase.com:5432/postgres` | **yes** | yes | Runtime role **hr_app** only. `?schema=hr` is forced by code |
| `SUPABASE_CA_CERT_PATH` | `/opt/render/project/src/supabase-ca.crt` | no | yes | Public CA committed at the repository root; TLS is `rejectUnauthorized: true` |
| `CORS_ORIGINS` | `https://gsc-peoples.vercel.app` | no | yes | Must be set in production; each entry must be an exact `https://` origin (no wildcard, path or trailing slash) |
| `COOKIE_DOMAIN` | *(unset / empty)* | no | — | **Must stay empty.** Cookies are host-only on `gsc-peoples.vercel.app` |
| `DOCUMENT_STORAGE_DRIVER` | `supabase` | no | yes | `local` refused in production |
| `SUPABASE_STORAGE_URL` | `https://<project-ref>.supabase.co` | no | yes (supabase driver) | |
| `SUPABASE_STORAGE_SERVICE_KEY` | `<service key>` | **yes** | yes (supabase driver) | Server-side only; never in Vercel, never logged |
| `SUPABASE_STORAGE_BUCKET` | `hr-documents` | no | default `hr-documents` | Bucket must be **private** |
| `SUPABASE_IDENTITY_BUCKET` | `hr-identity-documents` | no | default | Must differ from `SUPABASE_STORAGE_BUCKET`; private. Used only after the identity-document migration is applied |
| `IDENTITY_DOC_ENCRYPTION_KEY` | `<32 random bytes, base64>` | **yes** | optional | Unset: identity-document endpoints answer 503. Never rotate without a re-encryption plan |
| `MAIL_DRIVER` | `smtp` (or `disabled`) | no | **yes** in production | `smtp` needs `SMTP_HOST`, `MAIL_FROM`, `WEB_APP_URL` |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | `<host>` / `587` / `false` | no | with smtp | `false` means STARTTLS |
| `SMTP_USER` / `SMTP_PASSWORD` | `<user>` / `<password>` | **yes** | with smtp | |
| `MAIL_FROM` | `GSC Peoples <no-reply@<verified-domain>>` | no | with smtp | |
| `WEB_APP_URL` | `https://gsc-peoples.vercel.app` | no | with smtp | Must be https in production; base of the links inside emails |
| `LOG_LEVEL` | `info` | no | default `info` | |
| `TRUST_PROXY_HOPS` | *(unset; 1 in production)* | no | optional | See SECURITY_AUDIT.md finding S-03 before changing |
| `RATE_LIMIT_PER_MINUTE` | *(unset; 600)* | no | optional | Per `req.ip` |
| `AUTH_RATE_LIMIT_PER_15_MIN` | *(unset; 30)* | no | optional | Per `req.ip` on `/auth/*` |
| `DATABASE_POOL_MAX` | *(unset; 10)* | no | optional | Keep below the Supabase pooler limit |
| `AI_ENABLED` | `false` | no | default false | **Keep false** (AI readiness is separate) |
| `AI_HR_TOOLS_ENABLED` | `false` | no | default false | **Keep false** |
| `AI_EMBEDDINGS_ENABLED` | `false` | no | — | Not read by `main` (it exists only on the release branch). Setting it false is harmless and forward-compatible |
| `GROQ_API_KEY` | *(unset)* | **yes** | only with AI | Must stay unset while AI is off |
| `AI_CONVERSATION_RETENTION_DAYS` | *(unset)* | no | optional | Set only when the purge job is scheduled and approved |

**Must not exist on Render:** `DATABASE_URL`, `DIRECT_URL`, `SUPABASE_DIRECT_URL` (the migrator credential), `TEST_*`,
`DEV_AUTH_ENABLED=true` (startup refuses it), `REDIS_URL` (there are no workers), `CENTRAL_AUTH_*`, and any `NEXT_PUBLIC_*`.

Startup fails, and Render keeps the previous deploy, when any production rule above is violated. The error lists
variable names only, never values (`env.ts` `parseEnv`).

## Vercel: web project (`https://gsc-peoples.vercel.app`)

| Variable | Production value | Scope | Notes |
|---|---|---|---|
| `NEXT_PUBLIC_API_URL` | `/api/v1` | build time (inlined) | `next build` refuses to run without it. Changing it requires a redeploy |
| `RENDER_API_URL` | `https://gsc-peoples.onrender.com` | server only (build and runtime) | Drives the `/api/v1/*` rewrite (`next.config.ts`) and the server-side session check (`proxy.ts`). **Not** `NEXT_PUBLIC_` |
| `ENABLE_EXPERIMENTAL_COREPACK` | `1` | build | Uses the pinned pnpm 10.34.9 |
| `NEXT_PUBLIC_EMPLOYEES_ADAPTER` | *(unset)* | — | Ignored in production anyway |

Nothing else is read by the web app. No database URL, Supabase key, SMTP credential or AI key may be set on Vercel.

Older docs give `https://gsc-peoples-api.onrender.com`. The live host is `https://gsc-peoples.onrender.com`; confirm `RENDER_API_URL` matches it.

**Preview deployments:**

- Preview URLs are other `*.vercel.app` hosts, so sessions from production never apply there.
- Do not add preview origins to `CORS_ORIGINS`.

## Migration operator machine (never a server)

- `DB_TARGET=supabase`, set per command.
- `SUPABASE_DIRECT_URL`: the `hr_migrator` credential (secret).
- `SUPABASE_CA_CERT_PATH`: a local path to the CA certificate.

See `DEPLOYMENT_CHECKLIST.md` §3.

## Inventory notes (verified in code)

- **Where the API reads configuration:** every API runtime variable passes through the zod schema in `env.ts`. The only direct `process.env` reads outside it are:
  - `DATABASE_URL`/`DIRECT_URL` in the Prisma CLI config and test harness;
  - `INTEGRATION_DB`/`INTEGRATION_KEEP_DB` in tests;
  - `PURGE_COMPANY_IDS` in the purge job.
- **What the web app reads:** only `NEXT_PUBLIC_API_URL`, `RENDER_API_URL`, `NEXT_PUBLIC_EMPLOYEES_ADAPTER`, `NODE_ENV` and `NEXT_DIST_DIR` (test tooling).
- **Session secrets:** there are none to configure. Session and CSRF tokens are random 256-bit values, stored as hashes in `hr.user_sessions`.
