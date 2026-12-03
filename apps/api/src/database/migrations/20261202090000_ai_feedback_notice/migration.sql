-- AI assistant Sprint 2: answer feedback and privacy-notice acknowledgements. Additive and non-destructive: no
-- existing table, column or row is changed. Both tables are company-owned (RLS, fail closed without app.company_id).
--
--   ai_feedback                 one rating (+ optional comment) per ASSISTANT message, by the conversation's owner.
--                               References the message through a COMPOSITE foreign key, so feedback can never point at
--                               another company's message, and is deleted with its message (ON DELETE CASCADE): deleting
--                               a conversation removes its feedback too. Ownership (only the conversation's author may
--                               rate) is enforced by the API, like conversation privacy (docs/ai, C7).
--   ai_notice_acknowledgements  append-only record that a user acknowledged a given version of the AI privacy notice.
--                               SELECT and INSERT policies only; the runtime role loses UPDATE/DELETE. It records that
--                               the user saw and accepted the notice; it is NOT company approval for external processing.
--
-- Reversal, if ever needed:
--   DROP TABLE "ai_feedback"; DROP TABLE "ai_notice_acknowledgements"; DROP TYPE "AiFeedbackRating";

DO $$ BEGIN
  CREATE TYPE "AiFeedbackRating" AS ENUM ('HELPFUL', 'NOT_HELPFUL');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- ai_feedback
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "ai_feedback" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "rating" "AiFeedbackRating" NOT NULL,
  "comment" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ai_feedback_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ai_feedback_comment_length" CHECK ("comment" IS NULL OR char_length("comment") BETWEEN 1 AND 1000)
);

-- One rating per message per user: a second submission updates the first (API upsert), never duplicates it.
CREATE UNIQUE INDEX IF NOT EXISTS "ai_feedback_companyId_messageId_userId_key" ON "ai_feedback"("companyId", "messageId", "userId");
CREATE INDEX IF NOT EXISTS "ai_feedback_companyId_createdAt_idx" ON "ai_feedback"("companyId", "createdAt");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_feedback_companyId_fkey' AND conrelid = to_regclass('"ai_feedback"')) THEN
    ALTER TABLE "ai_feedback" ADD CONSTRAINT "ai_feedback_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_feedback_userId_fkey' AND conrelid = to_regclass('"ai_feedback"')) THEN
    ALTER TABLE "ai_feedback" ADD CONSTRAINT "ai_feedback_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_feedback_companyId_messageId_fkey' AND conrelid = to_regclass('"ai_feedback"')) THEN
    ALTER TABLE "ai_feedback" ADD CONSTRAINT "ai_feedback_companyId_messageId_fkey"
      FOREIGN KEY ("companyId", "messageId") REFERENCES "ai_messages"("companyId", "id") ON DELETE CASCADE ON UPDATE RESTRICT;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- ai_notice_acknowledgements (append-only)
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "ai_notice_acknowledgements" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "noticeVersion" TEXT NOT NULL,
  "acknowledgedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_notice_acknowledgements_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ai_notice_acknowledgements_version_format" CHECK ("noticeVersion" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS "ai_notice_acknowledgements_companyId_userId_noticeVersion_key"
  ON "ai_notice_acknowledgements"("companyId", "userId", "noticeVersion");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_notice_acknowledgements_companyId_fkey' AND conrelid = to_regclass('"ai_notice_acknowledgements"')) THEN
    ALTER TABLE "ai_notice_acknowledgements" ADD CONSTRAINT "ai_notice_acknowledgements_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_notice_acknowledgements_userId_fkey' AND conrelid = to_regclass('"ai_notice_acknowledgements"')) THEN
    ALTER TABLE "ai_notice_acknowledgements" ADD CONSTRAINT "ai_notice_acknowledgements_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- HAND-WRITTEN: Row Level Security (fail closed without tenant context)
-- ---------------------------------------------------------------------------------------------------------------
ALTER TABLE "ai_feedback" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "ai_feedback_tenant_isolation" ON "ai_feedback";
CREATE POLICY "ai_feedback_tenant_isolation" ON "ai_feedback" FOR ALL
  USING ("companyId" = "current_company_id"()) WITH CHECK ("companyId" = "current_company_id"());

-- Append-only, like audit_logs: SELECT and INSERT policies only, so UPDATE and DELETE match no policy.
ALTER TABLE "ai_notice_acknowledgements" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "ai_notice_acknowledgements_tenant_select" ON "ai_notice_acknowledgements";
CREATE POLICY "ai_notice_acknowledgements_tenant_select" ON "ai_notice_acknowledgements" FOR SELECT
  USING ("companyId" = "current_company_id"());
DROP POLICY IF EXISTS "ai_notice_acknowledgements_tenant_insert" ON "ai_notice_acknowledgements";
CREATE POLICY "ai_notice_acknowledgements_tenant_insert" ON "ai_notice_acknowledgements" FOR INSERT
  WITH CHECK ("companyId" = "current_company_id"());

-- ---------------------------------------------------------------------------------------------------------------
-- HAND-WRITTEN: runtime privileges. Guarded so the migration runs where hr_app does not exist.
-- ---------------------------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_feedback" TO hr_app;
    GRANT SELECT, INSERT ON "ai_notice_acknowledgements" TO hr_app;
    REVOKE UPDATE, DELETE, TRUNCATE ON "ai_notice_acknowledgements" FROM hr_app;
  END IF;
END
$$;
REVOKE UPDATE, DELETE, TRUNCATE ON "ai_notice_acknowledgements" FROM PUBLIC;
