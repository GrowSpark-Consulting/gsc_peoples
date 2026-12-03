-- AI assistant hardening (2026-12-03). Additive and non-destructive: no row is changed or removed, no grant or RLS
-- policy changes. Follows 20261201090000_ai_foundation and 20261202090000_ai_feedback_notice, which are left as they
-- were written (they may already be applied to a database).
--
-- 1. ai_usage_logs.status gains CANCELLED: the client disconnected before the provider answered (the API aborts the
--    provider call). Counted against the daily allowance like every other attempt; holds no content.
-- 2. ai_notice_acknowledgements."noticeVersion" may carry the notice TERMS after the text date:
--    "<YYYY-MM-DD>+<provider>.r<retention days|none>", e.g. "2026-12-03+groq.rnone". Changing the provider or the
--    retention period therefore requires a new acknowledgement. Plain dates (rows written before this migration)
--    remain valid.
--
-- Reversal, if ever needed: a PostgreSQL enum value cannot be dropped in place. Restore the old CHECK with
--   ALTER TABLE "ai_notice_acknowledgements" DROP CONSTRAINT "ai_notice_acknowledgements_version_format";
--   ALTER TABLE "ai_notice_acknowledgements" ADD CONSTRAINT "ai_notice_acknowledgements_version_format"
--     CHECK ("noticeVersion" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
-- (fails while rows with the new format exist) and leave CANCELLED unused.

ALTER TYPE "AiUsageStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';

ALTER TABLE "ai_notice_acknowledgements" DROP CONSTRAINT IF EXISTS "ai_notice_acknowledgements_version_format";
ALTER TABLE "ai_notice_acknowledgements" ADD CONSTRAINT "ai_notice_acknowledgements_version_format"
  CHECK ("noticeVersion" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(\+[a-z0-9]{1,20}\.r([0-9]{1,5}|none))?$');
