# Runbook B-01: rotate DB credentials, rehearse and apply the 6 pending migrations, enable identity documents

Written 2026-12-04 for the operator machine. The verification queries, the drift check and the expected results in Step 3.7 were tested on a local database migrated through all 14 migrations (PostgreSQL 18) (Windows, PowerShell 5.1, repo at `C:\Users\PC\gsc_peoples`).
The production API runs `5a52403`. Production has 8 of 14 migrations applied (25 tables). After this runbook it will have 14 applied (32 tables).

**Rules for every step**

- Run the steps **in order**. Stop at the first unexpected output and do not improvise.
- Nothing here prints a secret, apart from the values you deliberately generate in Step 1 and Step 6. Never paste outputs that contain passwords into chats or tickets.
- Steps that touch production are marked **[PROD]**. Run them at a low-traffic time.
- The backup file contains employee personal data and password hashes. Keep it **outside the repository**, on an encrypted disk, and delete it at the end of its retention period.

The six migrations, all additive (new tables only, plus one new value on an AI-only enum):

```
20261127120000_employee_identity_documents   1 table   employee_identity_documents
20261201090000_ai_foundation                 3 tables  ai_conversations, ai_messages, ai_usage_logs
20261202090000_ai_feedback_notice            2 tables  ai_feedback, ai_notice_acknowledgements
20261203090000_ai_notice_terms_cancelled     enum value AiUsageStatus.CANCELLED, constraint on a new table
20261204090000_ai_usage_reservations         1 table   ai_usage_reservations
20261204100000_ai_hr_tools                   column on the new ai_messages table, constraint
```

---

## Step 0: one-time setup (local)

1. **PostgreSQL 17 tools.** Production is 17.12, so the dump and the rehearsal use 17. Download the **Windows x86-64 binaries zip for PostgreSQL 17.x** from <https://www.enterprisedb.com/download-postgresql-binaries> and extract it to `C:\pg17`, so that `C:\pg17\pgsql\bin\pg_dump.exe` exists.

2. Open **one** PowerShell window and keep using it for the rest of the runbook. The variables persist only within that window.

```powershell
$repo  = 'C:\Users\PC\gsc_peoples'
$pg    = 'C:\pg17\pgsql\bin'
$ca    = 'C:/Users/PC/gsc_peoples/supabase-ca.crt'
$work  = 'C:\gsc-ops'                      # outside the repo
New-Item -ItemType Directory -Force $work | Out-Null

# Reads one value from the repo .env without printing it.
function Get-DotEnvValue([string]$key) {
  $line = Get-Content "$repo\.env" | Where-Object { $_ -match "^$key=" } | Select-Object -First 1
  if (-not $line) { throw "$key not found in .env" }
  return ($line -replace "^$key=", '').Trim().Trim('"').Trim("'")
}
# libpq URL with verified TLS against the Supabase CA.
function Get-LibpqUrl([string]$key) {
  $u = Get-DotEnvValue $key
  $sep = if ($u.Contains('?')) { '&' } else { '?' }
  return "$u${sep}sslmode=verify-full&sslrootcert=$ca"
}

& "$pg\pg_dump.exe" --version          # must print: pg_dump (PostgreSQL) 17.x
```

---

## Step 1: rotate the database passwords [PROD] (security finding S-01)

Sequence it like this so the live API is interrupted for at most a minute or two. Existing pooled connections stay open across a password change; only new connections need the new password.

1. Generate two **different** passwords. Hex is used so nothing needs URL-encoding.

```powershell
node -e "console.log('hr_app      :', require('crypto').randomBytes(32).toString('hex'))"
node -e "console.log('hr_migrator :', require('crypto').randomBytes(32).toString('hex'))"
```

   Store both in your password manager now.

2. In the **Supabase dashboard → SQL Editor** (runs as `postgres`), replace the placeholders and run:

```sql
ALTER ROLE hr_app      PASSWORD '<hr_app password>';
ALTER ROLE hr_migrator PASSWORD '<hr_migrator password>';
```

3. **Immediately** update Render → service → **Environment** → `SUPABASE_DATABASE_URL`, swapping in the new `hr_app` password (the rest of the URL is unchanged):

   `postgresql://hr_app.<project-ref>:<new hr_app password>@aws-1-ap-south-1.pooler.supabase.com:5432/postgres`

   Then click **Save and deploy** (no rebuild needed).

