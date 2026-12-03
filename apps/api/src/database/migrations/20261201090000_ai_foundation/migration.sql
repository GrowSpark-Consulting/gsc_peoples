-- AI Intelligence foundation (AI PRD section 6, Sprint 1). Additive and non-destructive: no existing table, column or
-- row is changed. Three company-owned tables:
--
--   ai_conversations  one chat thread, PRIVATE to its author (the API filters every query by "userId" too).
--   ai_messages       the turns of a conversation. Carries "companyId" (the PRD lists none) so that it is isolated by
--                     RLS like every other tenant table, and references its conversation through a COMPOSITE foreign
--                     key, so a message can never point at another company's conversation. Deleting a conversation
--                     deletes its messages (ON DELETE CASCADE): user-initiated deletion is a hard delete.
--   ai_usage_logs     append-only metering (model, token counts, status, latency). Holds NO prompt or answer text and
--                     no conversation id, so it survives conversation deletion without retaining conversation content.
--
-- Same tenant model as every other tenant table: RLS on every command, fail closed without `app.company_id`.
-- ai_usage_logs follows the audit tables: SELECT and INSERT policies only, and the runtime role loses UPDATE/DELETE.
--
-- Reversal, if ever needed (drops all AI history):
--   DROP TABLE "ai_messages"; DROP TABLE "ai_conversations"; DROP TABLE "ai_usage_logs";
--   DROP TYPE "AiMessageRole"; DROP TYPE "AiUsageStatus";

DO $$ BEGIN
  CREATE TYPE "AiMessageRole" AS ENUM ('USER', 'ASSISTANT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "AiUsageStatus" AS ENUM ('SUCCESS', 'PROVIDER_ERROR', 'RATE_LIMITED', 'TIMEOUT', 'BAD_RESPONSE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- ai_conversations
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "ai_conversations" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ai_conversations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ai_conversations_title_length" CHECK (char_length("title") BETWEEN 1 AND 200)
);

CREATE UNIQUE INDEX IF NOT EXISTS "ai_conversations_companyId_id_key" ON "ai_conversations"("companyId", "id");
CREATE INDEX IF NOT EXISTS "ai_conversations_companyId_userId_updatedAt_idx" ON "ai_conversations"("companyId", "userId", "updatedAt");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_conversations_companyId_fkey' AND conrelid = to_regclass('"ai_conversations"')) THEN
    ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_conversations_userId_fkey' AND conrelid = to_regclass('"ai_conversations"')) THEN
    ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- ai_messages
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "ai_messages" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "conversationId" TEXT NOT NULL,
  "role" "AiMessageRole" NOT NULL,
  "content" TEXT NOT NULL,
  "model" TEXT,
  "tokenUsage" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_messages_pkey" PRIMARY KEY ("id"),
  -- user input is capped at 4000 characters by the API; assistant output by AI_MAX_OUTPUT_TOKENS. 32000 is a backstop.
  CONSTRAINT "ai_messages_content_length" CHECK (char_length("content") BETWEEN 1 AND 32000)
);

CREATE UNIQUE INDEX IF NOT EXISTS "ai_messages_companyId_id_key" ON "ai_messages"("companyId", "id");
CREATE INDEX IF NOT EXISTS "ai_messages_companyId_conversationId_createdAt_idx" ON "ai_messages"("companyId", "conversationId", "createdAt");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_messages_companyId_fkey' AND conrelid = to_regclass('"ai_messages"')) THEN
    ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_messages_companyId_conversationId_fkey' AND conrelid = to_regclass('"ai_messages"')) THEN
    ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_companyId_conversationId_fkey"
      FOREIGN KEY ("companyId", "conversationId") REFERENCES "ai_conversations"("companyId", "id") ON DELETE CASCADE ON UPDATE RESTRICT;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- ai_usage_logs (append-only)
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "ai_usage_logs" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "userId" TEXT,
  "model" TEXT NOT NULL,
  "requestType" TEXT NOT NULL,
  "inputTokens" INTEGER NOT NULL DEFAULT 0,
  "outputTokens" INTEGER NOT NULL DEFAULT 0,
  "status" "AiUsageStatus" NOT NULL,
  "latencyMs" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_usage_logs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ai_usage_logs_tokens_non_negative" CHECK ("inputTokens" >= 0 AND "outputTokens" >= 0),
  CONSTRAINT "ai_usage_logs_latency_non_negative" CHECK ("latencyMs" >= 0),
  CONSTRAINT "ai_usage_logs_request_type" CHECK ("requestType" ~ '^[a-z_]{1,40}$')
);

CREATE INDEX IF NOT EXISTS "ai_usage_logs_companyId_createdAt_idx" ON "ai_usage_logs"("companyId", "createdAt");
CREATE INDEX IF NOT EXISTS "ai_usage_logs_companyId_userId_createdAt_idx" ON "ai_usage_logs"("companyId", "userId", "createdAt");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_usage_logs_companyId_fkey' AND conrelid = to_regclass('"ai_usage_logs"')) THEN
    ALTER TABLE "ai_usage_logs" ADD CONSTRAINT "ai_usage_logs_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_usage_logs_userId_fkey' AND conrelid = to_regclass('"ai_usage_logs"')) THEN
    ALTER TABLE "ai_usage_logs" ADD CONSTRAINT "ai_usage_logs_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- HAND-WRITTEN: Row Level Security (fail closed without tenant context)
-- ---------------------------------------------------------------------------------------------------------------
ALTER TABLE "ai_conversations" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "ai_conversations_tenant_isolation" ON "ai_conversations";
CREATE POLICY "ai_conversations_tenant_isolation" ON "ai_conversations" FOR ALL
  USING ("companyId" = "current_company_id"()) WITH CHECK ("companyId" = "current_company_id"());

ALTER TABLE "ai_messages" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "ai_messages_tenant_isolation" ON "ai_messages";
CREATE POLICY "ai_messages_tenant_isolation" ON "ai_messages" FOR ALL
  USING ("companyId" = "current_company_id"()) WITH CHECK ("companyId" = "current_company_id"());

-- Append-only, like audit_logs: SELECT and INSERT policies only, so UPDATE and DELETE match no policy.
ALTER TABLE "ai_usage_logs" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "ai_usage_logs_tenant_select" ON "ai_usage_logs";
CREATE POLICY "ai_usage_logs_tenant_select" ON "ai_usage_logs" FOR SELECT
  USING ("companyId" = "current_company_id"());
DROP POLICY IF EXISTS "ai_usage_logs_tenant_insert" ON "ai_usage_logs";
CREATE POLICY "ai_usage_logs_tenant_insert" ON "ai_usage_logs" FOR INSERT
  WITH CHECK ("companyId" = "current_company_id"());

-- ---------------------------------------------------------------------------------------------------------------
-- HAND-WRITTEN: runtime privileges, row access only. Guarded so the migration runs where hr_app does not exist.
-- Default privileges already grant DML on new tables to hr_app; usage history loses UPDATE/DELETE explicitly.
-- ---------------------------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_conversations", "ai_messages" TO hr_app;
    GRANT SELECT, INSERT ON "ai_usage_logs" TO hr_app;
    REVOKE UPDATE, DELETE, TRUNCATE ON "ai_usage_logs" FROM hr_app;
  END IF;
END
$$;
REVOKE UPDATE, DELETE, TRUNCATE ON "ai_usage_logs" FROM PUBLIC;
