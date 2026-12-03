/* eslint-disable @typescript-eslint/no-explicit-any -- supertest bodies are untyped JSON */
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  aiChatResponseSchema,
  aiNoticeVersion,
  aiConversationDetailResponseSchema,
  aiConversationListResponseSchema,
  aiFeedbackResponseSchema,
  aiNoticeResponseSchema,
  aiUsageResponseSchema,
} from '@gsc/contracts';
import { Harness, id } from '../../test/integration/api-harness';
import { connect, TEST_DB, testUrl } from '../../test/integration/helpers';
import type { ConversationRepository } from './repositories/ai.repositories';
import { createFakeProvider } from './testing/in-memory-ai-store';

/**
 * AI foundation against REAL PostgreSQL (scratch database): real session login + CSRF, the real tenant runner and
 * repositories, row-level security, composite foreign keys and ON DELETE CASCADE. Only the model provider is faked.
 */

/** Effective notice version for this suite's configuration (provider groq from env, no retention period). */
const NOTICE = aiNoticeVersion({ processorKey: 'groq', retentionDays: null });

const A = id();
const B = id();
let admin: pg.Client;
let disconnect: () => Promise<void>;
let h: Harness;
const provider = createFakeProvider();
let makeApp: (config?: Record<string, unknown>) => any;
let conversationsRepo: ConversationRepository;

beforeAll(async () => {
  admin = await connect('TEST_DIRECT_URL');
  process.env.DATABASE_URL = testUrl('TEST_DATABASE_URL');
  const { createApp } = await import('../../app');
  const { DevAuthProvider } = await import('../../integrations/central-auth/dev.provider');
  const { getPrisma, disconnectDatabase } = await import('../../database/client');
  disconnect = disconnectDatabase;
  const db = (await getPrisma().$queryRawUnsafe('select current_database() as db')) as { db: string }[];
  expect(db[0]?.db).toBe(TEST_DB);
  const { createTenantRunner } = await import('../../database/tenant');
  const { createConversationRepository } = await import('./repositories/ai.repositories');
  conversationsRepo = createConversationRepository(createTenantRunner(getPrisma()));
  makeApp = (config = {}) =>
    createApp({ authProvider: new DevAuthProvider(A), aiProvider: provider, aiConfig: { enabled: true, dailyUserLimit: 100, dailyCompanyLimit: 1000, ratePerMinute: 1000, ...config } });
  h = new Harness(admin, A, B);
  h.app = makeApp();
});
afterAll(async () => {
  await disconnect?.();
  await admin?.end();
});

beforeEach(async () => {
  h.app = makeApp();
  provider.queue.length = 0;
  provider.calls.length = 0;
  await h.reset();
  await h.seedPerson(A, 'sa', 'SUPER_ADMIN');
  await h.seedPerson(A, 'hr', 'HR_ADMIN', 'sa');
  await h.seedPerson(A, 'mgr', 'MANAGER', 'sa');
  await h.seedPerson(A, 'emp', 'EMPLOYEE', 'mgr');
  await h.seedPerson(A, 'emp2', 'EMPLOYEE', 'mgr');
  await h.seedPerson(B, 'hrb', 'HR_ADMIN');
  for (const who of ['sa', 'hr', 'mgr', 'emp', 'emp2', 'hrb']) await h.login(who);
  // Everyone accepts the privacy notice through the real endpoint (the gate itself is tested below with 'fresh').
  for (const who of ['sa', 'hr', 'mgr', 'emp', 'emp2', 'hrb']) expect((await h.api(who, 'post', '/ai/notice', { version: NOTICE })).status, who).toBe(200);
  await h.seedPerson(A, 'fresh', 'EMPLOYEE', 'mgr');
  await h.login('fresh');
});

const chat = async (who: string, message: string, conversationId?: string) => {
  const res = await h.api(who, 'post', '/ai/chat', conversationId ? { message, conversationId } : { message });
  expect(res.status, `${who}: ${JSON.stringify(res.body)}`).toBe(200);
  return aiChatResponseSchema.parse(res.body).data;
};
const rows = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