4. Edit the local `C:\Users\PC\gsc_peoples\.env`: put the new passwords into `SUPABASE_DATABASE_URL` (`hr_app`) and `SUPABASE_DIRECT_URL` (`hr_migrator`).

5. Verify. After the Render deploy finishes, both commands should print `200`:

```powershell
curl.exe -s -o NUL -w "%{http_code}`n" https://gsc-peoples.onrender.com/api/v1/health/ready
curl.exe -s -o NUL -w "%{http_code}`n" https://gsc-peoples.vercel.app/api/v1/health/ready
& "$pg\psql.exe" (Get-LibpqUrl 'SUPABASE_DIRECT_URL') -tAc "select current_user"   # prints: hr_migrator
```

**If readiness returns 503:** the Render URL is wrong. Fix the URL on Render; do not roll the password back.

---

## Step 2: backup [PROD, read-only]

1. Confirm in **Supabase → Database → Backups** that daily backups or PITR exist. Note the retention period in `ROLLBACK_AND_RECOVERY.md` §4.

2. Take a logical backup of the `hr` schema as the owner role:

```powershell
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$dump  = "$work\hr-prod-$stamp.dump"
& "$pg\pg_dump.exe" --dbname=(Get-LibpqUrl 'SUPABASE_DIRECT_URL') --schema=hr --format=custom --no-comments --file=$dump
if ($LASTEXITCODE -ne 0) { throw 'pg_dump failed: stop here' }
Get-Item $dump | Select-Object Name, Length
Get-FileHash $dump -Algorithm SHA256 | Select-Object Hash
& "$pg\pg_restore.exe" --list $dump | Select-String '_prisma_migrations|TABLE DATA' | Measure-Object | Select-Object Count
```

The file must be well over 0 bytes and must list the `TABLE DATA` entries. Record the size and SHA-256.

**If `verify-full` fails** with a hostname mismatch, retry with `sslmode=verify-ca` (edit `Get-LibpqUrl`). Never use `require` or `disable`.

---

## Step 3: rehearsal on a disposable PostgreSQL 17 (local only)

1. **Start a throwaway cluster** on port 5433, listening on localhost only, with trust authentication. It never holds anything but this copy.

```powershell
$data = "$work\pg17-rehearsal"
& "$pg\initdb.exe" -D $data -U postgres -A trust -E UTF8 --no-instructions
& "$pg\pg_ctl.exe" -D $data -l "$work\pg17-rehearsal.log" -o "-p 5433 -c listen_addresses=localhost" start
$rp = @('-h','localhost','-p','5433','-U','postgres')
& "$pg\psql.exe" @rp -tAc "select version()"         # PostgreSQL 17.x
```

2. **Create the roles and the database.** The roles must exist **before** the restore: the migrations grant to `hr_app` only if the role exists. Supabase's own roles are created only so their grants restore cleanly.

```powershell
& "$pg\psql.exe" @rp -v ON_ERROR_STOP=1 `
  -c "CREATE ROLE hr_migrator LOGIN PASSWORD 'rehearsal-migrator-only' CREATEDB" `
  -c "CREATE ROLE hr_app LOGIN PASSWORD 'rehearsal-app-only'" `
  -c "CREATE ROLE anon NOLOGIN" -c "CREATE ROLE authenticated NOLOGIN" -c "CREATE ROLE service_role NOLOGIN" `
  -c "CREATE DATABASE hr_rehearsal OWNER hr_migrator"
