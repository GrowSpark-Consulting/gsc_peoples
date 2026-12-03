/* eslint-disable @typescript-eslint/no-explicit-any -- supertest bodies are untyped JSON */
import request from 'supertest';
import { z } from 'zod';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  AI_NOTICE_VERSION,
  aiChatResponseSchema,
  aiNoticeVersion,
  aiStatusResponseSchema,
  aiConversationDetailResponseSchema,
  aiConversationListResponseSchema,
  aiFeedbackResponseSchema,
  aiNoticeResponseSchema,
  aiUsageResponseSchema,
  apiErrorSchema,
  permissionsForRole,
  type RoleKey,
} from '@gsc/contracts';
import { createApp } from '../../app';
import type { CentralAuthProvider } from '../../integrations/central-auth';
import type { MembershipResolver } from '../../middleware/auth/resolve-tenant';
import { UnauthorizedError } from '../../shared/errors';
import type { AiConfig } from './ai.config';
import type { AiProviderErrorKind } from './ai.errors';
import { createFakeProvider, createInMemoryAiStore } from './testing/in-memory-ai-store';
import type { TenantRunner } from '../../database/tenant';
import { createToolRunner } from './tools/tool-runner';
import type { ToolCaller } from './tools/tool.types';

/**
 * The AI endpoints through the REAL middleware chain (authenticate -> resolveTenant -> permission gate -> validation
 * -> service -> contract-validated response), with an in-memory store and a scripted provider. Tokens are
 * `t:<person>:<company>`; the membership table below is the only source of user, role and company.
 */

const auth: CentralAuthProvider = {
  kind: 'development',
  verifyToken: (t) => {
    const [prefix, externalId, companyId] = t.split(':');
    if (prefix !== 't' || !externalId || !companyId) return Promise.reject(new UnauthorizedError('bad token'));
    return Promise.resolve({ externalId, companyId, email: `${externalId}@example.com` });
  },
  resolveAccess: () => Promise.resolve({ roles: [], permissions: [] }),
  syncUser: () => Promise.resolve(),
};

const MEMBERS: Record<string, { company: string; role: RoleKey | 'UNKNOWN'; active?: boolean }> = {
  sa: { company: 'A', role: 'SUPER_ADMIN' },
  hr: { company: 'A', role: 'HR_ADMIN' },
  mgr: { company: 'A', role: 'MANAGER' },
  emp: { company: 'A', role: 'EMPLOYEE' },
  emp2: { company: 'A', role: 'EMPLOYEE' },
  suspended: { company: 'A', role: 'EMPLOYEE', active: false },
  stranger: { company: 'A', role: 'UNKNOWN' },
  empB: { company: 'B', role: 'EMPLOYEE' },
};
const resolveMembership: MembershipResolver = ({ externalId, companyId }) => {
  const m = MEMBERS[externalId];
  // An inactive (suspended/revoked) membership resolves to nothing, exactly like the real identity store.
  if (!m || m.company !== companyId || m.active === false) return Promise.resolve(null);
  return Promise.resolve({ userId: `user-${externalId}`, membershipId: `m-${externalId}`, employeeId: `e-${externalId}`, roleKey: m.role, permissions: permissionsForRole(m.role) });
};

/** The effective notice version for the default test configuration (provider groq, no retention period). */
const NOTICE = aiNoticeVersion({ processorKey: 'groq', retentionDays: null });

let clock = new Date('2026-12-01T10:00:00.000Z');
const now = () => clock;
let store: ReturnType<typeof createInMemoryAiStore>;
let provider: ReturnType<typeof createFakeProvider>;

function build(opts: { provider?: ReturnType<typeof createFakeProvider> | null; config?: Partial<AiConfig> } = {}) {
  return createApp({
    authProvider: auth,
    resolveMembership,
    clock: now,
    aiRepositories: store.repos,
    aiProvider: opts.provider === undefined ? provider : opts.provider,
    aiConfig: { enabled: true, dailyUserLimit: 100, dailyCompanyLimit: 1000, ratePerMinute: 1000, ...opts.config },
  });
}
let app: ReturnType<typeof createApp>;
const as = (who: string, company = MEMBERS[who]?.company ?? 'A') => `Bearer t:${who}:${company}`;
const chat = (who: string, body: object) => request(app).post('/api/v1/ai/chat').set('authorization', as(who)).send(body);
const get = (who: string, url: string) => request(app).get(`/api/v1/ai${url}`).set('authorization', as(who));
const del = (who: string, url: string) => request(app).delete(`/api/v1/ai${url}`).set('authorization', as(who));
const put = (who: string, url: string, body: object) => request(app).put(`/api/v1/ai${url}`).set('authorization', as(who)).send(body);
const post = (who: string, url: string, body: object) => request(app).post(`/api/v1/ai${url}`).set('authorization', as(who)).send(body);
/** Members who have accepted the current notice in the default setup (the gate itself is tested in its own block). */
const ackAll = () => {
  for (const [who, m] of Object.entries(MEMBERS)) store.acknowledge(m.company, `user-${who}`, NOTICE);
};

beforeEach(() => {
  clock = new Date('2026-12-01T10:00:00.000Z');
  store = createInMemoryAiStore(now);
  provider = createFakeProvider();
  ackAll();
  app = build();
});

