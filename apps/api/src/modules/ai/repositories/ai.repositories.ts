/* eslint-disable @typescript-eslint/no-explicit-any -- the tenant facade returns untyped rows (database/tenant/tenant-db.ts) */
import type { TenantRunner } from '../../employees/employees.repository';
import { NotFoundError } from '../../../shared/errors';

/**
 * Persistence for the AI module, behind interfaces so the service can be unit-tested with the in-memory store
 * (testing/in-memory-ai-store.ts) and integration-tested against real PostgreSQL with the implementations below.
 *
 * Every method takes the tenant context from the VALIDATED membership. The tenant runner adds `companyId` to every
 * query and Postgres RLS enforces it again. Conversations are private: every conversation query also filters by the
 * caller's `userId`, so another member of the same company sees "not found", never someone else's history.
 */

export interface TenantCtx {
  companyId: string;
}

export interface ConversationRow {
  id: string;
  userId: string;
  title: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface MessageRow {
  id: string;
  conversationId: string;
  role: 'USER' | 'ASSISTANT';
  content: string;
  model: string | null;
  createdAt: Date;
  /** ASSISTANT answers from HR data tools: { sources, cards } (validated again when read). Null otherwise. */
  metadata?: unknown;
}

export type UsageStatus = 'SUCCESS' | 'PROVIDER_ERROR' | 'RATE_LIMITED' | 'TIMEOUT' | 'BAD_RESPONSE' | 'CANCELLED';

export interface UsageEntry {
  userId: string;
  model: string;
  requestType: string;
  inputTokens: number;
  outputTokens: number;
  status: UsageStatus;
  latencyMs: number;
}

export interface UsageTotalsRow {
  status: UsageStatus;
  count: number;
  inputTokens: number;
  outputTokens: number;
  /** Sum of latencyMs over the group. */
  latencyMs: number;
}

export interface ConversationRepository {
  list(ctx: TenantCtx, userId: string, page: { skip: number; take: number }): Promise<{ rows: ConversationRow[]; total: number }>;
  find(ctx: TenantCtx, userId: string, id: string): Promise<ConversationRow | null>;
  /** True when a row was deleted. Messages go with it (ON DELETE CASCADE). */
  delete(ctx: TenantCtx, userId: string, id: string): Promise<boolean>;
  /** Retention job only: ids of the company's conversations last updated before `before`, oldest first. Any user. */
  listExpired(ctx: TenantCtx, before: Date, limit: number): Promise<string[]>;
  /** Retention job only: deletes these conversations (messages and feedback cascade) if still expired. Returns the count. */
  deleteExpired(ctx: TenantCtx, ids: readonly string[], before: Date): Promise<number>;
}

export interface ExchangeInput {
  userId: string;
  /** Existing conversation (must belong to `userId`), or undefined to create one titled `title`. */
  conversationId?: string;
  title: string;
  user: { content: string; createdAt: Date };
  assistant: { content: string; createdAt: Date; model: string; tokenUsage: { inputTokens: number; outputTokens: number } | null; metadata?: Record<string, unknown> | null };
}

export interface MessageRepository {
  /** The latest `limit` messages, oldest first. */
  listRecent(ctx: TenantCtx, conversationId: string, limit: number): Promise<MessageRow[]>;
  /** Writes one user turn and its answer atomically, creating the conversation when needed. */
  appendExchange(ctx: TenantCtx, input: ExchangeInput): Promise<{ conversation: ConversationRow; userMessage: MessageRow; assistantMessage: MessageRow }>;
}

export type QuotaScope = 'user' | 'company';

export interface ReservationRequest {
  userId: string;
  requestType: string;
  /** Start of the current UTC day: usage rows at or after it count. */
  since: Date;
  now: Date;
  /** When an unreleased reservation stops counting (process crashed mid-request). */
  expiresAt: Date;
  userLimit: number;
  companyLimit: number;
}

export type ReservationResult = { ok: true; id: string } | { ok: false; scope: QuotaScope };

export interface UsageRepository {
  /**
   * Writes the usage row. With `reservationId`, deletes that reservation in the SAME transaction, so the request moves
   * from "in flight" to "recorded" atomically: never counted twice, never missing.
   */
  record(ctx: TenantCtx, entry: UsageEntry, reservationId?: string): Promise<void>;
  /**
   * Atomically checks today's usage rows plus unexpired reservations against both limits and, if both allow it,
   * inserts a reservation. Serialised per company across ALL API instances (PostgreSQL advisory lock).
   */
  reserve(ctx: TenantCtx, request: ReservationRequest): Promise<ReservationResult>;
  /** Idempotent: deletes the reservation if it still exists. */
  release(ctx: TenantCtx, reservationId: string): Promise<void>;
  /** Unexpired reservations in the company (requests currently waiting for the provider). */
  activeReservations(ctx: TenantCtx, now: Date): Promise<number>;
  /** Rows of `requestType` since `since`, for one user or (userId omitted) the whole company. */
  count(ctx: TenantCtx, filter: { since: Date; requestType: string; userId?: string }): Promise<number>;
  totals(ctx: TenantCtx, filter: { since: Date; userId?: string }): Promise<UsageTotalsRow[]>;
}

export type FeedbackRating = 'HELPFUL' | 'NOT_HELPFUL';

export interface FeedbackRow {
  messageId: string;
  rating: FeedbackRating;
  comment: string | null;
  updatedAt: Date;
}

/** An ASSISTANT message that belongs to a conversation owned by `userId` (feedback target). */
export interface OwnedAnswerRow {
  id: string;
  conversationId: string;
}

export interface FeedbackRepository {
  /**
   * The message `messageId` if it is an ASSISTANT message in a conversation owned by `userId` (in the tenant), else
   * null. The single ownership gate for feedback: other users' messages, USER turns and other companies' ids all
   * resolve to null.
   */
  findOwnedAnswer(ctx: TenantCtx, userId: string, messageId: string): Promise<OwnedAnswerRow | null>;
  /** Creates or replaces the caller's rating of the message (one row per message and user). */
  upsert(ctx: TenantCtx, input: { userId: string; messageId: string; rating: FeedbackRating; comment: string | null; at: Date }): Promise<FeedbackRow>;
  /** True when a rating was removed. */
  delete(ctx: TenantCtx, userId: string, messageId: string): Promise<boolean>;
  /** The caller's ratings for these messages. */
  listFor(ctx: TenantCtx, userId: string, messageIds: readonly string[]): Promise<FeedbackRow[]>;
}

export interface NoticeRepository {
  /** When `userId` acknowledged notice `version`, or null. */
  find(ctx: TenantCtx, userId: string, version: string): Promise<Date | null>;
  /** Idempotent: an existing acknowledgement is kept (and returned) unchanged. The table is append-only. */
  acknowledge(ctx: TenantCtx, userId: string, version: string, at: Date): Promise<Date>;
}

export interface AiRepositories {
  conversations: ConversationRepository;
  messages: MessageRepository;
  usage: UsageRepository;
  feedback: FeedbackRepository;
  notice: NoticeRepository;
}

const CONVERSATION_SELECT = { id: true, userId: true, title: true, createdAt: true, updatedAt: true } as const;
const MESSAGE_SELECT = { id: true, conversationId: true, role: true, content: true, model: true, createdAt: true, metadata: true } as const;
/** Newest first; on a shared timestamp the answer sorts before its question, so reversing yields question-then-answer. */
const MESSAGE_ORDER_DESC = [{ createdAt: 'desc' }, { role: 'desc' }] as const;

export function createConversationRepository(run: TenantRunner): ConversationRepository {
  return {
    list: (ctx, userId, { skip, take }) =>
      run(ctx, async (db) => {
        const where = { userId };
        const [rows, total] = await Promise.all([
          db.aiConversation.findMany({ where, select: CONVERSATION_SELECT, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], skip, take }),
          db.aiConversation.count({ where }),
        ]);
        return { rows: rows as ConversationRow[], total: total as number };
      }),
    find: (ctx, userId, id) =>
      run(ctx, async (db) => (await db.aiConversation.findFirst({ where: { id, userId }, select: CONVERSATION_SELECT })) as ConversationRow | null),
    delete: (ctx, userId, id) =>
      run(ctx, async (db) => ((await db.aiConversation.deleteMany({ where: { id, userId } })) as { count: number }).count > 0),
    listExpired: (ctx, before, limit) =>
      run(ctx, async (db) =>
        ((await db.aiConversation.findMany({ where: { updatedAt: { lt: before } }, select: { id: true }, orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }], take: limit })) as { id: string }[]).map((r) => r.id),
      ),
    // `updatedAt < before` is re-checked: a conversation continued after it was listed is kept.
    deleteExpired: (ctx, ids, before) =>
      ids.length === 0
        ? Promise.resolve(0)
        : run(ctx, async (db) => ((await db.aiConversation.deleteMany({ where: { id: { in: [...ids] }, updatedAt: { lt: before } } })) as { count: number }).count),
  };
}