```

3. **Restore.** A Supabase dump cannot go straight into stock PostgreSQL. Supabase tables carry a column option, `ALTER TABLE … ALTER COLUMN … SET (pg_attver=…)`, that only Supabase's build understands, and `pg_restore` then fails every `CREATE TABLE` (found during the 2026-12-04 run). So convert the dump to SQL, drop those lines, and load the rest. This applies to the **local copy only**; production is never touched by it.

```powershell
& "$pg\pg_restore.exe" --no-owner -f "$work\copy.sql" $dump
Get-Content "$work\copy.sql" | Where-Object { $_ -notmatch 'SET \(pg_attver=' } | Set-Content -Encoding utf8 "$work\copy-clean.sql"
& "$pg\psql.exe" @rp -d hr_rehearsal -q -f "$work\copy-clean.sql" 2>&1 | Tee-Object "$work\restore-$stamp.log" | Select-String 'ERROR' | Select-Object -First 20
Remove-Item "$work\copy.sql", "$work\copy-clean.sql"   # plain-text copies of production data
```

   Expect no `ERROR` lines. A `role "…" does not exist` error (for a Supabase-internal role) is acceptable; anything else means stop.

4. **Snapshot the row counts and migration state before migrating.** Define the count query once, because it is used again after the migration:

```powershell
$counts = @"
select table_name, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from hr.%I', table_name), false, true, '')))[1]::text::bigint as n
from information_schema.tables where table_schema='hr' and table_type='BASE TABLE' order by 1
"@
& "$pg\psql.exe" @rp -d hr_rehearsal -tA -c $counts > "$work\counts-before.txt"
& "$pg\psql.exe" @rp -d hr_rehearsal -tAc "select count(*) from hr._prisma_migrations where finished_at is not null and rolled_back_at is null"
```

   The last command must print **8**.

5. **Point the Prisma CLI at the rehearsal database.** Process variables override the repo `.env`.

```powershell
$env:DB_TARGET    = 'local'
$env:DIRECT_URL   = 'postgresql://hr_migrator:rehearsal-migrator-only@localhost:5433/hr_rehearsal?schema=hr'
$env:DATABASE_URL = $env:DIRECT_URL
Set-Location "$repo\apps\api"
npx prisma migrate status          # expect: 6 migrations have not yet been applied (listed by name)
```

**Stop** if the output names any other migration, or reports a modified or failed migration.

6. **Apply the migrations to the rehearsal database and time it:**

```powershell
Measure-Command { npx prisma migrate deploy | Out-Host } | Select-Object TotalSeconds
npx prisma migrate status          # expect: Database schema is up to date!
```

7. **Verify the result.** Each check is followed by what it must show:

```powershell
# a) 32 tables; existing tables keep their exact row counts; new tables are empty.
& "$pg\psql.exe" @rp -d hr_rehearsal -tA -c $counts > "$work\counts-after.txt"
Compare-Object (Get-Content "$work\counts-before.txt") (Get-Content "$work\counts-after.txt")
(Get-Content "$work\counts-after.txt").Count
```

   The comparison shows only the 7 new tables (side `=>`, each with `|0`), and the line count is **32**.

```powershell
# b) New tables: owned by hr_migrator, RLS enabled, policies present.
& "$pg\psql.exe" @rp -d hr_rehearsal -c "select c.relname, pg_get_userbyid(c.relowner) owner, c.relrowsecurity rls, (select count(*) from pg_policies p where p.schemaname='hr' and p.tablename=c.relname) policies from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='hr' and c.relkind='r' and (c.relname like 'ai\_%' or c.relname='employee_identity_documents') order by 1"
```

   You should see 7 rows, each with `owner = hr_migrator` and `rls = t`. Policies: 2 on `ai_notice_acknowledgements` and on `ai_usage_logs`, 1 on each of the other five.

```powershell
# c) hr_app grants on the new tables.
& "$pg\psql.exe" @rp -d hr_rehearsal -c "select table_name, string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants where grantee='hr_app' and table_schema='hr' and (table_name like 'ai\_%' or table_name='employee_identity_documents') group by 1 order by 1"
```

   Exactly these 7 rows (verified on a locally migrated copy, 2026-12-04):

   | Table | Privileges |
   |---|---|
   | `ai_conversations` | `DELETE,INSERT,SELECT,UPDATE` |
   | `ai_feedback` | `DELETE,INSERT,SELECT,UPDATE` |
   | `ai_messages` | `DELETE,INSERT,SELECT,UPDATE` |
   | `ai_notice_acknowledgements` | `INSERT,SELECT` |
   | `ai_usage_logs` | `INSERT,SELECT` |
   | `ai_usage_reservations` | `DELETE,INSERT,SELECT` |
   | `employee_identity_documents` | `DELETE,INSERT,SELECT,UPDATE` |

```powershell
# d) RLS really isolates: as hr_app with no tenant set, a tenant table returns 0 rows.
& "$pg\psql.exe" -h localhost -p 5433 -U hr_app -d hr_rehearsal -tAc "select count(*) from hr.employees"
```

   This must print **0**: the app role sees nothing without `app.company_id`.

```powershell
# e) No drift between the database and schema.prisma.
npx prisma migrate diff --from-config-datasource --to-schema src/database/prisma/schema.prisma --exit-code
"exit code: $LASTEXITCODE"
```

   The exit code must be **0**, meaning no differences.

8. **Clear the rehearsal variables** so nothing later can point at the wrong database:

```powershell
Remove-Item Env:DIRECT_URL, Env:DATABASE_URL, Env:DB_TARGET
Set-Location $repo
```

**Every check in 7a–7e must pass before you continue.** Keep the logs in `C:\gsc-ops` as evidence.

---

## Step 4: apply to production [PROD] (needs explicit approval)

1. **Take a fresh backup** immediately before applying, by repeating Step 2.2. The Step 2 dump may be hours old.

2. **Confirm the target.** This reads `SUPABASE_DIRECT_URL` (`hr_migrator`) and the CA path from `.env` through `apps/api/prisma.config.ts`:

```powershell
Set-Location "$repo\apps\api"
$env:DB_TARGET = 'supabase'
npx prisma migrate status
```

   It must list the **same 6** pending migrations as the rehearsal. **Stop** if anything differs.

3. **Apply:**

```powershell
npx prisma migrate deploy
npx prisma migrate status          # expect: Database schema is up to date!
Remove-Item Env:DB_TARGET
```

4. **Verify** with the read-only catalog audit (runs as `hr_app`):

```powershell
$env:DB_TARGET = 'supabase'
npx tsx scripts/supabase-audit.ts > "$work\prod-audit-after-$stamp.txt" 2>&1
Remove-Item Env:DB_TARGET
Select-String -Path "$work\prod-audit-after-$stamp.txt" -Pattern "^## tables \((\d+)\)"
Select-String -Path "$work\prod-audit-after-$stamp.txt" -Pattern "'(ai_\w+|employee_identity_documents)'" | ForEach-Object { $_.Line.Trim() }
curl.exe -s -o NUL -w "%{http_code}`n" https://gsc-peoples.vercel.app/api/v1/health/ready
Set-Location $repo
```

   Expect `## tables (32)`. Each of the 7 new tables should show `hr_migrator … true` in the tables section and appear in the `hr_app_table_privs` section. Readiness should print `200`.

