// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/modules/employees/errors';
import { apiError, mockApi, uuid } from '@/test/api-mock';
import { deleteConversation, getAiUsage, listConversations, sendChatMessage } from './api';
import { describeAiError } from './errors';
import { useAiChat, useAiConversation, useAiConversations, useDeleteConversation } from './hooks';

const T = '2026-12-01T10:00:00.000Z';
const CONV = uuid();
const msg = (role: 'USER' | 'ASSISTANT', content: string) => ({ id: uuid(), role, content, createdAt: T });
const chatReply = (question: string, answer = 'An answer.', conversationId = CONV) => ({
  body: { data: { conversationId, userMessage: msg('USER', question), message: msg('ASSISTANT', answer), type: 'general', sources: [], suggestedQuestions: [] } },
});
const usageBody = {
  data: { scope: 'self', days: 30, since: T, enabled: true, totals: { requests: 1, succeeded: 1, failed: 0, inputTokens: 5, outputTokens: 3 }, today: { userRequests: 1, userLimit: 30 } },
};

beforeEach(() => {
  document.cookie = 'gsc_csrf=csrf-token';
});
afterEach(() => vi.unstubAllGlobals());

describe('AI API client', () => {
  it('sends only the message (never identity or company), with CSRF on writes and the session cookie', async () => {
    const api = mockApi({ 'POST /ai/chat': chatReply('hi') });
    const out = await sendChatMessage({ message: 'hi' });
    expect(out.message.content).toBe('An answer.');
    const [url, init] = api.stub.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe('http://localhost:4000/api/v1/ai/chat');
    expect(init.credentials).toBe('include');
    expect((init.headers as Record<string, string>)['X-CSRF-Token']).toBe('csrf-token');
    expect(JSON.parse(String(init.body))).toEqual({ message: 'hi' });
    expect(JSON.stringify(init)).not.toMatch(/groq|gsk_|api\.groq/i); // the browser never talks to the provider
  });

  it('lists, reads usage and deletes through the API only', async () => {
    const api = mockApi({
      'GET /ai/conversations': { body: { data: [{ id: CONV, title: 't', createdAt: T, updatedAt: T }], page: { page: 2, pageSize: 20, total: 21 } } },
      'GET /ai/usage': { body: usageBody },
      [`DELETE /ai/conversations/${CONV}`]: { status: 204 },
    });
    expect((await listConversations(2)).page.total).toBe(21);
    expect(api.last('GET /ai/conversations')!.query.get('page')).toBe('2');
    expect((await getAiUsage()).today.userLimit).toBe(30);
    await deleteConversation(CONV);
    expect(api.keys()).toEqual(['GET /ai/conversations', 'GET /ai/usage', `DELETE /ai/conversations/${CONV}`]);
  });

  it('rejects a response that does not match the contract', async () => {
    mockApi({ 'POST /ai/chat': { body: { data: { message: 'free text, wrong shape' } } } });
    await expect(sendChatMessage({ message: 'hi' })).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });

  it('a 401 sends the user to sign in (shared client behaviour)', async () => {
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });
    mockApi({ 'GET /ai/conversations': apiError(401, 'UNAUTHORIZED', 'Authentication required') });
    await expect(listConversations()).rejects.toBeInstanceOf(ApiError);
    expect(replace).toHaveBeenCalledWith('/login');
  });
});

describe('describeAiError', () => {
  it.each([
    [503, 'AI_DISABLED', 'disabled', false],
    [429, 'AI_QUOTA_EXCEEDED', 'quota', false],
    [503, 'AI_PROVIDER_BUSY', 'busy', true],
    [504, 'AI_TIMEOUT', 'timeout', true],
    [503, 'AI_UNAVAILABLE', 'unavailable', true],
    [502, 'AI_BAD_RESPONSE', 'unavailable', true],
    [403, 'FORBIDDEN', 'forbidden', false],
    [404, 'NOT_FOUND', 'not_found', false],
    [401, 'UNAUTHORIZED', 'auth', false],
    [429, 'RATE_LIMITED', 'busy', true],
    [400, 'VALIDATION_ERROR', 'validation', false],
    [0, 'NETWORK_ERROR', 'network', true],
    [500, 'INTERNAL_ERROR', 'unknown', true],
  ])('%i %s -> %s (retryable=%s)', (status, code, kind, retryable) => {
    const view = describeAiError(new ApiError(status, code, 'server text'));
    expect(view).toMatchObject({ kind, retryable });
    expect(view.message.length).toBeGreaterThan(0);
  });

  it('shows the server message only for quota (it names whose limit), never provider details otherwise', () => {
    expect(describeAiError(new ApiError(429, 'AI_QUOTA_EXCEEDED', "Your company has reached today's limit.")).message).toBe("Your company has reached today's limit.");
    expect(describeAiError(new ApiError(503, 'AI_UNAVAILABLE', 'groq 401 invalid_api_key')).message).not.toMatch(/groq|key/);
  });
});