describe('chat persistence (real database)', () => {
  it('creates a company-owned, user-owned conversation with both turns and a usage row', async () => {
    provider.queue.push({ content: 'An answer.', usage: { inputTokens: 120, outputTokens: 30 }, model: 'openai/gpt-oss-20b' });
    const out = await chat('emp', 'How do I apply for leave?');

    const [conv] = await rows(`SELECT "companyId","userId",title FROM hr.ai_conversations WHERE id=$1`, [out.conversationId]);
    expect(conv).toEqual({ companyId: A, userId: h.people.emp!.user, title: 'How do I apply for leave?' });
    const msgs = await rows(`SELECT "companyId",role,content,model,"tokenUsage" FROM hr.ai_messages WHERE "conversationId"=$1 ORDER BY "createdAt"`, [out.conversationId]);
    expect(msgs).toEqual([
      { companyId: A, role: 'USER', content: 'How do I apply for leave?', model: null, tokenUsage: null },
      { companyId: A, role: 'ASSISTANT', content: 'An answer.', model: 'openai/gpt-oss-20b', tokenUsage: { inputTokens: 120, outputTokens: 30 } },
    ]);
    const usage = await rows(`SELECT "companyId","userId",model,"requestType","inputTokens","outputTokens",status FROM hr.ai_usage_logs`);
    expect(usage).toEqual([{ companyId: A, userId: h.people.emp!.user, model: 'openai/gpt-oss-20b', requestType: 'chat', inputTokens: 120, outputTokens: 30, status: 'SUCCESS' }]);
    // usage rows hold no conversation content
    expect(JSON.stringify(usage)).not.toContain('leave');
  });

  it('continues a conversation with its history and returns it in order', async () => {
    const first = await chat('mgr', 'first');
    provider.queue.push('second answer');
    await chat('mgr', 'second', first.conversationId);
    expect(provider.calls[1]!.messages.map((m) => m.content).slice(1)).toEqual(['first', 'Default fake answer.', 'second']);
    const detail = aiConversationDetailResponseSchema.parse((await h.api('mgr', 'get', `/ai/conversations/${first.conversationId}`)).body).data;
    expect(detail.messages.map((m) => `${m.role}:${m.content}`)).toEqual(['USER:first', 'ASSISTANT:Default fake answer.', 'USER:second', 'ASSISTANT:second answer']);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_conversations`))[0].n).toBe(1);
  });

  it('a provider failure writes only a usage row (no conversation, no message)', async () => {
    provider.queue.push('timeout');
    const res = await h.api('emp', 'post', '/ai/chat', { message: 'slow' });
    expect([res.status, res.body.error.code]).toEqual([504, 'AI_TIMEOUT']);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_conversations`))[0].n).toBe(0);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_messages`))[0].n).toBe(0);
    expect(await rows(`SELECT status,"inputTokens" FROM hr.ai_usage_logs`)).toEqual([{ status: 'TIMEOUT', inputTokens: 0 }]);
  });
});

describe('authentication, membership and CSRF', () => {
  it('rejects a write without the CSRF token', async () => {
    const res = await (h.raw('emp', 'get', '/ai/conversations') as any); // GET is fine
    expect(res.status).toBe(200);
    const noCsrf = await (await import('supertest')).default(h.app).post('/api/v1/ai/chat').set('cookie', h.sessions.emp!.cookie).send({ message: 'hi' });
    expect(noCsrf.status).toBe(403);
    expect(provider.calls).toHaveLength(0);
  });

  it('rejects a suspended membership with 403', async () => {
    await admin.query(`UPDATE hr.company_memberships SET status='SUSPENDED' WHERE "userId"=$1`, [h.people.emp!.user]);
    expect((await h.api('emp', 'post', '/ai/chat', { message: 'hi' })).status).toBe(403);
    expect((await h.api('emp', 'get', '/ai/conversations')).status).toBe(403);
    expect(provider.calls).toHaveLength(0);
  });

  it('rejects a deactivated user with 401/403', async () => {
    await admin.query(`UPDATE hr.users SET status='DISABLED' WHERE id=$1`, [h.people.emp!.user]);
    expect([401, 403]).toContain((await h.api('emp', 'get', '/ai/conversations')).status);
  });
});

describe('tenant isolation and conversation ownership (real database)', () => {
  it("another user of the same company, an admin, and another company's admin all get 404", async () => {
    const mine = await chat('emp', 'private question');
    const theirs = await chat('hrb', 'company B question');
    provider.calls.length = 0;

    for (const who of ['emp2', 'mgr', 'hr', 'sa']) {
      expect((await h.api(who, 'get', `/ai/conversations/${mine.conversationId}`)).status, `${who} read`).toBe(404);
      expect((await h.api(who, 'post', '/ai/chat', { message: 'hijack', conversationId: mine.conversationId })).status, `${who} continue`).toBe(404);
      expect((await h.api(who, 'delete', `/ai/conversations/${mine.conversationId}`)).status, `${who} delete`).toBe(404);
    }
    expect((await h.api('hrb', 'get', `/ai/conversations/${mine.conversationId}`)).status).toBe(404);
    expect((await h.api('emp', 'get', `/ai/conversations/${theirs.conversationId}`)).status).toBe(404);
    expect((await h.api('emp', 'post', '/ai/chat', { message: 'cross', conversationId: theirs.conversationId })).status).toBe(404);
    expect(provider.calls).toHaveLength(0);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_messages WHERE content IN ('hijack','cross')`))[0].n).toBe(0);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_conversations`))[0].n).toBe(2); // nothing deleted
  });

  it('lists only the caller’s own conversations', async () => {
    const a1 = await chat('emp', 'one');
    const a2 = await chat('emp', 'two');
    await chat('emp2', 'not mine');
    await chat('hrb', 'other company');
    const list = aiConversationListResponseSchema.parse((await h.api('emp', 'get', '/ai/conversations')).body);
    expect(list.page.total).toBe(2);
    expect(new Set(list.data.map((c) => c.id))).toEqual(new Set([a1.conversationId, a2.conversationId]));
  });

  it('the database refuses a message pointing at another company’s conversation (composite FK + RLS)', async () => {
    const theirs = await chat('hrb', 'company B');
    const app = await connect('TEST_DATABASE_URL');
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.company_id', $1, true)`, [A]);
      await expect(
        app.query(`INSERT INTO hr.ai_messages (id,"companyId","conversationId",role,content) VALUES ($1,$2,$3,'USER','x')`, [id(), A, theirs.conversationId]),
      ).rejects.toMatchObject({ code: '23503' }); // foreign key violation: (A, B's conversation) does not exist
      await app.query('ROLLBACK');
    } finally {
      await app.end();
    }
  });
});