**If `migrate deploy` fails part-way:**

1. Stop. Do not re-run.
2. Save the output.
3. As `hr_migrator`, run `select migration_name, finished_at, rolled_back_at, logs from hr._prisma_migrations order by started_at desc limit 3;`.
4. Follow `ROLLBACK_AND_RECOVERY.md` §4 ("Failed migration").

The application keeps working meanwhile: every migration is additive.

---

## Step 5: identity-document bucket [PROD]

1. **Create the bucket.** Supabase → **Storage** → **New bucket**:
   - Name: `hr-identity-documents`
   - **Public bucket: OFF**
   - File size limit: `5 MB`
   - Allowed MIME types: `image/jpeg, image/png, application/pdf`

   These match the API's own limits (`IDENTITY_DOCUMENT_MAX_BYTES`, `IDENTITY_DOCUMENT_ALLOWED_MIME_TYPES`).

2. In the same screen, confirm that `hr-documents` exists and is **not** public.

3. **Check both buckets against the real service.** The script uploads one test object under `__verification__/<uuid>` and deletes it. It checks no-overwrite, privacy, signed-URL download, expiry (it waits about 65 seconds) and tampering. It never prints the key.

```powershell
Set-Location "$repo\apps\api"
$env:SUPABASE_STORAGE_URL = 'https://<project-ref>.supabase.co'
$sec = Read-Host 'Storage service key' -AsSecureString
$env:SUPABASE_STORAGE_SERVICE_KEY = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
foreach ($b in 'hr-documents', 'hr-identity-documents') {
  $env:SUPABASE_STORAGE_BUCKET = $b
  npx tsx scripts/verify-document-storage.ts --i-understand-this-uses-the-real-service
  "$b exit code: $LASTEXITCODE"      # must be 0
}
Remove-Item Env:SUPABASE_STORAGE_SERVICE_KEY, Env:SUPABASE_STORAGE_URL, Env:SUPABASE_STORAGE_BUCKET
Set-Location $repo
```

---

## Step 6: encryption key for government-ID numbers [PROD]

1. **Generate the key** (32 random bytes, base64):

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

2. **Store it in your password manager first.** If the key is lost, every stored ID number becomes unreadable. Never rotate it in place (`ROLLBACK_AND_RECOVERY.md` §3).

3. **Set it on Render.** Render → Environment:
   - `IDENTITY_DOC_ENCRYPTION_KEY = <the key>`
   - `SUPABASE_IDENTITY_BUCKET = hr-identity-documents` (the default; setting it explicitly documents it)

   Then **Save and deploy**.

