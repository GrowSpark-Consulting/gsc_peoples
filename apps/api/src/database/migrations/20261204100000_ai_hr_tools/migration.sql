-- AI assistant Sprint 3 (HR data tools). Additive and non-destructive.
--
--   ai_messages."metadata"   JSONB, nullable. For ASSISTANT answers built from HR data tools: the source references
--                            (tool, reporting period, scope, generation time) and the structured result cards shown
--                            under the answer. Cards are produced by the server from authorised queries, never by the
--                            model, and are never sent to the AI provider (conversation history sends `content` only).
--                            Deleted with the message (row-level; the conversation's ON DELETE CASCADE applies).
--   notice version format    widened to accept the optional `.hr` suffix: the effective notice version records whether
--                            HR data tools are enabled (AI_HR_TOOLS_ENABLED), so enabling them requires every user to
--                            acknowledge the updated notice. Existing values remain valid.
--
-- Reversal, if ever needed (narrowing the CHECK fails while `.hr` acknowledgements exist):
--   ALTER TABLE "ai_messages" DROP COLUMN "metadata";
--   ALTER TABLE "ai_notice_acknowledgements" DROP CONSTRAINT "ai_notice_acknowledgements_version_format";
--   ALTER TABLE "ai_notice_acknowledgements" ADD CONSTRAINT "ai_notice_acknowledgements_version_format"
--     CHECK ("noticeVersion" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(\+[a-z0-9]{1,20}\.r([0-9]{1,5}|none))?$');

ALTER TABLE "ai_messages" ADD COLUMN IF NOT EXISTS "metadata" JSONB;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_messages_metadata_size' AND conrelid = to_regclass('"ai_messages"')) THEN
    ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_metadata_size"
      CHECK ("metadata" IS NULL OR (jsonb_typeof("metadata") = 'object' AND pg_column_size("metadata") <= 65536));
  END IF;
END $$;

ALTER TABLE "ai_notice_acknowledgements" DROP CONSTRAINT IF EXISTS "ai_notice_acknowledgements_version_format";
ALTER TABLE "ai_notice_acknowledgements" ADD CONSTRAINT "ai_notice_acknowledgements_version_format"
  CHECK ("noticeVersion" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(\+[a-z0-9]{1,20}\.r([0-9]{1,5}|none)(\.hr)?)?$');