describe('data hooks: loading, success and error states', () => {
  it('useAiConversations goes loading -> success', async () => {
    mockApi({ 'GET /ai/conversations': { body: { data: [], page: { page: 1, pageSize: 20, total: 0 } } } });
    const { result } = renderHook(() => useAiConversations());
    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(result.current.status).toBe('success'));
    expect(result.current.data?.page.total).toBe(0);
  });

  it('useAiConversation is idle without an id, and surfaces a 404 as an error', async () => {
    expect(renderHook(() => useAiConversation(null)).result.current.status).toBe('idle');
    mockApi({ [`GET /ai/conversations/${CONV}`]: apiError(404, 'NOT_FOUND', 'Conversation not found') });
    const { result } = renderHook(() => useAiConversation(CONV));
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(describeAiError(result.current.error).kind).toBe('not_found');
  });
});

describe('useAiChat', () => {
  it('shows the question immediately, then replaces it with the confirmed exchange and continues the conversation', async () => {
    let resolve!: () => void;
    const gate = new Promise<void>((r) => (resolve = r));
    const api = mockApi({ 'POST /ai/chat': ({ body }) => chatReply((body as { message: string }).message) });
    api.stub.mockImplementationOnce(async (...args: Parameters<typeof fetch>) => {
      await gate;
      return (api.stub.getMockImplementation() as typeof fetch)(...args);
    });
    const { result } = renderHook(() => useAiChat());

    let sent!: Promise<boolean>;
    act(() => {
      sent = result.current.send('  first  ');
    });
    expect(result.current.pending).toBe(true);
    expect(result.current.messages).toEqual([expect.objectContaining({ role: 'USER', content: 'first', status: 'pending' })]);
    resolve();
    await act(async () => expect(await sent).toBe(true));
    expect(result.current.pending).toBe(false);
    expect(result.current.conversationId).toBe(CONV);
    expect(result.current.messages.map((m) => [m.role, m.content, m.status])).toEqual([
      ['USER', 'first', 'sent'],
      ['ASSISTANT', 'An answer.', 'sent'],
    ]);

    await act(async () => {
      await result.current.send('second');
    });
    expect(api.last('POST /ai/chat')!.body).toEqual({ conversationId: CONV, message: 'second' });
    expect(result.current.messages).toHaveLength(4);
  });

  it('marks the message failed with a friendly error, and retry re-sends it', async () => {
    let fail = true;
    mockApi({ 'POST /ai/chat': ({ body }) => (fail ? apiError(504, 'AI_TIMEOUT', 'slow') : chatReply((body as { message: string }).message)) });
    const { result } = renderHook(() => useAiChat());
    await act(async () => expect(await result.current.send('question')).toBe(false));
    expect(result.current.error).toMatchObject({ kind: 'timeout', retryable: true });
    expect(result.current.messages).toEqual([expect.objectContaining({ content: 'question', status: 'failed' })]);

    fail = false;
    await act(async () => expect(await result.current.retry()).toBe(true));
    expect(result.current.error).toBeNull();
    expect(result.current.messages.map((m) => m.status)).toEqual(['sent', 'sent']);
  });

  it('ignores empty input and never sends twice at once', async () => {
    const api = mockApi({ 'POST /ai/chat': chatReply('x') });
    const { result } = renderHook(() => useAiChat());
    await act(async () => expect(await result.current.send('   ')).toBe(false));
    await act(async () => {
      await Promise.all([result.current.send('x'), result.current.send('x')]);
    });
    expect(api.keys().filter((k) => k === 'POST /ai/chat')).toHaveLength(1);
  });

  it('load() opens an existing conversation and reset() starts a new one', async () => {
    const api = mockApi({ 'POST /ai/chat': chatReply('new', 'fresh', uuid()) });
    const { result } = renderHook(() => useAiChat());
    act(() => result.current.load(CONV, [msg('USER', 'old'), msg('ASSISTANT', 'old answer')]));
    expect(result.current.conversationId).toBe(CONV);
    expect(result.current.messages).toHaveLength(2);
    act(() => result.current.reset());
    expect(result.current.messages).toEqual([]);
    await act(async () => {
      await result.current.send('new');
    });
    expect(api.last('POST /ai/chat')!.body).toEqual({ message: 'new' }); // no conversationId after reset
  });
});

describe('useDeleteConversation', () => {
  it('reports success and failure', async () => {
    mockApi({ [`DELETE /ai/conversations/${CONV}`]: { status: 204 }, 'DELETE /ai/conversations/missing': apiError(404, 'NOT_FOUND', 'x') });
    const { result } = renderHook(() => useDeleteConversation());
    await act(async () => expect(await result.current.remove(CONV)).toBe(true));
    await act(async () => expect(await result.current.remove('missing')).toBe(false));
    expect(result.current.error?.kind).toBe('not_found');
  });
});
