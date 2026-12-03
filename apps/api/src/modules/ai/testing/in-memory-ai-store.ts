import { randomUUID } from 'node:crypto';
import { NotFoundError } from '../../../shared/errors';
import { AiProviderError, type AiProviderErrorKind } from '../ai.errors';
import type { AiCompletion, AiCompletionRequest, AiProvider } from '../providers/ai-provider';
import type { AiRepositories, ConversationRow, FeedbackRow, MessageRow, UsageEntry } from '../repositories/ai.repositories';

/**
 * Unit-test doubles ONLY. The in-memory store follows the same contract as the Prisma repositories, including the
 * company and user filters, so authorisation and isolation logic in the service can be tested without a database.
 * The real repositories, RLS and foreign keys are covered by ai.integration.test.ts against PostgreSQL.
 */

type StoredConversation = ConversationRow & { companyId: string };
type StoredMessage = MessageRow & { companyId: string; tokenUsage: unknown };
type StoredUsage = UsageEntry & { companyId: string; createdAt: Date };
type StoredFeedback = FeedbackRow & { companyId: string; userId: string };
type StoredAck = { companyId: string; userId: string; version: string; at: Date };

export function createInMemoryAiStore(now: () => Date = () => new Date()) {
  const conversations: StoredConversation[] = [];
  const messages: StoredMessage[] = [];
  const usage: StoredUsage[] = [];
  const feedback: StoredFeedback[] = [];
  const acks: StoredAck[] = [];
  /** Live allowance reservations. Check-and-insert runs without an await, so it is atomic in one JS process. */
  const reservations: { id: string; companyId: string; userId: string; requestType: string; expiresAt: Date }[] = [];
  const fb = ({ companyId: _c, userId: _u, ...rest }: StoredFeedback): FeedbackRow => ({ ...rest });
  const strip = <T extends { companyId: string }>({ companyId: _c, ...rest }: T) => rest;
  const msg = ({ companyId: _c, tokenUsage: _t, ...rest }: StoredMessage): MessageRow => rest;
  const order = (a: MessageRow, b: MessageRow) => a.createdAt.getTime() - b.createdAt.getTime() || (a.role === b.role ? 0 : a.role === 'USER' ? -1 : 1);

  const removeReservation = (companyId: string, id: string) => {
    const i = reservations.findIndex((x) => x.companyId === companyId && x.id === id);
    if (i >= 0) reservations.splice(i, 1);
  };

  const repos: AiRepositories = {
    conversations: {
      async list(ctx, userId, { skip, take }) {
        const mine = conversations
          .filter((c) => c.companyId === ctx.companyId && c.userId === userId)
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || a.id.localeCompare(b.id));
        return { rows: mine.slice(skip, skip + take).map(strip), total: mine.length };
      },
      async find(ctx, userId, id) {
        const c = conversations.find((x) => x.companyId === ctx.companyId && x.userId === userId && x.id === id);
        return c ? strip(c) : null;
      },
      async delete(ctx, userId, id) {
        const i = conversations.findIndex((x) => x.companyId === ctx.companyId && x.userId === userId && x.id === id);
        if (i < 0) return false;
        conversations.splice(i, 1);
        for (let j = messages.length - 1; j >= 0; j--) {
          const m = messages[j]!;
          if (m.companyId !== ctx.companyId || m.conversationId !== id) continue;
          for (let k = feedback.length - 1; k >= 0; k--) if (feedback[k]!.companyId === ctx.companyId && feedback[k]!.messageId === m.id) feedback.splice(k, 1);
          messages.splice(j, 1);
        }
        return true;
      },
      async listExpired(ctx, before, limit) {
        return conversations
          .filter((c) => c.companyId === ctx.companyId && c.updatedAt < before)
          .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime() || a.id.localeCompare(b.id))
          .slice(0, limit)
          .map((c) => c.id);
      },
      async deleteExpired(ctx, ids, before) {
        let n = 0;
        for (const id of ids) {
          const c = conversations.find((x) => x.companyId === ctx.companyId && x.id === id && x.updatedAt < before);
          if (c && (await repos.conversations.delete(ctx, c.userId, id))) n += 1;
        }
        return n;
      },
    },
    messages: {
      async listRecent(ctx, conversationId, limit) {
        return messages
          .filter((m) => m.companyId === ctx.companyId && m.conversationId === conversationId)
          .sort(order)
          .slice(-limit)
          .map(msg);
      },
      async appendExchange(ctx, input) {
        let conv: StoredConversation | undefined;
        if (input.conversationId) {
          conv = conversations.find((x) => x.companyId === ctx.companyId && x.userId === input.userId && x.id === input.conversationId);
          if (!conv) throw new NotFoundError('Conversation not found');
          conv.updatedAt = input.assistant.createdAt;
        } else {
          conv = { id: randomUUID(), companyId: ctx.companyId, userId: input.userId, title: input.title, createdAt: input.user.createdAt, updatedAt: input.assistant.createdAt };
          conversations.push(conv);
        }
        const u: StoredMessage = { id: randomUUID(), companyId: ctx.companyId, conversationId: conv.id, role: 'USER', content: input.user.content, model: null, tokenUsage: null, createdAt: input.user.createdAt };
        const a: StoredMessage = {
          id: randomUUID(),
          companyId: ctx.companyId,
          conversationId: conv.id,
          role: 'ASSISTANT',
          content: input.assistant.content,
          model: input.assistant.model,
          tokenUsage: input.assistant.tokenUsage,
          metadata: input.assistant.metadata ?? null,
          createdAt: input.assistant.createdAt,
        };
        messages.push(u, a);
        return { conversation: strip(conv), userMessage: msg(u), assistantMessage: msg(a) };
      },
    },
    usage: {
      async record(ctx, entry, reservationId) {
        usage.push({ ...entry, companyId: ctx.companyId, createdAt: now() });
        if (reservationId) removeReservation(ctx.companyId, reservationId);
      },
      async reserve(ctx, r) {
        for (let i = reservations.length - 1; i >= 0; i--) if (reservations[i]!.companyId === ctx.companyId && reservations[i]!.expiresAt <= r.now) reservations.splice(i, 1);
        const used = (u: StoredUsage) => u.companyId === ctx.companyId && u.requestType === r.requestType && u.createdAt >= r.since;
        const live = reservations.filter((x) => x.companyId === ctx.companyId && x.requestType === r.requestType && x.expiresAt > r.now);
        if (usage.filter((u) => used(u) && u.userId === r.userId).length + live.filter((x) => x.userId === r.userId).length >= r.userLimit) return { ok: false, scope: 'user' };
        if (usage.filter(used).length + live.length >= r.companyLimit) return { ok: false, scope: 'company' };
        const id = randomUUID();
        reservations.push({ id, companyId: ctx.companyId, userId: r.userId, requestType: r.requestType, expiresAt: r.expiresAt });
        return { ok: true, id };
      },
      async release(ctx, reservationId) {
        removeReservation(ctx.companyId, reservationId);
      },
      async activeReservations(ctx, at) {
        return reservations.filter((x) => x.companyId === ctx.companyId && x.expiresAt > at).length;
      },
      async count(ctx, { since, requestType, userId }) {
        return usage.filter((u) => u.companyId === ctx.companyId && u.requestType === requestType && u.createdAt >= since && (!userId || u.userId === userId)).length;
      },
      async totals(ctx, { since, userId }) {
        const groups = new Map<string, { status: UsageEntry['status']; count: number; inputTokens: number; outputTokens: number; latencyMs: number }>();
        for (const u of usage) {
          if (u.companyId !== ctx.companyId || u.createdAt < since || (userId && u.userId !== userId)) continue;
          const g = groups.get(u.status) ?? { status: u.status, count: 0, inputTokens: 0, outputTokens: 0, latencyMs: 0 };
          g.count += 1;
          g.latencyMs += u.latencyMs;
          g.inputTokens += u.inputTokens;
          g.outputTokens += u.outputTokens;
          groups.set(u.status, g);
        }
        return [...groups.values()];
      },
    },
    feedback: {
      async findOwnedAnswer(ctx, userId, messageId) {
        const m = messages.find((x) => x.companyId === ctx.companyId && x.id === messageId && x.role === 'ASSISTANT');
        if (!m) return null;
        const owned = conversations.some((c) => c.companyId === ctx.companyId && c.id === m.conversationId && c.userId === userId);
        return owned ? { id: m.id, conversationId: m.conversationId } : null;
      },
      async upsert(ctx, { userId, messageId, rating, comment, at }) {
        let row = feedback.find((f) => f.companyId === ctx.companyId && f.userId === userId && f.messageId === messageId);
        if (row) Object.assign(row, { rating, comment, updatedAt: at });
        else feedback.push((row = { companyId: ctx.companyId, userId, messageId, rating, comment, updatedAt: at }));
        return fb(row);
      },
      async delete(ctx, userId, messageId) {
        const i = feedback.findIndex((f) => f.companyId === ctx.companyId && f.userId === userId && f.messageId === messageId);
        if (i < 0) return false;
        feedback.splice(i, 1);
        return true;
      },
      async listFor(ctx, userId, messageIds) {
        return feedback.filter((f) => f.companyId === ctx.companyId && f.userId === userId && messageIds.includes(f.messageId)).map(fb);
      },
    },
    notice: {
      async find(ctx, userId, version) {
        return acks.find((a) => a.companyId === ctx.companyId && a.userId === userId && a.version === version)?.at ?? null;
      },
      async acknowledge(ctx, userId, version, at) {
        const existing = acks.find((a) => a.companyId === ctx.companyId && a.userId === userId && a.version === version);
        if (existing) return existing.at;
        acks.push({ companyId: ctx.companyId, userId, version, at });
        return at;
      },
    },
  };
  /** Test setup: record an acknowledgement directly (as if the user had accepted the notice earlier). */
  const acknowledge = (companyId: string, userId: string, version: string, at = now()) => {
    acks.push({ companyId, userId, version, at });
  };
  return { repos, conversations, messages, usage, feedback, acks, acknowledge, reservations };
}