describe('authentication and membership', () => {
  it.each([
    ['POST', '/chat'],
    ['GET', '/conversations'],
    ['GET', '/conversations/00000000-0000-4000-8000-000000000000'],
    ['DELETE', '/conversations/00000000-0000-4000-8000-000000000000'],
    ['GET', '/usage'],
    ['GET', '/notice'],
    ['POST', '/notice'],
    ['PUT', '/messages/00000000-0000-4000-8000-000000000000/feedback'],
    ['DELETE', '/messages/00000000-0000-4000-8000-000000000000/feedback'],
  ])('%s %s rejects an unauthenticated request with 401', async (method, url) => {
    const res = await (request(app) as any)[method.toLowerCase()](`/api/v1/ai${url}`).send({ message: 'hi' });
    expect(res.status).toBe(401);
    expect(apiErrorSchema.safeParse(res.body).success).toBe(true);
  });

  it('rejects an inactive membership with 403 and never calls the provider', async () => {
    const res = await chat('suspended', { message: 'hi' });
    expect(res.status).toBe(403);
    expect(provider.calls).toHaveLength(0);
  });

  it('rejects a member of another company presenting this company (no membership there) with 403', async () => {
    const res = await request(app).post('/api/v1/ai/chat').set('authorization', 'Bearer t:empB:A').send({ message: 'hi' });
    expect(res.status).toBe(403);
  });

  it('rejects a role without ai:chat (unknown role key gets no permissions) with 403', async () => {
    expect((await chat('stranger', { message: 'hi' })).status).toBe(403);
    expect((await get('stranger', '/conversations')).status).toBe(403);
    expect((await get('stranger', '/usage')).status).toBe(403);
    expect(provider.calls).toHaveLength(0);
  });

  it('lets all four roles use the assistant', async () => {
    for (const who of ['sa', 'hr', 'mgr', 'emp']) expect((await chat(who, { message: `hello from ${who}` })).status, who).toBe(200);
  });

  it('ignores identity and company supplied by the client', async () => {
    const res = await chat('emp', { message: 'hi', companyId: 'B' });
    expect(res.status).toBe(400); // strict body: unknown fields are refused, never trusted
    const ok = await request(app).post('/api/v1/ai/chat').set('authorization', as('emp')).set('x-company-id', 'B').send({ message: 'hi' });
    expect(ok.status).toBe(200);
    expect(store.conversations[0]).toMatchObject({ companyId: 'A', userId: 'user-emp' });
  });
});

