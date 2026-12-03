import { describe, expect, it, vi } from 'vitest';
import { createInMemoryAiStore } from '../testing/in-memory-ai-store';
import { purgeExpiredConversations, retentionCutoff } from './ai-retention';

const NOW = new Date('2026-12-03T00:00:00.000Z');
const day = 86_400_000;
const log = { info: vi.fn(), error: vi.fn() };

async function seed() {
  const store = createInMemoryAiStore(() => NOW);
  const add = async (companyId: string, userId: string, ageDays: number) => {
    const at = new Date(NOW.getTime() - ageDays * day);
    const saved = await store.repos.messages.appendExchange(
      { companyId },
      { userId, title: `${companyId}-${userId}-${ageDays}`, user: { content: 'q', createdAt: at }, assistant: { content: 'a', createdAt: new Date(at.getTime() + 1), model: 'm', tokenUsage: null } },
    );
    await store.repos.feedback.upsert({ companyId }, { userId, messageId: saved.assistantMessage.id, rating: 'HELPFUL', comment: null, at });
    await store.repos.usage.record({ companyId }, { userId, model: 'm', requestType: 'chat', inputTokens: 1, outputTokens: 1, status: 'SUCCESS', latencyMs: 1 });
    return saved.conversation.id;
  };
  const ids = {
    oldA1: await add('A', 'u1', 120),
    oldA2: await add('A', 'u2', 91),
    freshA: await add('A', 'u1', 10),
    oldB: await add('B', 'u3', 200),
  };
  store.acknowledge('A', 'u1', '2026-12-03+groq.r90');
  return { store, ids };
}

describe('AI conversation retention', () => {
  it('computes the cut-off from the retention period', () => {
    expect(retentionCutoff(NOW, 90).toISOString()).toBe('2026-09-04T00:00:00.000Z');
  });

  it('dry run counts what is due in one company and deletes nothing', async () => {
    const { store } = await seed();
    const r = await purgeExpiredConversations({ companyId: 'A', conversations: store.repos.conversations, retentionDays: 90, now: NOW, dryRun: true, limit: 100, log });
    expect(r).toMatchObject({ companyId: 'A', dryRun: true, due: 2, purged: 0, failed: 0 });
    expect(store.conversations).toHaveLength(4);
  });

  it("execute deletes only that company's expired conversations (any user), with messages and feedback; keeps usage and acknowledgements", async () => {
    const { store, ids } = await seed();
    const r = await purgeExpiredConversations({ companyId: 'A', conversations: store.repos.conversations, retentionDays: 90, now: NOW, dryRun: false, limit: 100, log });
    expect(r).toMatchObject({ due: 2, purged: 2, failed: 0 });
    expect(store.conversations.map((c) => c.id).sort()).toEqual([ids.freshA, ids.oldB].sort());
    expect(store.messages.every((m) => m.conversationId === ids.freshA || m.conversationId === ids.oldB)).toBe(true);
    expect(store.feedback).toHaveLength(2);
    expect(store.usage).toHaveLength(4);
    expect(store.acks).toHaveLength(1);
    // Idempotent: nothing left to do.
    expect(await purgeExpiredConversations({ companyId: 'A', conversations: store.repos.conversations, retentionDays: 90, now: NOW, dryRun: false, limit: 100, log })).toMatchObject({ due: 0, purged: 0 });
  });

  it('is bounded by the limit, oldest first, and never logs conversation ids', async () => {
    const { store, ids } = await seed();
    log.info.mockClear();
    const r = await purgeExpiredConversations({ companyId: 'A', conversations: store.repos.conversations, retentionDays: 90, now: NOW, dryRun: false, limit: 1, log });
    expect(r).toMatchObject({ due: 1, purged: 1 });
    expect(store.conversations.some((c) => c.id === ids.oldA1)).toBe(false);
    expect(store.conversations.some((c) => c.id === ids.oldA2)).toBe(true);
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(ids.oldA1);
  });

  it('keeps a conversation that was continued after it was listed', async () => {
    const { store, ids } = await seed();
    const before = retentionCutoff(NOW, 90);
    const listed = await store.repos.conversations.listExpired({ companyId: 'A' }, before, 100);
    store.conversations.find((c) => c.id === ids.oldA1)!.updatedAt = NOW;
    expect(await store.repos.conversations.deleteExpired({ companyId: 'A' }, listed, before)).toBe(1);
    expect(store.conversations.some((c) => c.id === ids.oldA1)).toBe(true);
  });

  it('refuses a non-positive retention period', async () => {
    const { store } = await seed();
    await expect(purgeExpiredConversations({ companyId: 'A', conversations: store.repos.conversations, retentionDays: 0, now: NOW, dryRun: true, limit: 10, log })).rejects.toThrow(/positive/);
  });
});
