-- AI assistant: shared daily-allowance reservations (multi-instance safe). Additive and non-destructive: no existing
-- table, column or row is changed.
--
--   ai_usage_reservations  one row per chat request that has passed the daily-allowance check and is still waiting for
--                          the provider. Every API instance counts these rows (plus today's ai_usage_logs rows) under a
--                          per-company transaction-scoped advisory lock, so N simultaneous requests on any number of
--                          instances can never all pass a check only some of them should pass. The row is deleted in
--                          the SAME transaction that writes the request's ai_usage_logs row, so a request is never
--                          counted twice and never missing. A process that dies mid-request leaves a row that stops
--                          counting at "expiresAt" and is removed by the next reservation in that company.
--                          No content: ids and timestamps only.
--
-- Reversal, if ever needed (the API then falls back to nothing: deploy the previous code first):
--   DROP TABLE "ai_usage_reservations";

CREATE TABLE IF NOT EXISTS "ai_usage_reservations" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "requestType" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ai_usage_reservations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ai_usage_reservations_request_type_length" CHECK (char_length("requestType") BETWEEN 1 AND 40),
  CONSTRAINT "ai_usage_reservations_expiry_after_creation" CHECK ("expiresAt" > "createdAt")
);

CREATE INDEX IF NOT EXISTS "ai_usage_reservations_companyId_expiresAt_idx" ON "ai_usage_reservations"("companyId", "expiresAt");
CREATE INDEX IF NOT EXISTS "ai_usage_reservations_companyId_userId_idx" ON "ai_usage_reservations"("companyId", "userId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_usage_reservations_companyId_fkey' AND conrelid = to_regclass('"ai_usage_reservations"')) THEN
    ALTER TABLE "ai_usage_reservations" ADD CONSTRAINT "ai_usage_reservations_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_usage_reservations_userId_fkey' AND conrelid = to_regclass('"ai_usage_reservations"')) THEN
    ALTER TABLE "ai_usage_reservations" ADD CONSTRAINT "ai_usage_reservations_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- HAND-WRITTEN: Row Level Security (fail closed without tenant context)
-- ---------------------------------------------------------------------------------------------------------------
ALTER TABLE "ai_usage_reservations" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "ai_usage_reservations_tenant_isolation" ON "ai_usage_reservations";
CREATE POLICY "ai_usage_reservations_tenant_isolation" ON "ai_usage_reservations" FOR ALL
  USING ("companyId" = "current_company_id"()) WITH CHECK ("companyId" = "current_company_id"());

-- ---------------------------------------------------------------------------------------------------------------
-- HAND-WRITTEN: runtime privileges. Rows are created and deleted, never updated.
-- ---------------------------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    GRANT SELECT, INSERT, DELETE ON "ai_usage_reservations" TO hr_app;
    REVOKE UPDATE, TRUNCATE ON "ai_usage_reservations" FROM hr_app;
  END IF;
END
$$;
REVOKE UPDATE, TRUNCATE ON "ai_usage_reservations" FROM PUBLIC;