describe('POST /ai/chat', () => {
  it('validates the body', async () => {
    for (const body of [{}, { message: '' }, { message: '   ' }, { message: 'x'.repeat(4001) }, { message: 'hi', conversationId: 'not-a-uuid' }]) {
      const res = await chat('emp', body);
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(provider.calls).toHaveLength(0);
  });

  it('creates a conversation, persists both turns and returns a contract-valid answer', async () => {
    provider.queue.push('There are policies you can read on the Documents page.');
    const res = await chat('emp', { message: '  What is the   leave policy?  ' });
    expect(res.status).toBe(200);
    const body = aiChatResponseSchema.parse(res.body);
    expect(body.data).toMatchObject({ type: 'general', sources: [], suggestedQuestions: [], message: { role: 'ASSISTANT', content: 'There are policies you can read on the Documents page.' } });
    expect(body.data.userMessage).toMatchObject({ role: 'USER', content: 'What is the   leave policy?' });
    expect(store.conversations).toHaveLength(1);
    expect(store.conversations[0]).toMatchObject({ id: body.data.conversationId, title: 'What is the leave policy?', companyId: 'A', userId: 'user-emp' });
    expect(store.messages.map((m) => m.role)).toEqual(['USER', 'ASSISTANT']);
    expect(store.messages[1]).toMatchObject({ model: 'fake-model', tokenUsage: { inputTokens: 11, outputTokens: 7 } });
  });

  it('sends a system prompt without personal data, then prior turns, then the new question', async () => {
    const first = aiChatResponseSchema.parse((await chat('mgr', { message: 'first question' })).body);
    provider.queue.push('second answer');
    await chat('mgr', { message: 'second question', conversationId: first.data.conversationId });
    const sent = provider.calls[1]!.messages;
    expect(sent.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(sent.slice(1).map((m) => m.content)).toEqual(['first question', 'Default fake answer.', 'second question']);
    const system = sent[0]!.content;
    expect(system).toContain('Manager');
    for (const secret of ['user-mgr', 'e-mgr', 'mgr@example.com', 'm-mgr']) expect(system).not.toContain(secret);
    expect(store.conversations).toHaveLength(1);
    expect(store.messages).toHaveLength(4);
  });

  it("answers 404 for another user's conversation, another company's, and a missing one, without calling the provider", async () => {
    const mine = aiChatResponseSchema.parse((await chat('emp', { message: 'private' })).body).data.conversationId;
    const theirs = aiChatResponseSchema.parse((await chat('empB', { message: 'other company' })).body).data.conversationId;
    provider.calls.length = 0;
    for (const [who, conversationId] of [['emp2', mine], ['sa', mine], ['emp', theirs], ['emp', '00000000-0000-4000-8000-000000000000']] as const) {
      const res = await chat(who, { message: 'hijack', conversationId });
      expect(res.status, `${who} -> ${conversationId}`).toBe(404);
    }
    expect(provider.calls).toHaveLength(0);
    expect(store.messages.filter((m) => m.content === 'hijack')).toHaveLength(0);
  });

  it('answers 503 AI_DISABLED when AI is off, while history and deletion keep working', async () => {
    const id = aiChatResponseSchema.parse((await chat('emp', { message: 'kept' })).body).data.conversationId;
    app = build({ provider: null });
    const res = await chat('emp', { message: 'hi' });
    expect([res.status, res.body.error.code]).toEqual([503, 'AI_DISABLED']);
    expect((await get('emp', '/conversations')).status).toBe(200);
    expect((await get('emp', `/conversations/${id}`)).status).toBe(200);
    expect((await del('emp', `/conversations/${id}`)).status).toBe(204);
    const usage = aiUsageResponseSchema.parse((await get('emp', '/usage')).body);
    expect(usage.data.enabled).toBe(false);
  });

  it.each<[AiProviderErrorKind, number, string, string]>([
    ['auth', 503, 'AI_UNAVAILABLE', 'PROVIDER_ERROR'],
    ['unavailable', 503, 'AI_UNAVAILABLE', 'PROVIDER_ERROR'],
    ['rate_limited', 503, 'AI_PROVIDER_BUSY', 'RATE_LIMITED'],
    ['timeout', 504, 'AI_TIMEOUT', 'TIMEOUT'],
    ['bad_response', 502, 'AI_BAD_RESPONSE', 'BAD_RESPONSE'],
    ['bad_request', 502, 'AI_UNAVAILABLE', 'PROVIDER_ERROR'],
  ])('provider failure %s -> %i %s, metered, nothing persisted, no internals exposed', async (kind, status, code, usageStatus) => {
    provider.queue.push(kind);
    const res = await chat('emp', { message: 'will fail' });
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(code);
    expect(res.body.error.message).not.toMatch(/fake|groq|key|HTTP/i);
    if (kind === 'rate_limited') expect(res.headers['retry-after']).toBe('7');
    expect(store.conversations).toHaveLength(0);
    expect(store.messages).toHaveLength(0);
    expect(store.usage).toEqual([expect.objectContaining({ companyId: 'A', userId: 'user-emp', status: usageStatus, inputTokens: 0, outputTokens: 0, requestType: 'chat' })]);
  });

  it('a failure in an existing conversation leaves its history untouched', async () => {
    const id = aiChatResponseSchema.parse((await chat('emp', { message: 'ok' })).body).data.conversationId;
    provider.queue.push('timeout');
    expect((await chat('emp', { message: 'fails', conversationId: id })).status).toBe(504);
    expect(store.messages).toHaveLength(2);
  });

  it('enforces the per-user daily budget (429 AI_QUOTA_EXCEEDED with Retry-After), and it resets the next UTC day', async () => {
    app = build({ config: { dailyUserLimit: 2 } });
    expect((await chat('emp', { message: '1' })).status).toBe(200);
    expect((await chat('emp', { message: '2' })).status).toBe(200);
    const res = await chat('emp', { message: '3' });
    expect([res.status, res.body.error.code]).toEqual([429, 'AI_QUOTA_EXCEEDED']);
    expect(Number(res.headers['retry-after'])).toBe(14 * 3600); // 10:00 UTC -> midnight
    expect(provider.calls).toHaveLength(2);
    expect((await chat('emp2', { message: 'someone else' })).status).toBe(200); // per user
    clock = new Date('2026-12-02T00:00:01.000Z');
    expect((await chat('emp', { message: 'new day' })).status).toBe(200);
  });

  it('counts failed provider calls against the budget (they can cost tokens)', async () => {
    app = build({ config: { dailyUserLimit: 1 } });
    provider.queue.push('timeout');
    expect((await chat('emp', { message: 'a' })).status).toBe(504);
    expect((await chat('emp', { message: 'b' })).status).toBe(429);
  });

  it('enforces the company daily budget across members, and not across companies', async () => {
    app = build({ config: { dailyCompanyLimit: 2 } });
    expect((await chat('emp', { message: '1' })).status).toBe(200);
    expect((await chat('mgr', { message: '2' })).status).toBe(200);
    const res = await chat('hr', { message: '3' });
    expect([res.status, res.body.error.code]).toEqual([429, 'AI_QUOTA_EXCEEDED']);
    expect(res.body.error.message).toMatch(/company/);
    expect((await chat('empB', { message: 'other company' })).status).toBe(200);
  });

  it('enforces the per-minute burst limit per user', async () => {
    app = build({ config: { ratePerMinute: 2 } });
    expect((await chat('emp', { message: '1' })).status).toBe(200);
    expect((await chat('emp', { message: '2' })).status).toBe(200);
    expect((await chat('emp', { message: '3' })).status).toBe(429);
    expect((await chat('emp2', { message: 'other user' })).status).toBe(200);
  });
});

describe('conversations', () => {
  async function seed(who: string, n: number) {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      clock = new Date(clock.getTime() + 60_000);
      ids.push(aiChatResponseSchema.parse((await chat(who, { message: `${who} question ${i}` })).body).data.conversationId);
    }
    return ids;
  }

  it('lists only the caller’s own conversations, newest first, paginated', async () => {
    const mine = await seed('emp', 3);
    await seed('emp2', 2);
    await seed('empB', 1);
    const res = await get('emp', '/conversations?page=1&pageSize=2');
    expect(res.status).toBe(200);
    const body = aiConversationListResponseSchema.parse(res.body);
    expect(body.page).toEqual({ page: 1, pageSize: 2, total: 3 });
    expect(body.data.map((c) => c.id)).toEqual([mine[2], mine[1]]);
    const page2 = aiConversationListResponseSchema.parse((await get('emp', '/conversations?page=2&pageSize=2')).body);
    expect(page2.data.map((c) => c.id)).toEqual([mine[0]]);
    expect((await get('emp', '/conversations?pageSize=500')).status).toBe(400);
  });

  it('returns a conversation with its messages in order to its owner only', async () => {
    const [id] = await seed('emp', 1);
    const res = await get('emp', `/conversations/${id}`);
    const body = aiConversationDetailResponseSchema.parse(res.body);
    expect(body.data.messages.map((m) => [m.role, m.content])).toEqual([
      ['USER', 'emp question 0'],
      ['ASSISTANT', 'Default fake answer.'],
    ]);
    for (const who of ['emp2', 'sa', 'hr']) expect((await get(who, `/conversations/${id}`)).status, who).toBe(404);
    expect((await request(app).get(`/api/v1/ai/conversations/${id}`).set('authorization', 'Bearer t:empB:B')).status).toBe(404);
    expect((await get('emp', '/conversations/not-a-uuid')).status).toBe(400);
  });

  it('deletes a conversation and its messages for the owner only; usage history is kept', async () => {
    const [id, other] = await seed('emp', 2);
    expect((await del('emp2', `/conversations/${id}`)).status).toBe(404);
    expect((await del('sa', `/conversations/${id}`)).status).toBe(404);
    expect(store.conversations).toHaveLength(2);

    expect((await del('emp', `/conversations/${id}`)).status).toBe(204);
    expect(store.conversations.map((c) => c.id)).toEqual([other]);
    expect(store.messages.every((m) => m.conversationId === other)).toBe(true);
    expect(store.usage).toHaveLength(2);
    expect((await get('emp', `/conversations/${id}`)).status).toBe(404);
    expect((await del('emp', `/conversations/${id}`)).status).toBe(404);
  });
});

describe('GET /ai/usage', () => {
  it('reports the caller’s own usage and today’s allowance', async () => {
    await chat('emp', { message: 'a' });
    provider.queue.push('timeout');
    await chat('emp', { message: 'b' });
    await chat('emp2', { message: 'not mine' });
    const res = await get('emp', '/usage?days=7');
    const { data } = aiUsageResponseSchema.parse(res.body);
    expect(data).toMatchObject({ scope: 'self', days: 7, enabled: true, totals: { requests: 2, succeeded: 1, failed: 1, inputTokens: 11, outputTokens: 7 }, today: { userRequests: 2, userLimit: 100 } });
    expect(data.today.companyRequests).toBeUndefined();
  });

  it('company scope is Super Admin only', async () => {
    await chat('emp', { message: 'a' });
    await chat('mgr', { message: 'b' });
    await chat('empB', { message: 'other company' });
    for (const who of ['hr', 'mgr', 'emp']) expect((await get(who, '/usage?scope=company')).status, who).toBe(403);
    const { data } = aiUsageResponseSchema.parse((await get('sa', '/usage?scope=company')).body);
    expect(data.totals.requests).toBe(2); // company A only
    expect(data.today).toMatchObject({ companyRequests: 2, companyLimit: 1000, userRequests: 0 });
  });

  it('validates the query', async () => {
    expect((await get('emp', '/usage?days=0')).status).toBe(400);
    expect((await get('emp', '/usage?scope=everyone')).status).toBe(400);
  });
});

describe('privacy notice (server-side gate)', () => {
  beforeEach(() => {
    store = createInMemoryAiStore(now); // nobody has acknowledged anything
    app = build();
  });

  it('refuses chat with 428 AI_NOTICE_REQUIRED until the current notice is acknowledged, without calling the provider', async () => {
    const res = await chat('emp', { message: 'hi' });
    expect([res.status, res.body.error.code]).toEqual([428, 'AI_NOTICE_REQUIRED']);
    expect(provider.calls).toHaveLength(0);
    expect(store.usage).toHaveLength(0); // a refused request costs nothing

    expect(aiNoticeResponseSchema.parse((await get('emp', '/notice')).body).data).toEqual({ version: NOTICE, acknowledgedAt: null, terms: { processor: 'Groq', retentionDays: null, hrData: false } });
    const ack = await post('emp', '/notice', { version: NOTICE });
    expect(ack.status).toBe(200);
    expect(aiNoticeResponseSchema.parse(ack.body).data.acknowledgedAt).toBe(clock.toISOString());
    expect((await chat('emp', { message: 'hi' })).status).toBe(200);
  });

  it('is per user and per company: one person acknowledging does not unlock anyone else', async () => {
    await post('emp', '/notice', { version: NOTICE });
    expect((await chat('emp2', { message: 'hi' })).status).toBe(428);
    expect((await chat('empB', { message: 'hi' })).status).toBe(428);
    expect(aiNoticeResponseSchema.parse((await get('emp2', '/notice')).body).data.acknowledgedAt).toBeNull();
  });

  it('is idempotent and keeps the first acknowledgement time (append-only record)', async () => {
    const first = aiNoticeResponseSchema.parse((await post('emp', '/notice', { version: NOTICE })).body).data.acknowledgedAt;
    clock = new Date('2026-12-05T10:00:00.000Z');
    const second = aiNoticeResponseSchema.parse((await post('emp', '/notice', { version: NOTICE })).body).data.acknowledgedAt;
    expect(second).toBe(first);
    expect(store.acks).toHaveLength(1);
  });

  it('refuses a malformed version and unknown fields (400), and a stale but well-formed version (409)', async () => {
    for (const body of [{}, { version: 'latest' }, { version: NOTICE, userId: 'user-emp2' }]) {
      expect((await post('emp', '/notice', body)).status, JSON.stringify(body)).toBe(400);
    }
    // An older text date, the bare text date without terms, or different terms: the client showed another notice.
    for (const version of ['2020-01-01', AI_NOTICE_VERSION, aiNoticeVersion({ processorKey: 'groq', retentionDays: 30 }), aiNoticeVersion({ processorKey: 'other', retentionDays: null })]) {
      const r = await post('emp', '/notice', { version });
      expect(r.status, version).toBe(409);
      expect(r.body.error.code).toBe('CONFLICT');
    }
    expect(store.acks).toHaveLength(0);
  });

  it('an acknowledgement of an older notice version does not count', async () => {
    store.acknowledge('A', 'user-emp', '2026-01-01');
    expect((await chat('emp', { message: 'hi' })).status).toBe(428);
  });

  it('a role without ai:chat cannot acknowledge', async () => {
    expect((await post('stranger', '/notice', { version: NOTICE })).status).toBe(403);
  });
});

describe('answer feedback', () => {
  const answerOf = async (who: string, message = 'question') => {
    const res = await chat(who, { message });
    expect(res.status).toBe(200);
    return aiChatResponseSchema.parse(res.body).data;
  };

  it('records a rating on the caller’s own answer and shows it in the conversation detail', async () => {
    const out = await answerOf('emp');
    const res = await put('emp', `/messages/${out.message.id}/feedback`, { rating: 'HELPFUL' });
    expect(res.status).toBe(200);
    expect(aiFeedbackResponseSchema.parse(res.body).data).toEqual({ messageId: out.message.id, rating: 'HELPFUL', comment: null, updatedAt: clock.toISOString() });
    const detail = aiConversationDetailResponseSchema.parse((await get('emp', `/conversations/${out.conversationId}`)).body).data;
    expect(detail.messages.map((m) => [m.role, m.feedback])).toEqual([['USER', undefined], ['ASSISTANT', 'HELPFUL']]);
    expect(provider.calls).toHaveLength(1); // feedback never calls the model
  });

  it('a second submission replaces the first (no duplicates); an empty comment clears it', async () => {
    const out = await answerOf('emp');
    await put('emp', `/messages/${out.message.id}/feedback`, { rating: 'HELPFUL', comment: 'Clear answer' });
    const res = await put('emp', `/messages/${out.message.id}/feedback`, { rating: 'NOT_HELPFUL', comment: '  Out of date  ' });
    expect(aiFeedbackResponseSchema.parse(res.body).data).toMatchObject({ rating: 'NOT_HELPFUL', comment: 'Out of date' });
    expect(store.feedback).toHaveLength(1);
    const cleared = await put('emp', `/messages/${out.message.id}/feedback`, { rating: 'NOT_HELPFUL', comment: '' });
    expect(aiFeedbackResponseSchema.parse(cleared.body).data.comment).toBeNull();
  });

  it('removes a rating (204) and is then unrated', async () => {
    const out = await answerOf('emp');
    await put('emp', `/messages/${out.message.id}/feedback`, { rating: 'HELPFUL' });
    expect((await del('emp', `/messages/${out.message.id}/feedback`)).status).toBe(204);
    expect(store.feedback).toHaveLength(0);
    const detail = aiConversationDetailResponseSchema.parse((await get('emp', `/conversations/${out.conversationId}`)).body).data;
    expect(detail.messages[1]!.feedback).toBeNull();
  });

  it("answers the same 404 for another user's answer, another company's, a USER turn and a guessed id", async () => {
    const mine = await answerOf('emp');
    const other = await answerOf('empB');
    const guessed = '00000000-0000-4000-8000-000000000001';
    for (const who of ['emp2', 'mgr', 'hr', 'sa']) {
      expect((await put(who, `/messages/${mine.message.id}/feedback`, { rating: 'NOT_HELPFUL' })).status, who).toBe(404);
      expect((await del(who, `/messages/${mine.message.id}/feedback`)).status, who).toBe(404);
    }
    expect((await put('emp', `/messages/${other.message.id}/feedback`, { rating: 'HELPFUL' })).status).toBe(404);
    expect((await put('emp', `/messages/${mine.userMessage.id}/feedback`, { rating: 'HELPFUL' })).status).toBe(404);
    expect((await put('emp', `/messages/${guessed}/feedback`, { rating: 'HELPFUL' })).status).toBe(404);
    expect(store.feedback).toHaveLength(0);
  });

  it('validates the rating, comment length, message id and unknown fields', async () => {
    const out = await answerOf('emp');
    const url = `/messages/${out.message.id}/feedback`;
    for (const body of [{}, { rating: 'GREAT' }, { rating: 'HELPFUL', comment: 'x'.repeat(1001) }, { rating: 'HELPFUL', userId: 'user-emp2' }]) {
      expect((await put('emp', url, body)).status, JSON.stringify(body).slice(0, 40)).toBe(400);
    }
    expect((await put('emp', '/messages/not-a-uuid/feedback', { rating: 'HELPFUL' })).status).toBe(400);
    expect(store.feedback).toHaveLength(0);
  });

  it('deleting the conversation deletes its feedback', async () => {
    const out = await answerOf('emp');
    await put('emp', `/messages/${out.message.id}/feedback`, { rating: 'HELPFUL', comment: 'ok' });
    expect((await del('emp', `/conversations/${out.conversationId}`)).status).toBe(204);
    expect(store.feedback).toHaveLength(0);
  });

  it('works while AI is disabled (no provider involved)', async () => {
    const out = await answerOf('emp');
    app = build({ provider: null, config: { enabled: false } });
    expect((await put('emp', `/messages/${out.message.id}/feedback`, { rating: 'HELPFUL' })).status).toBe(200);
  });
});

describe('privacy notice terms (provider and retention are part of the version)', () => {
  it('states the processor and the retention period from server configuration', async () => {
    app = build({ config: { retentionDays: 90 } });
    const data = aiNoticeResponseSchema.parse((await get('emp', '/notice')).body).data;
    expect(data).toEqual({ version: aiNoticeVersion({ processorKey: 'groq', retentionDays: 90 }), acknowledgedAt: null, terms: { processor: 'Groq', retentionDays: 90, hrData: false } });
  });

  it('changing the retention period or the provider requires a new acknowledgement before chat', async () => {
    expect((await chat('emp', { message: 'hi' })).status).toBe(200); // acknowledged under the default terms
    app = build({ config: { retentionDays: 30 } });
    expect((await chat('emp', { message: 'hi' })).status).toBe(428);
    app = build({ config: { providerKey: 'other', providerDisplayName: 'Other AI' } });
    expect((await chat('emp', { message: 'hi' })).status).toBe(428);
    const notice = aiNoticeResponseSchema.parse((await get('emp', '/notice')).body).data;
    expect(notice.terms.processor).toBe('Other AI');
    expect((await post('emp', '/notice', { version: notice.version })).status).toBe(200);
    expect((await chat('emp', { message: 'hi' })).status).toBe(200);
  });
});

describe('daily allowance under concurrency', () => {
  /** Starts the requests, waits until the provider holds `admitted` of them, then lets them all finish. */
  async function burst(requests: (() => request.Test)[], admitted: number) {
    provider.hold = [];
    const pending = requests.map((r) => r().then((res) => res));
    for (let i = 0; i < 200 && provider.hold.length < admitted; i++) await new Promise((r) => setTimeout(r, 5));
    // Give refused requests time to answer, then release the admitted ones.
    await new Promise((r) => setTimeout(r, 30));
    const held = provider.hold;
    provider.hold = null;
    held.forEach((release) => release());
    return (await Promise.all(pending)).map((r) => r.status);
  }

  it('simultaneous requests from one user cannot exceed the user allowance', async () => {
    app = build({ config: { dailyUserLimit: 2 } });
    const statuses = await burst(Array.from({ length: 6 }, () => () => chat('emp', { message: 'hi' })), 2);
    expect(statuses.filter((s) => s === 200)).toHaveLength(2);
    expect(statuses.filter((s) => s === 429)).toHaveLength(4);
    expect(store.usage).toHaveLength(2);
    expect((await chat('emp', { message: 'again' })).status).toBe(429);
  });

  it('simultaneous requests from different users cannot exceed the company allowance', async () => {
    app = build({ config: { dailyCompanyLimit: 3 } });
    const who = ['sa', 'hr', 'mgr', 'emp', 'emp2'];
    const statuses = await burst(who.map((w) => () => chat(w, { message: 'hi' })), 3);
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(2);
    expect(store.usage.filter((u) => u.companyId === 'A')).toHaveLength(3);
    expect((await chat('empB', { message: 'other company' })).status).toBe(200); // another company is unaffected
  });

  it('a refused or failed request releases its reservation', async () => {
    app = build({ config: { dailyUserLimit: 2 } });
    provider.queue.push('unavailable');
    expect((await chat('emp', { message: 'fails' })).status).toBe(503); // counted: failed calls can cost tokens
    expect((await chat('emp', { message: 'works' })).status).toBe(200);
    expect((await chat('emp', { message: 'over' })).status).toBe(429);
    expect(store.usage).toHaveLength(2); // nothing stuck in flight
  });
});

describe('client disconnect', () => {
  it('aborts the provider call, records a CANCELLED attempt and stores nothing else', async () => {
    provider.hold = [];
    const req = chat('emp', { message: 'I will close the tab' });
    const done = req.then(
      () => 'answered',
      () => 'aborted',
    );
    for (let i = 0; i < 200 && provider.hold.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(provider.hold).toHaveLength(1);
    req.abort();
    await Promise.race([done, new Promise((r) => setTimeout(r, 1000))]); // superagent may never settle an aborted request
    for (let i = 0; i < 200 && store.usage.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(store.usage).toEqual([expect.objectContaining({ status: 'CANCELLED', userId: 'user-emp', inputTokens: 0, outputTokens: 0 })]);
    expect(store.conversations).toHaveLength(0);
    expect(store.messages).toHaveLength(0);
    expect(store.reservations).toHaveLength(0); // consumed together with the CANCELLED usage row
    provider.hold = null;
    expect((await chat('emp', { message: 'next' })).status).toBe(200); // reservation released
  });
});

describe('write rate limit (feedback, notice, delete)', () => {
  it('limits other AI writes per member and answers 429 RATE_LIMITED', async () => {
    app = build({ config: { writeRatePerMinute: 2 } });
    const answer = (await chat('emp', { message: 'hi' })).body.data.message.id as string;
    expect((await put('emp', `/messages/${answer}/feedback`, { rating: 'HELPFUL' })).status).toBe(200);
    expect((await put('emp', `/messages/${answer}/feedback`, { rating: 'NOT_HELPFUL' })).status).toBe(200);
    const limited = await put('emp', `/messages/${answer}/feedback`, { rating: 'HELPFUL' });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    // Per member: a colleague is not affected, and reads are never limited by it.
    expect((await post('emp2', '/notice', { version: NOTICE })).status).toBe(200);
    expect((await get('emp', '/conversations')).status).toBe(200);
  });
});

describe('GET /ai/status (operations view)', () => {
  it('is for company administrators with ai-usage:read:all only', async () => {
    for (const who of ['hr', 'mgr', 'emp']) expect((await get(who, '/status')).status, who).toBe(403);
    expect((await get('sa', '/status')).status).toBe(200);
  });

  it("reports the state and THIS company's last-24h figures, without endpoints, keys or other tenants' activity", async () => {
    provider.queue.push('Answer.', 'timeout', 'rate_limited');
    await chat('emp', { message: 'one' });
    await chat('emp', { message: 'two' });
    await chat('hr', { message: 'three' });
    await chat('empB', { message: 'company B' }); // must not appear in A's figures
    const res = await get('sa', '/status');
    const data = aiStatusResponseSchema.parse(res.body).data;
    expect(data).toMatchObject({ state: 'ready', provider: 'Groq', noticeVersion: NOTICE, retentionDays: null, hrDataTools: false, inFlight: 0 });
    expect(data.last24h).toMatchObject({ requests: 3, succeeded: 1, timeouts: 1, providerBusy: 1, providerErrors: 0, cancelled: 0 });
    expect(JSON.stringify(res.body)).not.toMatch(/https?:\/\/|api\.groq|key/i);
  });

  it('counts requests being answered right now, for this company only', async () => {
    const status = async () => aiStatusResponseSchema.parse((await get('sa', '/status')).body).data.inFlight;
    provider.hold = [];
    const theirs = chat('empB', { message: 'other company, slow' }).then((r) => r); // supertest starts on then()
    const ours = chat('emp', { message: 'slow one' }).then((r) => r);
    for (let i = 0; i < 200 && provider.hold.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(provider.hold).toHaveLength(2);
    expect(await status()).toBe(1); // company B's request is not counted
    const held = provider.hold;
    provider.hold = null;
    held.forEach((release) => release());
    await Promise.all([ours, theirs]);
    expect(await status()).toBe(0);
  });

  it('distinguishes disabled from degraded', async () => {
    app = build({ provider: null, config: { enabled: false } });
    expect(aiStatusResponseSchema.parse((await get('sa', '/status')).body).data.state).toBe('disabled');
    app = build();
    provider.queue.push('unavailable', 'timeout', 'bad_response');
    for (let i = 0; i < 3; i++) await chat('emp', { message: `try ${i}` });
    expect(aiStatusResponseSchema.parse((await get('sa', '/status')).body).data.state).toBe('degraded');
    await chat('emp', { message: 'recovers' });
    expect(aiStatusResponseSchema.parse((await get('sa', '/status')).body).data.state).toBe('ready');
  });
});

describe('HR data tools in chat (AI_HR_TOOLS_ENABLED)', () => {
  /** A tool that, like the real ones, returns aggregates to the model and a named row only in its card. */
  function toolsApp(config: Partial<AiConfig> = { hrToolsEnabled: true }) {
    const executed: { companyId: string; userId: string; employeeId: string | null }[] = [];
    const tool = {
      name: 'get_absent_employees',
      description: 'test',
      args: z.strictObject({}),
      available: (c: ToolCaller) => c.permissions.includes('attendance:read:all') || c.permissions.includes('attendance:read:team'),
      run: async ({ caller }: { caller: ToolCaller }) => {
        executed.push({ companyId: caller.companyId, userId: caller.userId, employeeId: caller.employeeId });
        return { forModel: { absent: 1 }, source: { label: 'Attendance today', period: '2026-12-01', scope: 'company' as const }, cards: [{ kind: 'table' as const, title: 'Not at work today', columns: [{ key: 'name', label: 'Name' }], rows: [{ name: 'Priya Secretname' }], total: 1, truncated: false }] };
      },
    };
    const run: TenantRunner = (_ctx, fn) => fn(new Proxy({}, { get: () => ({ findFirst: async () => null }) }) as any, { $executeRaw: async () => 0 } as any);
    const toolRunner = createToolRunner({ run, tools: [tool], logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
    const a = createApp({ authProvider: auth, resolveMembership, clock: now, aiRepositories: store.repos, aiProvider: provider, aiToolRunner: toolRunner, aiConfig: { enabled: true, dailyUserLimit: 100, dailyCompanyLimit: 1000, ratePerMinute: 1000, ...config } });
    return { app: a, executed };
  }
  const HR_NOTICE = aiNoticeVersion({ processorKey: 'groq', retentionDays: null, hrData: true });
  const callTool = { content: '', toolCalls: [{ id: 'call-1', name: 'get_absent_employees', arguments: '{}' }] };

  it('the notice version and terms change when the tools are on, so everyone must acknowledge again', async () => {
    const t = toolsApp();
    app = t.app;
    const res = await get('hr', '/notice');
    expect(aiNoticeResponseSchema.parse(res.body).data).toMatchObject({ version: HR_NOTICE, acknowledgedAt: null, terms: { hrData: true } });
    expect((await chat('hr', { message: 'who is absent?' })).status).toBe(428);
    expect(provider.calls).toHaveLength(0);
  });

  it('runs the tool with the caller’s own identity, returns sources and cards, and never sends the names to the provider', async () => {
    const t = toolsApp();
    app = t.app;
    store.acknowledge('A', 'user-hr', HR_NOTICE);
    provider.queue.push(callTool, 'One person is absent today; see the list below.');
    const res = await chat('hr', { message: 'Who is absent today?' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { data } = aiChatResponseSchema.parse(res.body);
    expect(data.type).toBe('hr_insight');
    expect(data.sources).toEqual([expect.objectContaining({ kind: 'get_absent_employees', label: 'Attendance today', scope: 'company', period: '2026-12-01' })]);
    expect(data.message.cards?.[0]).toMatchObject({ kind: 'table', rows: [{ name: 'Priya Secretname' }] });
    expect(data.suggestedQuestions).toEqual([]); // the follow-up's tool is not available in this runner
    expect(t.executed).toEqual([{ companyId: 'A', userId: 'user-hr', employeeId: 'e-hr' }]);
    // Provider saw: the tool offered, then the aggregate result. Never the card's names.
    expect(provider.calls[0]!.tools?.map((d) => d.name)).toEqual(['get_absent_employees']);
    expect(JSON.stringify(provider.calls)).not.toContain('Secretname');
    expect(provider.calls[1]!.messages.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'call-1' });
    // One request = one usage row with the tokens of both provider calls.
    expect(store.usage).toEqual([expect.objectContaining({ status: 'SUCCESS', inputTokens: 22, outputTokens: 14 })]);
    // History keeps the cards for the owner; continuing the conversation sends only text to the provider.
    const detail = aiConversationDetailResponseSchema.parse((await get('hr', `/conversations/${data.conversationId}`)).body).data;
    expect(detail.messages[1]).toMatchObject({ role: 'ASSISTANT', sources: [expect.objectContaining({ kind: 'get_absent_employees' })], cards: [expect.objectContaining({ kind: 'table' })] });
    provider.queue.push('Sure.');
    expect((await chat('hr', { message: 'thanks', conversationId: data.conversationId })).status).toBe(200);
    expect(JSON.stringify(provider.calls.at(-1))).not.toContain('Secretname');
  });

  it('offers no tools to a caller whose permissions cover none of them, and a forged call is refused', async () => {
    const t = toolsApp();
    app = t.app;
    store.acknowledge('A', 'user-emp', HR_NOTICE);
    provider.queue.push('I cannot see that.');
    const res = await chat('emp', { message: 'Who is absent today?' });
    expect(res.status).toBe(200);
    expect(provider.calls[0]!.tools).toBeUndefined();
    expect(aiChatResponseSchema.parse(res.body).data).toMatchObject({ type: 'general', sources: [] });
    // A model that names a tool it was never offered gets nothing run and no answer is stored.
    provider.queue.push(callTool);
    const forged = await chat('emp', { message: 'Who is absent today?' });
    expect(forged.status).toBe(502);
    expect(t.executed).toEqual([]);
    expect(store.messages).toHaveLength(2); // only the first exchange
  });

  it('bounds the tool loop: after the last tool round no tools are offered; a model that still asks for one fails cleanly', async () => {
    const t = toolsApp();
    app = t.app;
    store.acknowledge('A', 'user-hr', HR_NOTICE);
    provider.queue.push(callTool, callTool, callTool, callTool);
    const res = await chat('hr', { message: 'loop forever' });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('AI_BAD_RESPONSE');
    expect(provider.calls).toHaveLength(3);
    expect(provider.calls[2]!.tools).toBeUndefined();
    expect(t.executed).toHaveLength(2);
    expect(store.messages).toHaveLength(0); // nothing persisted
    expect(store.usage).toEqual([expect.objectContaining({ status: 'BAD_RESPONSE' })]);
  });

  it('with the flag off, no tools are offered and the notice is unchanged', async () => {
    const t = toolsApp({ hrToolsEnabled: false });
    app = t.app;
    expect(aiNoticeResponseSchema.parse((await get('hr', '/notice')).body).data).toMatchObject({ version: NOTICE, terms: { hrData: false } });
    provider.queue.push('fine', callTool);
    expect((await chat('hr', { message: 'hi' })).status).toBe(200);
    expect(provider.calls[0]!.tools).toBeUndefined();
    expect((await chat('hr', { message: 'forged' })).status).toBe(502);
    expect(t.executed).toEqual([]);
  });
});