export function createMessageRepository(run: TenantRunner): MessageRepository {
  return {
    listRecent: (ctx, conversationId, limit) =>
      run(ctx, async (db) => {
        const rows = (await db.aiMessage.findMany({ where: { conversationId }, select: MESSAGE_SELECT, orderBy: MESSAGE_ORDER_DESC, take: limit })) as MessageRow[];
        return rows.reverse();
      }),
    appendExchange: (ctx, input) =>
      run(ctx, async (db) => {
        let conversation: ConversationRow | null;
        if (input.conversationId) {
          // Re-checked inside the write transaction: the conversation may have been deleted while the model answered.
          conversation = (await db.aiConversation.findFirst({ where: { id: input.conversationId, userId: input.userId }, select: CONVERSATION_SELECT })) as ConversationRow | null;
          if (!conversation) throw new NotFoundError('Conversation not found');
          conversation = (await db.aiConversation.update({ where: { id: conversation.id }, data: { updatedAt: input.assistant.createdAt }, select: CONVERSATION_SELECT })) as ConversationRow;
        } else {
          conversation = (await db.aiConversation.create({
            data: { userId: input.userId, title: input.title, createdAt: input.user.createdAt, updatedAt: input.assistant.createdAt },
            select: CONVERSATION_SELECT,
          })) as ConversationRow;
        }
        const userMessage = (await db.aiMessage.create({
          data: { conversationId: conversation.id, role: 'USER', content: input.user.content, createdAt: input.user.createdAt },
          select: MESSAGE_SELECT,
        })) as MessageRow;
        const assistantMessage = (await db.aiMessage.create({
          data: {
            conversationId: conversation.id,
            role: 'ASSISTANT',
            content: input.assistant.content,
            model: input.assistant.model,
            ...(input.assistant.tokenUsage ? { tokenUsage: input.assistant.tokenUsage } : {}),
            ...(input.assistant.metadata ? { metadata: input.assistant.metadata } : {}),
            createdAt: input.assistant.createdAt,
          },
          select: MESSAGE_SELECT,
        })) as MessageRow;
        return { conversation, userMessage, assistantMessage };
      }),
  };
}

