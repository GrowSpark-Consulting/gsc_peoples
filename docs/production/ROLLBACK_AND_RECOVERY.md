# Rollback and recovery

Supersedes `docs/deployment/rollback-and-recovery.md`. That older file still describes a Render-disk document store and a `COOKIE_DOMAIN` setup, neither of which applies any more.
Every action here that touches hosted state needs explicit approval.

## 1. Application rollback (no data change)

| Layer | Action | Notes |
|---|---|---|
| Web (Vercel) | Deployments → last good deployment → **Promote to Production** | Instant, no rebuild. `NEXT_PUBLIC_API_URL=/api/v1` and `RENDER_API_URL` are baked into each build |
| API (Render) | Events → previous successful deploy → **Rollback** | Auto-deploy is off, so a bad commit is not redeployed automatically |
| Config only | Fix the variable on Render or Vercel → restart (Render) or redeploy (Vercel) | Symptoms below |

| Symptom | Likely cause |
|---|---|
| Login returns 200 but the next page bounces to `/login` | `COOKIE_DOMAIN` set to something; `RENDER_API_URL` wrong on Vercel (proxy.ts cannot validate the session) |
| Every page returns 503 "Service unavailable" | `RENDER_API_URL` missing or wrong, or the API is down (proxy.ts fails closed) |
| `/api/v1/*` on Vercel returns 404 HTML | `RENDER_API_URL` was missing at **build** time, so no rewrite was registered. Redeploy after setting it |
| API does not start, previous deploy keeps serving | env validation failed. The Render log lists the variable **names** |
| `/health` returns 200 but `/health/ready` returns 503 | Database unreachable: check the Supabase status, pooler and password |

**Schema compatibility.** Migrations are forward-only and additive, so an older API build keeps working against a newer schema. Do **not** roll the API forward past a migration that has not been applied (see B-01 in DEPLOYMENT_CHECKLIST.md).

## 2. Sessions

Restarts and rollbacks never sign users out; sessions live in `hr.user_sessions`. To force everyone out (approval required, as `hr_migrator`):

```sql
UPDATE hr.user_sessions SET "revokedAt" = now() WHERE "revokedAt" IS NULL;
```

A password reset already revokes that user's sessions.

## 3. Credential compromise

| Credential | Rotate | Then |
|---|---|---|
| `hr_app` password | Supabase SQL editor: `ALTER ROLE hr_app PASSWORD '<new>'` | Update `SUPABASE_DATABASE_URL` on Render → restart → check `/health/ready` |
| `hr_migrator` password | `ALTER ROLE hr_migrator PASSWORD '<new>'` | Update the operator `.env` only |
| Storage service key | Supabase → API keys → roll | Update `SUPABASE_STORAGE_SERVICE_KEY` on Render → restart → document smoke test |
| SMTP password | Provider console | Update `SMTP_PASSWORD` on Render |
| `IDENTITY_DOC_ENCRYPTION_KEY` | **Do not rotate in place.** Existing ciphertexts need the old key. A re-encryption job and a version bump (`IDENTITY_DOC_ENCRYPTION_KEY_VERSION`) are required | Plan before any change |

## 4. Database backup and restore

**Status: NOT VERIFIED.** This audit had no dashboard access. Neither the Supabase plan's backup capability nor a restore has been demonstrated.

Procedure to verify before go-live:

1. Supabase → Database → Backups: confirm daily backups or PITR and the retention period. Record them here.
2. Logical backup from the operator machine:
   `pg_dump --schema=hr --format=custom --no-owner "<hr_migrator direct URL>" > hr-YYYYMMDD.dump`
   Record the size and `sha256sum`.
3. Restore rehearsal into a **disposable PostgreSQL 17**:
   - create the roles `hr_app` and `hr_migrator` (`scripts/db/setup-local-db.sql`);
   - `pg_restore --no-owner --role=hr_migrator -d <scratch> hr-YYYYMMDD.dump`;
   - re-apply the grants;
   - start the API against the scratch database;
   - run the smoke tests;
   - compare row counts per table.
4. Record the date, the operator, the duration and the result. Repeat at least quarterly.

**Failed migration:**

1. Stop. Do not re-run.
2. Inspect `hr._prisma_migrations` for the unfinished row (as `hr_migrator`).
3. Once you have confirmed that nothing partial remains, run `prisma migrate resolve --rolled-back <name>` (with approval).
4. Prefer a forward fix. Restore from backup only with approval, and only after a scratch restore has been verified.

## 5. Documents (Supabase Storage)

- Deleting a document is a soft delete. The object stays for 30 days (`purgeAfterAt`), so an accidental delete can be undone in the database before the purge job runs.
- The purge job (`dist/purge-documents.js`) is **not scheduled**. Scheduling it is a billed Render cron and needs approval.
- The bucket has no versioning. Losing the bucket loses the files. Confirm the Supabase Storage backup policy for the plan (**NOT VERIFIED**).