/** Scripted provider: each call takes the next step (an answer or a failure kind); records every request. */
export function createFakeProvider(steps: (string | AiProviderErrorKind | Partial<AiCompletion>)[] = []) {
  const calls: Omit<AiCompletionRequest, 'signal'>[] = [];
  const failures = new Set<string>(['auth', 'rate_limited', 'timeout', 'unavailable', 'bad_request', 'bad_response', 'cancelled']);
  const provider: AiProvider & { calls: Omit<AiCompletionRequest, 'signal'>[]; queue: typeof steps; hold: (() => void)[] | null } = {
    name: 'fake',
    model: 'fake-model',
    calls,
    queue: [...steps],
    /** Set to [] to hold every call until a test calls the stored resolvers. */
    hold: null,
    async complete(request) {
      const { signal, ...rest } = request;
      calls.push(structuredClone(rest));
      // Optional gate: tests can hold answers until they release them (concurrency and cancellation tests).
      if (provider.hold) {
        await new Promise<void>((resolve, reject) => {
          provider.hold!.push(resolve);
          signal?.addEventListener('abort', () => reject(new AiProviderError('cancelled', 'fake cancelled')), { once: true });
        });
      }
      if (signal?.aborted) throw new AiProviderError('cancelled', 'fake cancelled');
      const step = provider.queue.length ? provider.queue.shift()! : 'Default fake answer.';
      if (typeof step === 'string' && failures.has(step)) {
        throw new AiProviderError(step as AiProviderErrorKind, `fake ${step}`, step === 'rate_limited' ? { status: 429, retryAfterSeconds: 7 } : {});
      }
      const base: AiCompletion = { content: 'Default fake answer.', toolCalls: [], model: 'fake-model', usage: { inputTokens: 11, outputTokens: 7 }, finishReason: 'stop' };
      return typeof step === 'string' ? { ...base, content: step } : { ...base, ...step };
    },
  };
  return provider;
}