/** Advisory-lock key namespace for daily-allowance reservations (one lock per company). */
export const QUOTA_LOCK_NAMESPACE = 'gsc-ai-quota:';

export function createUsageRepository(run: TenantRunner): UsageRepository {
  return {
    record: (ctx, entry, reservationId) =>
      run(ctx, async (db, tx) => {
        // Same per-company lock as reserve(): reserve() counts usage rows and live reservations in two statements, so
        // a record() committing between them would make this request count zero times. Holding the lock here means a
        // concurrent reserve() sees either the reservation or the usage row, never neither.
        if (reservationId) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${QUOTA_LOCK_NAMESPACE + ctx.companyId}, 0))`;
        await db.aiUsageLog.create({ data: { ...entry } });
        if (reservationId) await db.aiUsageReservation.deleteMany({ where: { id: reservationId } });
      }),
    reserve: (ctx, r) =>
      run(ctx, async (db, tx) => {
        // Serialises reservations of THIS company across every API instance and connection until the transaction
        // ends. Other companies are not blocked. $executeRaw because the function returns void.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${QUOTA_LOCK_NAMESPACE + ctx.companyId}, 0))`;
        // Crash recovery: reservations of requests whose process died stop counting at expiresAt and are removed here.
        await db.aiUsageReservation.deleteMany({ where: { expiresAt: { lte: r.now } } });
        const live = { requestType: r.requestType, expiresAt: { gt: r.now } };
        const used = { requestType: r.requestType, createdAt: { gte: r.since } };
        const [mineUsed, mineLive, companyUsed, companyLive] = (await Promise.all([
          db.aiUsageLog.count({ where: { ...used, userId: r.userId } }),
          db.aiUsageReservation.count({ where: { ...live, userId: r.userId } }),
          db.aiUsageLog.count({ where: used }),
          db.aiUsageReservation.count({ where: live }),
        ])) as number[];
        if (mineUsed! + mineLive! >= r.userLimit) return { ok: false, scope: 'user' } as const;
        if (companyUsed! + companyLive! >= r.companyLimit) return { ok: false, scope: 'company' } as const;
        const row = (await db.aiUsageReservation.create({
          data: { userId: r.userId, requestType: r.requestType, createdAt: r.now, expiresAt: r.expiresAt },
          select: { id: true },
        })) as { id: string };
        return { ok: true, id: row.id } as const;
      }),
    release: (ctx, reservationId) =>
      run(ctx, async (db) => {
        await db.aiUsageReservation.deleteMany({ where: { id: reservationId } });
      }),
    activeReservations: (ctx, now) =>
      run(ctx, async (db) => (await db.aiUsageReservation.count({ where: { expiresAt: { gt: now } } })) as number),
    count: (ctx, { since, requestType, userId }) =>
      run(ctx, async (db) => (await db.aiUsageLog.count({ where: { requestType, createdAt: { gte: since }, ...(userId ? { userId } : {}) } })) as number),
    totals: (ctx, { since, userId }) =>
      run(ctx, async (db) => {
        const groups = (await db.aiUsageLog.groupBy({
          by: ['status'],
          where: { createdAt: { gte: since }, ...(userId ? { userId } : {}) },
          _count: { _all: true },
          _sum: { inputTokens: true, outputTokens: true, latencyMs: true },
        })) as any[];
        return groups.map((g) => ({
          status: g.status as UsageStatus,
          count: g._count?._all ?? 0,
          inputTokens: g._sum?.inputTokens ?? 0,
          outputTokens: g._sum?.outputTokens ?? 0,
          latencyMs: g._sum?.latencyMs ?? 0,
        }));
      }),
  };
}

