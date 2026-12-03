/**
 * Retention job for AI assistant conversations (docs/ai/PRIVACY_AND_RETENTION.md). Deletes conversations whose last
 * message is older than AI_CONVERSATION_RETENTION_DAYS, with their messages and feedback.
 *
 *   node dist/purge-ai-conversations.js --company <uuid>             dry run (default): counts what is due
 *   node dist/purge-ai-conversations.js --company <uuid> --execute   deletes what is due
 *   options: --limit <n>  conversations per company per run (default 100, max 1000)
 *
 * Same runtime configuration and safety rules as purge-documents: the `hr_app` role through the tenant runner (RLS),
 * company ids from `--company` (repeatable) or PURGE_COMPANY_IDS, because the runtime role cannot list companies.
 * Refuses to run when AI_CONVERSATION_RETENTION_DAYS is not set. Nothing is scheduled by this repository: an operator
 * must create the scheduled job (e.g. a Render cron job) BEFORE setting AI_CONVERSATION_RETENTION_DAYS, because the
 * privacy notice tells users the period as soon as it is set. See docs/ai/DEPLOYMENT_CHECKLIST.md.
 */
import { env } from '../config/env';
import { disconnectDatabase, getPrisma } from '../database/client';
import { createTenantRunner } from '../database/tenant';
import { createConversationRepository } from '../modules/ai/repositories/ai.repositories';
import { purgeExpiredConversations, type AiRetentionResult } from '../modules/ai/services/ai-retention';
import { logger } from '../shared/utils/logger';
import { parsePurgeArgs } from './purge-args';

async function main() {
  const retentionDays = env.AI_CONVERSATION_RETENTION_DAYS;
  if (!retentionDays) {
    logger.error({ event: 'ai.retention.not_configured' }, 'AI_CONVERSATION_RETENTION_DAYS is not set: conversations are kept until users delete them');
    return 1;
  }
  const options = parsePurgeArgs(process.argv.slice(2), process.env.PURGE_COMPANY_IDS);
  const conversations = createConversationRepository(createTenantRunner(getPrisma()));
  const now = new Date();
  const results: AiRetentionResult[] = [];
  for (const companyId of options.companyIds) {
    try {
      results.push(await purgeExpiredConversations({ companyId, conversations, retentionDays, now, dryRun: !options.execute, limit: options.limit, log: logger }));
    } catch (e) {
      logger.error({ event: 'ai.retention.failed', companyId, reason: e instanceof Error ? e.name : 'unknown' }, 'AI conversation retention could not run for this company');
      results.push({ companyId, dryRun: !options.execute, before: '', due: 0, purged: 0, failed: 1 });
    }
  }
  const sum = (pick: (r: AiRetentionResult) => number) => results.reduce((n, r) => n + pick(r), 0);
  console.log(JSON.stringify({
    mode: options.execute ? 'execute' : 'dry-run',
    retentionDays,
    companies: results.length,
    due: sum((r) => r.due),
    purged: sum((r) => r.purged),
    failed: sum((r) => r.failed),
  }));
  return results.some((r) => r.failed > 0) ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (err) {
  logger.error({ err }, 'AI conversation retention could not start');
  process.exitCode = 1;
} finally {
  await disconnectDatabase();
}