describe('deletion and retention (real database)', () => {
  it('hard-deletes the conversation and its messages; usage rows stay, without content', async () => {
    const keep = await chat('emp', 'keep me');
    const gone = await chat('emp', 'delete me');
    expect((await h.api('emp', 'delete', `/ai/conversations/${gone.conversationId}`)).status).toBe(204);

    expect(await rows(`SELECT id FROM hr.ai_conversations`)).toEqual([{ id: keep.conversationId }]);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_messages WHERE "conversationId"=$1`, [gone.conversationId]))[0].n).toBe(0);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_messages WHERE content='delete me'`))[0].n).toBe(0);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_messages WHERE "conversationId"=$1`, [keep.conversationId]))[0].n).toBe(2);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_usage_logs`))[0].n).toBe(2);
    expect((await h.api('emp', 'delete', `/ai/conversations/${gone.conversationId}`)).status).toBe(404);
  });
});

describe('usage tracking and budgets (real database)', () => {
  it('reports own usage, and company usage to the Super Admin only', async () => {
    provider.queue.push({ usage: { inputTokens: 100, outputTokens: 10 } }, 'unavailable', { usage: { inputTokens: 50, outputTokens: 5 } });
    await chat('emp', 'a');
    expect((await h.api('emp', 'post', '/ai/chat', { message: 'b' })).status).toBe(503);
    await chat('mgr', 'c');
    await chat('hrb', 'other company');

    const mine = aiUsageResponseSchema.parse((await h.api('emp', 'get', '/ai/usage')).body).data;
    expect(mine.totals).toEqual({ requests: 2, succeeded: 1, failed: 1, inputTokens: 100, outputTokens: 10 });
    expect(mine.today).toEqual({ userRequests: 2, userLimit: 100 });

    for (const who of ['hr', 'mgr', 'emp']) expect((await h.api(who, 'get', '/ai/usage?scope=company')).status, who).toBe(403);
    const company = aiUsageResponseSchema.parse((await h.api('sa', 'get', '/ai/usage?scope=company')).body).data;
    expect(company.totals).toMatchObject({ requests: 3, succeeded: 2, failed: 1, inputTokens: 150, outputTokens: 15 });
    expect(company.today).toMatchObject({ companyRequests: 3, companyLimit: 1000 });
  });

  it('enforces the daily budget from the usage table', async () => {
    h.app = makeApp({ dailyUserLimit: 2 });
    await chat('emp', '1');
    await chat('emp', '2');
    const res = await h.api('emp', 'post', '/ai/chat', { message: '3' });
    expect([res.status, res.body.error.code]).toEqual([429, 'AI_QUOTA_EXCEEDED']);
    await chat('emp2', 'unaffected');
  });
});