const FEEDBACK_SELECT = { messageId: true, rating: true, comment: true, updatedAt: true } as const;
const isUniqueViolation = (e: unknown) => (e as { code?: string } | null)?.code === 'P2002';

export function createFeedbackRepository(run: TenantRunner): FeedbackRepository {
  return {
    findOwnedAnswer: (ctx, userId, messageId) =>
      run(ctx, async (db) => {
        // Two scoped lookups instead of a relation filter: the message (tenant-scoped), then its conversation
        // filtered by the caller's userId. Either miss is the same null, so ids leak nothing.
        const message = (await db.aiMessage.findFirst({ where: { id: messageId, role: 'ASSISTANT' }, select: { id: true, conversationId: true } })) as OwnedAnswerRow | null;
        if (!message) return null;
        const conversation = await db.aiConversation.findFirst({ where: { id: message.conversationId, userId }, select: { id: true } });
        return conversation ? message : null;
      }),
    upsert: (ctx, { userId, messageId, rating, comment, at }) => {
      const write = () =>
        run(ctx, async (db) => {
          const existing = (await db.aiFeedback.findFirst({ where: { messageId, userId }, select: { id: true } })) as { id: string } | null;
          if (existing) {
            return (await db.aiFeedback.update({ where: { id: existing.id }, data: { rating, comment, updatedAt: at }, select: FEEDBACK_SELECT })) as FeedbackRow;
          }
          return (await db.aiFeedback.create({ data: { userId, messageId, rating, comment, createdAt: at, updatedAt: at }, select: FEEDBACK_SELECT })) as FeedbackRow;
        });
      // Two concurrent first submissions: the unique index lets one create win; the other retries as an update.
      return write().catch((e: unknown) => (isUniqueViolation(e) ? write() : Promise.reject(e)));
    },
    delete: (ctx, userId, messageId) =>
      run(ctx, async (db) => ((await db.aiFeedback.deleteMany({ where: { messageId, userId } })) as { count: number }).count > 0),
    listFor: (ctx, userId, messageIds) =>
      messageIds.length === 0
        ? Promise.resolve([])
        : run(ctx, async (db) => (await db.aiFeedback.findMany({ where: { userId, messageId: { in: [...messageIds] } }, select: FEEDBACK_SELECT })) as FeedbackRow[]),
  };
}

export function createNoticeRepository(run: TenantRunner): NoticeRepository {
  const find = (ctx: TenantCtx, userId: string, version: string) =>
    run(ctx, async (db) => {
      const row = (await db.aiNoticeAcknowledgement.findFirst({ where: { userId, noticeVersion: version }, select: { acknowledgedAt: true } })) as { acknowledgedAt: Date } | null;
      return row?.acknowledgedAt ?? null;
    });
  return {
    find,
    acknowledge: async (ctx, userId, version, at) => {
      const existing = await find(ctx, userId, version);
      if (existing) return existing;
      try {
        return await run(ctx, async (db) => ((await db.aiNoticeAcknowledgement.create({ data: { userId, noticeVersion: version, acknowledgedAt: at }, select: { acknowledgedAt: true } })) as { acknowledgedAt: Date }).acknowledgedAt);
      } catch (e) {
        // A concurrent acknowledgement won the unique index: return the stored one.
        if (isUniqueViolation(e)) return (await find(ctx, userId, version)) ?? at;
        throw e;
      }
    },
  };
}

export function createAiRepositories(run: TenantRunner): AiRepositories {
  return {
    conversations: createConversationRepository(run),
    messages: createMessageRepository(run),
    usage: createUsageRepository(run),
    feedback: createFeedbackRepository(run),
    notice: createNoticeRepository(run),
  };
}
