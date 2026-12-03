import type { ConversationRepository, TenantCtx } from '../repositories/ai.repositories';

/**
 * AI conversation retention (docs/ai/PRIVACY_AND_RETENTION.md). Deletes, per company, the conversations whose last
 * message is older than AI_CONVERSATION_RETENTION_DAYS. Their messages and feedback go with them (ON DELETE CASCADE).
 *
 * Kept on purpose: `ai_usage_logs` (metering, no content, append-only for the runtime role) and
 * `ai_notice_acknowledgements` (evidence that a user saw the notice, append-only). Neither holds conversation text.
 *
 * Runs through the tenant runner like the API (RLS-bound `hr_app`, one company at a time); dry run unless asked to
 * execute; bounded per run; idempotent (a second run finds nothing). It is NOT scheduled by this repository.
 */

export interface AiRetentionResult {
  companyId: string;
  dryRun: boolean;
  /** Cut-off: conversations last updated before this instant are due. */
  before: string;
  due: number;
  purged: number;
  failed: number;
}

type Log = { info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };

export function retentionCutoff(now: Date, retentionDays: number): Date {
  return new Date(now.getTime() - retentionDays * 86_400_000);
}

export async function purgeExpiredConversations(input: {
  companyId: string;
  conversations: ConversationRepository;
  retentionDays: number;
  now: Date;
  dryRun: boolean;
  limit: number;
  log: Log;
}): Promise<AiRetentionResult> {
  if (!Number.isInteger(input.retentionDays) || input.retentionDays < 1) throw new Error('retentionDays must be a positive integer');
  const ctx: TenantCtx = { companyId: input.companyId };
  const before = retentionCutoff(input.now, input.retentionDays);
  const base = { companyId: input.companyId, dryRun: input.dryRun, before: before.toISOString() };
  const ids = await input.conversations.listExpired(ctx, before, input.limit);
  if (input.dryRun || ids.length === 0) {
    input.log.info({ event: 'ai.retention.scan', ...base, due: ids.length }, 'AI conversation retention scan');
    return { ...base, due: ids.length, purged: 0, failed: 0 };
  }
  try {
    const purged = await input.conversations.deleteExpired(ctx, ids, before);
    // Ids are not logged: counts are enough to operate the job and say nothing about anyone's conversations.
    input.log.info({ event: 'ai.retention.purged', ...base, due: ids.length, purged }, 'AI conversations past retention deleted');
    return { ...base, due: ids.length, purged, failed: 0 };
  } catch (e) {
    input.log.error({ event: 'ai.retention.failed', ...base, reason: e instanceof Error ? e.name : 'unknown' }, 'AI conversation retention failed');
    return { ...base, due: ids.length, purged: 0, failed: ids.length };
  }
}