describe('privacy notice acknowledgement (real database)', () => {
  it('chat is refused (428) until acknowledged; the acknowledgement is stored once per user and version, company-owned', async () => {
    const res = await h.api('fresh', 'post', '/ai/chat', { message: 'hi' });
    expect([res.status, res.body.error.code]).toEqual([428, 'AI_NOTICE_REQUIRED']);
    expect(provider.calls).toHaveLength(0);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_usage_logs`))[0].n).toBe(0);

    expect(aiNoticeResponseSchema.parse((await h.api('fresh', 'get', '/ai/notice')).body).data.acknowledgedAt).toBeNull();
    const first = aiNoticeResponseSchema.parse((await h.api('fresh', 'post', '/ai/notice', { version: NOTICE })).body).data;
    const again = aiNoticeResponseSchema.parse((await h.api('fresh', 'post', '/ai/notice', { version: NOTICE })).body).data;
    expect(again.acknowledgedAt).toBe(first.acknowledgedAt);
    expect(await rows(`SELECT "companyId","userId","noticeVersion" FROM hr.ai_notice_acknowledgements WHERE "userId"=$1`, [h.people.fresh!.user])).toEqual([
      { companyId: A, userId: h.people.fresh!.user, noticeVersion: NOTICE },
    ]);
    await chat('fresh', 'now allowed');
  });

  it('acknowledging requires CSRF', async () => {
    const res = await (await import('supertest')).default(h.app).post('/api/v1/ai/notice').set('cookie', h.sessions.fresh!.cookie).send({ version: NOTICE });
    expect(res.status).toBe(403);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_notice_acknowledgements WHERE "userId"=$1`, [h.people.fresh!.user]))[0].n).toBe(0);
  });
});