4. **Verify** after the deploy; this must print `200`:

```powershell
curl.exe -s -o NUL -w "%{http_code}`n" https://gsc-peoples.vercel.app/api/v1/health/ready
```

---

## Step 7: production smoke test (browser, HR admin account)

Use an obviously fake test record, for example first name `Zz`, last name `Smoke Test`, and a fake ID number.

1. **Employees → Add employee.** Fill in the form and attach a fake ID image (a blank PNG under 1 MB is enough). The employee should be created **and the ID upload should succeed**, with no retry banner.
2. **Open the profile.** The government-ID panel shows the document with a masked number. "Reveal" works for an authorised role.
3. **Dashboard → AI assistant.** The page loads without errors. Chat answers "AI is disabled", which is expected: AI stays off.
4. **Settings** (Super Admin). The AI status card loads.
5. **Clean up.** Change the test employee's status to Exited / offboard, following your HR process. Record that it was a smoke-test record.
6. Run the remaining checks in `DEPLOYMENT_CHECKLIST.md` §5, including the ~9 MB document upload.

---

## Step 8: clean up (local)

```powershell
& "$pg\pg_ctl.exe" -D "$work\pg17-rehearsal" stop
Remove-Item -Recurse -Force "$work\pg17-rehearsal"     # the throwaway cluster holds a copy of production data
# Keep $work\hr-prod-*.dump only in encrypted storage for your retention period, then delete it.
```

Then update `DEPLOYMENT_CHECKLIST.md` §0 and the B-01 status in `PRODUCTION_READINESS_AUDIT.md` with the date, the operator, the rehearsal duration and the audit result.

## Evidence to keep

- Backup: size and SHA-256.
- `restore-*.log`.
- `counts-before.txt` and `counts-after.txt`.
- Rehearsal `migrate deploy` output and timing.
- Production `migrate status` before and after.
- `prod-audit-after-*.txt`.
- Exit codes from the storage verification.
- Smoke-test date and result.

---

## Execution log: 2026-12-04 (database steps run by Claude Code on the owner's instruction)

| Step | Result |
|---|---|
| 1. Rotate passwords | **NOT DONE.** Needs the Supabase and Render dashboards. Still open (S-01) |
| 2. Backup | `C:\gsc-ops\hr-prod-20261204-1108.dump`: 151,731 bytes, SHA-256 `cb794e3c68b9ec7d5c1b815b4e821bea749d0b061fc2daf62d1a37a1cc4d647d`, 25 tables with data, `_prisma_migrations` included. Dumped with `pg_dump` 18 against the 17.12 server, as `hr_migrator`, `sslmode=verify-full` |
| 3. Rehearsal | Local copy `hr_itest_prodcopy` on **PostgreSQL 18** (no PostgreSQL 17 is installed on the operator machine; deviation noted). The copy matched production: 25 tables, 194 rows, the same 8 applied migrations. `migrate status` listed the same 6 pending; `migrate deploy` applied all 6. Checks: 32 tables; all 25 existing tables kept their exact row counts; the 7 new tables are empty, owned by `hr_migrator`, with RLS on (9 policies); `hr_app` grants exactly as in §3.7c; `hr_app` without a tenant sees 0 of 6 employees; `migrate diff` exit 0. The copy and the plain-text SQL were deleted afterwards |
| 4. Production apply | Fresh pre-migration backup `C:\gsc-ops\hr-prod-20261204-1110-premigrate.dump` (SHA-256 `c752995c8e890f4e2c2196bc1ce7a7547df75089c7df13bfca66050c31a1baa3`). `migrate status` showed the same 6 pending. `migrate deploy`: all 6 applied, exit 0. `migrate status`: **Database schema is up to date!** Read-only audit as `hr_app`: **32 tables**; the 7 new tables are owned by `hr_migrator` with RLS true; `hr_app` grants match; 9 policies. `/api/v1/health/ready` returns 200 on both Render and Vercel |
| 5. Identity bucket | **Done by the owner** (2026-12-04): private `hr-identity-documents` bucket created |
| 6. Encryption key | **Done by the owner**: `IDENTITY_DOC_ENCRYPTION_KEY` and `SUPABASE_IDENTITY_BUCKET` set on Render. The API restarted around 11:18 UTC and passed startup validation (`/health` uptime 31 s at 11:19, readiness 200 on Render and Vercel) |
| 7. Smoke test | **Passed** (owner, 2026-12-04): test employee created with a government ID, upload succeeded with no retry |