describe('answer feedback (real database)', () => {
  it('stores one company-owned row per answer; resubmission updates it', async () => {
    const out = await chat('emp', 'question');
    const url = `/ai/messages/${out.message.id}/feedback`;
    expect((await h.api('emp', 'put', url, { rating: 'HELPFUL' })).status).toBe(200);
    const res = await h.api('emp', 'put', url, { rating: 'NOT_HELPFUL', comment: 'Missing a step' });
    expect(aiFeedbackResponseSchema.parse(res.body).data).toMatchObject({ messageId: out.message.id, rating: 'NOT_HELPFUL', comment: 'Missing a step' });
    expect(await rows(`SELECT "companyId","userId","messageId",rating,comment FROM hr.ai_feedback`)).toEqual([
      { companyId: A, userId: h.people.emp!.user, messageId: out.message.id, rating: 'NOT_HELPFUL', comment: 'Missing a step' },
    ]);
    const detail = aiConversationDetailResponseSchema.parse((await h.api('emp', 'get', `/ai/conversations/${out.conversationId}`)).body).data;
    expect(detail.messages[1]!.feedback).toBe('NOT_HELPFUL');
    expect(provider.calls).toHaveLength(1);
  });

  it('concurrent first submissions still leave exactly one row', async () => {
    const out = await chat('emp', 'question');
    const url = `/ai/messages/${out.message.id}/feedback`;
    const results = await Promise.all([h.api('emp', 'put', url, { rating: 'HELPFUL' }), h.api('emp', 'put', url, { rating: 'NOT_HELPFUL' })]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_feedback`))[0].n).toBe(1);
  });

  it('requires CSRF', async () => {
    const out = await chat('emp', 'question');
    const res = await (await import('supertest')).default(h.app).put(`/api/v1/ai/messages/${out.message.id}/feedback`).set('cookie', h.sessions.emp!.cookie).send({ rating: 'HELPFUL' });
    expect(res.status).toBe(403);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_feedback`))[0].n).toBe(0);
  });

  it("same-company users, admins, another company and guessed ids all get 404; nothing is written or removed", async () => {
    const mine = await chat('emp', 'private');
    const theirs = await chat('hrb', 'company B');
    expect((await h.api('emp', 'put', `/ai/messages/${mine.message.id}/feedback`, { rating: 'HELPFUL' })).status).toBe(200);

    for (const who of ['emp2', 'mgr', 'hr', 'sa', 'hrb']) {
      expect((await h.api(who, 'put', `/ai/messages/${mine.message.id}/feedback`, { rating: 'NOT_HELPFUL' })).status, `${who} put`).toBe(404);
      expect((await h.api(who, 'delete', `/ai/messages/${mine.message.id}/feedback`)).status, `${who} delete`).toBe(404);
    }
    expect((await h.api('emp', 'put', `/ai/messages/${theirs.message.id}/feedback`, { rating: 'HELPFUL' })).status).toBe(404);
    expect((await h.api('emp', 'put', `/ai/messages/${mine.userMessage.id}/feedback`, { rating: 'HELPFUL' })).status).toBe(404); // a question, not an answer
    for (let i = 0; i < 5; i++) expect((await h.api('emp', 'put', `/ai/messages/${id()}/feedback`, { rating: 'HELPFUL' })).status).toBe(404);
    expect(await rows(`SELECT rating FROM hr.ai_feedback`)).toEqual([{ rating: 'HELPFUL' }]);
  });

  it('guessed and other users’ conversation ids cannot be read, continued or deleted', async () => {
    const mine = await chat('emp', 'private');
    for (let i = 0; i < 5; i++) {
      const guess = id();
      expect((await h.api('emp2', 'get', `/ai/conversations/${guess}`)).status).toBe(404);
      expect((await h.api('emp2', 'delete', `/ai/conversations/${guess}`)).status).toBe(404);
      expect((await h.api('emp2', 'post', '/ai/chat', { message: 'x', conversationId: guess })).status).toBe(404);
    }
    // ids are case-folded variants or a message id used as a conversation id: still nothing
    expect((await h.api('emp2', 'get', `/ai/conversations/${mine.conversationId.toUpperCase()}`)).status).toBe(404);
    expect((await h.api('emp', 'get', `/ai/conversations/${mine.message.id}`)).status).toBe(404);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_conversations`))[0].n).toBe(1);
  });

  it('the database refuses feedback pointing at another company’s message (composite FK + RLS)', async () => {
    const theirs = await chat('hrb', 'company B');
    const app = await connect('TEST_DATABASE_URL');
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.company_id', $1, true)`, [A]);
      await expect(
        app.query(`INSERT INTO hr.ai_feedback (id,"companyId","userId","messageId",rating,"updatedAt") VALUES ($1,$2,$3,$4,'HELPFUL',now())`, [id(), A, h.people.emp!.user, theirs.message.id]),
      ).rejects.toMatchObject({ code: '23503' });
      await app.query('ROLLBACK');
    } finally {
      await app.end();
    }
  });

  it('deleting the conversation deletes its feedback (cascade)', async () => {
    const out = await chat('emp', 'question');
    await h.api('emp', 'put', `/ai/messages/${out.message.id}/feedback`, { rating: 'HELPFUL', comment: 'useful' });
    expect((await h.api('emp', 'delete', `/ai/conversations/${out.conversationId}`)).status).toBe(204);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_feedback`))[0].n).toBe(0);
  });
});

describe('hardening migration 20261203090000 (real database)', () => {
  const asApp = async (company: string, fn: (c: pg.Client) => Promise<void>) => {
    const app = await connect('TEST_DATABASE_URL');
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.company_id', $1, true)`, [company]);
      await fn(app);
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
      await app.end();
    }
  };

  it('the runtime role can record a CANCELLED attempt, and still cannot change usage history', async () => {
    await asApp(A, async (app) => {
      await app.query(`INSERT INTO hr.ai_usage_logs (id,"companyId","userId",model,"requestType",status,"latencyMs") VALUES ($1,$2,$3,'m','chat','CANCELLED',5)`, [id(), A, h.people.emp!.user]);
      await expect(app.query(`UPDATE hr.ai_usage_logs SET status='SUCCESS'`)).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('notice versions: plain dates and date+terms are accepted, anything else is refused by the CHECK constraint', async () => {
    await asApp(A, async (app) => {
      for (const v of ['2026-12-02', NOTICE, '2026-12-03+groq.r90']) {
        await app.query(`INSERT INTO hr.ai_notice_acknowledgements (id,"companyId","userId","noticeVersion") VALUES ($1,$2,$3,$4)`, [id(), A, h.people.fresh!.user, v]);
      }
      await expect(
        app.query(`INSERT INTO hr.ai_notice_acknowledgements (id,"companyId","userId","noticeVersion") VALUES ($1,$2,$3,'2026-12-03+Groq Cloud')`, [id(), A, h.people.fresh!.user]),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });
});

describe('conversation retention (real database)', () => {
  it("deletes one company's expired conversations of any user with messages and feedback; keeps usage, acknowledgements and other companies", async () => {
    const { purgeExpiredConversations } = await import('./services/ai-retention');
    const old1 = await chat('emp', 'old one');
    const old2 = await chat('emp2', 'old two');
    const fresh = await chat('emp', 'recent');
    const theirs = await chat('hrb', 'company B, old');
    await h.api('emp', 'put', `/ai/messages/${old1.message.id}/feedback`, { rating: 'HELPFUL' });
    await admin.query(`UPDATE hr.ai_conversations SET "updatedAt" = now() - interval '120 days' WHERE id = ANY($1)`, [[old1.conversationId, old2.conversationId, theirs.conversationId]]);
    const usageBefore = (await rows(`SELECT count(*)::int n FROM hr.ai_usage_logs`))[0].n;
    const ackBefore = (await rows(`SELECT count(*)::int n FROM hr.ai_notice_acknowledgements`))[0].n;
    const log = { info: () => undefined, error: () => undefined };

    const dry = await purgeExpiredConversations({ companyId: A, conversations: conversationsRepo, retentionDays: 90, now: new Date(), dryRun: true, limit: 100, log });
    expect(dry).toMatchObject({ due: 2, purged: 0 });
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_conversations`))[0].n).toBe(4);

    const run = await purgeExpiredConversations({ companyId: A, conversations: conversationsRepo, retentionDays: 90, now: new Date(), dryRun: false, limit: 100, log });
    expect(run).toMatchObject({ due: 2, purged: 2, failed: 0 });
    expect((await rows(`SELECT id FROM hr.ai_conversations ORDER BY id`)).map((r: any) => r.id).sort()).toEqual([fresh.conversationId, theirs.conversationId].sort());
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_messages WHERE "conversationId" = ANY($1)`, [[old1.conversationId, old2.conversationId]]))[0].n).toBe(0);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_feedback`))[0].n).toBe(0);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_usage_logs`))[0].n).toBe(usageBefore);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_notice_acknowledgements`))[0].n).toBe(ackBefore);
  });
});

describe('shared daily allowance across independent API instances (real database)', () => {
  /**
   * Two "instances": separate Prisma clients (separate connection pools), separate tenant runners, repositories and
   * usage services. Nothing in process memory is shared between them; only PostgreSQL is.
   */
  async function instances(n: number, limits: { dailyUserLimit: number; dailyCompanyLimit: number }, now: () => Date = () => new Date()) {
    const { createPrismaClient } = await import('../../database/client');
    const { createTenantRunner } = await import('../../database/tenant');
    const { createUsageRepository } = await import('./repositories/ai.repositories');
    const { createAiUsageService } = await import('./services/ai-usage.service');
    const clients = Array.from({ length: n }, () => createPrismaClient(testUrl('TEST_DATABASE_URL'), { max: 6 }));
    const services = clients.map((c) => createAiUsageService({ repo: createUsageRepository(createTenantRunner(c)), limits, now, reservationTtlMs: 120_000 }));
    return { services, close: () => Promise.all(clients.map((c) => c.$disconnect())) };
  }
  const entry = (userId: string) => ({ userId, model: 'm', requestType: 'chat', inputTokens: 1, outputTokens: 1, status: 'SUCCESS' as const, latencyMs: 5 });
  const settle = async <T>(ps: Promise<T>[]) => (await Promise.allSettled(ps)).map((r) => (r.status === 'fulfilled' ? r.value : null));

  it('simultaneous reservations from one user on two instances never exceed the user allowance', async () => {
    const { services, close } = await instances(2, { dailyUserLimit: 3, dailyCompanyLimit: 1000 });
    try {
      const user = h.people.emp!.user;
      const got = await settle(Array.from({ length: 12 }, (_, i) => services[i % 2]!.reserve({ companyId: A }, user)));
      expect(got.filter(Boolean)).toHaveLength(3);
      expect((await rows(`SELECT count(*)::int n FROM hr.ai_usage_reservations WHERE "companyId" = $1`, [A]))[0].n).toBe(3);
      // Consuming a reservation writes the usage row and deletes the reservation atomically: still exactly 3 counted.
      for (const r of got.filter(Boolean)) await services[0]!.record({ companyId: A }, entry(user), r!.id);
      expect((await rows(`SELECT count(*)::int n FROM hr.ai_usage_reservations`))[0].n).toBe(0);
      expect((await rows(`SELECT count(*)::int n FROM hr.ai_usage_logs WHERE "userId" = $1`, [user]))[0].n).toBe(3);
      await expect(services[1]!.reserve({ companyId: A }, user)).rejects.toMatchObject({ code: 'AI_QUOTA_EXCEEDED', quotaScope: 'user' });
    } finally {
      await close();
    }
  });

  it('simultaneous reservations from different users on three instances never exceed the company allowance; other companies are unaffected', async () => {
    const { services, close } = await instances(3, { dailyUserLimit: 100, dailyCompanyLimit: 4 });
    try {
      const users = ['sa', 'hr', 'mgr', 'emp', 'emp2'].map((k) => h.people[k]!.user);
      const got = await settle(Array.from({ length: 15 }, (_, i) => services[i % 3]!.reserve({ companyId: A }, users[i % users.length]!)));
      expect(got.filter(Boolean)).toHaveLength(4);
      expect(await services[2]!.reserve({ companyId: B }, h.people.hrb!.user)).toMatchObject({ id: expect.any(String) });
    } finally {
      await close();
    }
  });

  it('a released reservation frees its slot; an expired one (crashed process) stops counting and is cleaned up', async () => {
    const { services, close } = await instances(2, { dailyUserLimit: 1, dailyCompanyLimit: 1000 });
    try {
      const user = h.people.emp!.user;
      const r1 = await services[0]!.reserve({ companyId: A }, user);
      await expect(services[1]!.reserve({ companyId: A }, user)).rejects.toMatchObject({ quotaScope: 'user' });
      await r1.release();
      await r1.release(); // idempotent
      const r2 = await services[1]!.reserve({ companyId: A }, user);
      // Simulate the process that holds r2 dying: its row is left behind until it expires. Columns hold UTC
      // (timestamp without time zone, written by Prisma), so the SQL writes UTC explicitly.
      await admin.query(`UPDATE hr.ai_usage_reservations SET "createdAt" = (now() AT TIME ZONE 'UTC') - interval '10 minutes', "expiresAt" = (now() AT TIME ZONE 'UTC') - interval '1 second' WHERE id = $1`, [r2.id]);
      const r3 = await services[0]!.reserve({ companyId: A }, user);
      expect((await rows(`SELECT id FROM hr.ai_usage_reservations`)).map((r: any) => r.id)).toEqual([r3.id]);
    } finally {
      await close();
    }
  });

  it('recording a request takes the same company lock as reserving, so a request is never counted zero times; other companies are not blocked', async () => {
    const { services, close } = await instances(2, { dailyUserLimit: 100, dailyCompanyLimit: 1000 });
    const lock = await connect('TEST_DIRECT_URL');
    try {
      const user = h.people.emp!.user;
      const mine = await services[0]!.reserve({ companyId: A }, user);
      const theirs = await services[0]!.reserve({ companyId: B }, h.people.hrb!.user);
      // Another instance is in the middle of reserve() for company A (it holds the lock).
      await lock.query('BEGIN');
      await lock.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`gsc-ai-quota:${A}`]);
      let recorded = false;
      const pending = services[1]!.record({ companyId: A }, entry(user), mine.id).then(() => (recorded = true));
      await services[1]!.record({ companyId: B }, entry(h.people.hrb!.user), theirs.id); // company B: not blocked
      await new Promise((r) => setTimeout(r, 300));
      expect(recorded).toBe(false); // waits for the lock: the reserver sees the reservation, not a half-moved request
      expect((await lock.query(`SELECT count(*)::int n FROM hr.ai_usage_reservations WHERE id = $1`, [mine.id])).rows[0].n).toBe(1);
      await lock.query('COMMIT');
      await pending;
      expect((await rows(`SELECT count(*)::int n FROM hr.ai_usage_reservations`))[0].n).toBe(0);
      expect((await rows(`SELECT count(*)::int n FROM hr.ai_usage_logs WHERE "companyId" = $1`, [A]))[0].n).toBe(1);
    } finally {
      await lock.query('ROLLBACK').catch(() => undefined);
      await lock.end();
      await close();
    }
  });

  it('days are UTC days: yesterday 23:59:59 does not count, today 00:00:00 does; a request in flight across midnight still counts', async () => {
    let clock = new Date('2026-12-03T00:00:30.000Z');
    const { services, close } = await instances(1, { dailyUserLimit: 1, dailyCompanyLimit: 1000 }, () => clock);
    const usage = (userId: string, at: string) =>
      admin.query(`INSERT INTO hr.ai_usage_logs (id,"companyId","userId",model,"requestType","inputTokens","outputTokens",status,"latencyMs","createdAt") VALUES ($1,$2,$3,'m','chat',1,1,'SUCCESS',5,$4::timestamp)`, [id(), A, userId, at]);
    try {
      const emp = h.people.emp!.user;
      await usage(emp, '2026-12-02 23:59:59.999');
      const ok = await services[0]!.reserve({ companyId: A }, emp); // yesterday's request does not count today
      await ok.release();
      await usage(emp, '2026-12-03 00:00:00.000');
      await expect(services[0]!.reserve({ companyId: A }, emp)).rejects.toMatchObject({ quotaScope: 'user' });

      // Reserved at 23:59:50, still waiting for the provider after midnight: it holds a slot on the new day too.
      const emp2 = h.people.emp2!.user;
      clock = new Date('2026-12-03T23:59:50.000Z');
      const inFlight = await services[0]!.reserve({ companyId: A }, emp2);
      clock = new Date('2026-12-04T00:00:10.000Z');
      await expect(services[0]!.reserve({ companyId: A }, emp2)).rejects.toMatchObject({ quotaScope: 'user' });
      await inFlight.release();
      expect(await services[0]!.reserve({ companyId: A }, emp2)).toMatchObject({ id: expect.any(String) });
    } finally {
      await close();
    }
  });

  it('chat through the API leaves no reservation behind, on success and on provider failure', async () => {
    await chat('emp', 'hello');
    provider.queue.push('unavailable');
    expect((await h.api('emp', 'post', '/ai/chat', { message: 'fails' })).status).toBe(503);
    expect((await rows(`SELECT count(*)::int n FROM hr.ai_usage_reservations`))[0].n).toBe(0);
    expect((await rows(`SELECT status FROM hr.ai_usage_logs WHERE "userId" = $1 ORDER BY "createdAt"`, [h.people.emp!.user])).map((r: any) => r.status)).toEqual(['SUCCESS', 'PROVIDER_ERROR']);
  });
});
