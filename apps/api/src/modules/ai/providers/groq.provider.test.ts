import { describe, expect, it, vi } from 'vitest';
import { AiProviderError } from '../ai.errors';
import { createGroqProvider } from './groq.provider';

const KEY = 'gsk_test_secret_key_value_000000000000';
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const ok = (content: string | null = 'Hello there.', extra: Record<string, unknown> = {}) =>
  json(200, {
    id: 'chatcmpl-1',
    model: 'openai/gpt-oss-20b',
    choices: [{ index: 0, message: { role: 'assistant', content, reasoning: 'HIDDEN CHAIN OF THOUGHT' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 42, completion_tokens: 9, total_tokens: 51 },
    ...extra,
  });

function provider(fetchImpl: typeof fetch, timeoutMs = 2000) {
  return createGroqProvider({ apiKey: KEY, model: 'openai/gpt-oss-20b', baseUrl: 'https://api.groq.test/openai/v1/', timeoutMs, fetchImpl, sleep: () => Promise.resolve() });
}
const request = { messages: [{ role: 'user' as const, content: 'hi' }], maxOutputTokens: 100 };

async function failure(p: Promise<unknown>): Promise<AiProviderError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AiProviderError);
    const err = e as AiProviderError;
    expect(err.message).not.toContain(KEY); // never the secret
    expect(JSON.stringify(err.details)).not.toContain(KEY);
    return err;
  }
  throw new Error('expected a failure');
}

describe('Groq provider', () => {
  it('posts an OpenAI-compatible request server-side and returns the answer, model and token usage', async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, _init?: RequestInit) => Promise.resolve(ok()));
    const result = await provider(fetchImpl as unknown as typeof fetch).complete(request);
    expect(result).toEqual({ content: 'Hello there.', toolCalls: [], model: 'openai/gpt-oss-20b', usage: { inputTokens: 42, outputTokens: 9 }, finishReason: 'stop' });
    expect(JSON.stringify(result)).not.toContain('HIDDEN'); // reasoning is dropped

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe('https://api.groq.test/openai/v1/chat/completions');
    expect(init!.method).toBe('POST');
    expect((init!.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(String(init!.body));
    expect(body).toMatchObject({ model: 'openai/gpt-oss-20b', max_completion_tokens: 100, stream: false, messages: request.messages });
    expect(JSON.stringify(body)).not.toContain(KEY); // the key is only in the header
  });

  it('reports usage as null when the provider omits it', async () => {
    const res = json(200, { choices: [{ message: { content: 'x' }, finish_reason: 'stop' }] });
    expect((await provider(() => Promise.resolve(res)).complete(request)).usage).toBeNull();
  });

  it('classifies an invalid API key (401) as auth, without retrying', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json(401, { error: { message: `Invalid API Key ${KEY}`, type: 'invalid_request_error', code: 'invalid_api_key' } })));
    const err = await failure(provider(fetchImpl).complete(request));
    expect(err.kind).toBe('auth');
    expect(err.details).toMatchObject({ status: 401, providerCode: 'invalid_api_key' });
    expect(err.message).not.toContain('Invalid API Key'); // the provider's free text is not propagated
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('classifies 429 as rate_limited with Retry-After, without retrying', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json(429, { error: { code: 'rate_limit_exceeded' } }, { 'retry-after': '12' })));
    const err = await failure(provider(fetchImpl).complete(request));
    expect(err.kind).toBe('rate_limited');
    expect(err.details.retryAfterSeconds).toBe(12);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('times out when the provider does not answer within the deadline', async () => {
    const hang = (_u: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    const err = await failure(provider(hang, 50).complete(request));
    expect(err.kind).toBe('timeout');
  });

  it.each([
    ['not JSON', () => json(200, '<html>oops</html>')],
    ['no choices', () => json(200, { choices: [] })],
    ['wrong shape', () => json(200, { choices: [{ text: 'legacy' }] })],
    ['empty content (all tokens spent on reasoning)', () => ok(null)],
    ['whitespace-only content', () => ok('   ')],
  ])('classifies a malformed response (%s) as bad_response', async (_name, make) => {
    const err = await failure(provider(() => Promise.resolve(make())).complete(request));
    expect(err.kind).toBe('bad_response');
  });

  it('retries a transient 5xx once and then succeeds', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(503, { error: { type: 'service_unavailable' } })).mockResolvedValueOnce(ok('Recovered.'));
    expect((await provider(fetchImpl as unknown as typeof fetch).complete(request)).content).toBe('Recovered.');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('classifies a provider that stays down (5xx or network) as unavailable after a bounded retry', async () => {
    const down = vi.fn(() => Promise.resolve(json(502, {})));
    expect((await failure(provider(down).complete(request))).kind).toBe('unavailable');
    expect(down).toHaveBeenCalledTimes(2);

    const offline = vi.fn(() => Promise.reject(new TypeError('fetch failed')));
    expect((await failure(provider(offline).complete(request))).kind).toBe('unavailable');
    expect(offline).toHaveBeenCalledTimes(2);
  });

  it('classifies other 4xx (bad model, context too long) as bad_request', async () => {
    const err = await failure(provider(() => Promise.resolve(json(400, { error: { code: 'context_length_exceeded' } }))).complete(request));
    expect(err.kind).toBe('bad_request');
    expect(err.details.providerCode).toBe('context_length_exceeded');
  });

  it('refuses to start without an API key', () => {
    expect(() => createGroqProvider({ apiKey: '', model: 'm', baseUrl: 'https://x', timeoutMs: 1000 })).toThrow(/API key/);
  });
  it('caller cancellation: refuses before calling when already aborted, aborts an in-flight call, and never retries', async () => {
    const before = vi.fn(() => Promise.resolve(ok()));
    const aborted = AbortSignal.abort();
    expect((await failure(provider(before as unknown as typeof fetch).complete({ ...request, signal: aborted }))).kind).toBe('cancelled');
    expect(before).not.toHaveBeenCalled();

    const controller = new AbortController();
    const hanging = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })),
    );
    const pending = provider(hanging as unknown as typeof fetch, 10_000).complete({ ...request, signal: controller.signal });
    controller.abort();
    const err = await failure(pending);
    expect(err.kind).toBe('cancelled');
    expect(hanging).toHaveBeenCalledTimes(1); // no retry after a cancellation
  });

  it('a cancellation is not reported as a timeout, and the deadline still applies without a caller signal', async () => {
    const hanging = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })),
    );
    const err = await failure(provider(hanging as unknown as typeof fetch, 50).complete({ ...request, signal: new AbortController().signal }));
    expect(err.kind).toBe('timeout');
  });
});

describe('Groq provider: tool calling', () => {
  const def = { name: 'get_employee_statistics', description: 'Headcount', parameters: { type: 'object', properties: {}, additionalProperties: false } };
  const toolCallResponse = (calls: unknown[]) =>
    json(200, { model: 'openai/gpt-oss-20b', choices: [{ message: { role: 'assistant', content: null, tool_calls: calls }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 3 } });

  it('offers tools in the OpenAI-compatible format and returns the requested calls', async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(toolCallResponse([{ id: 'call_1', type: 'function', function: { name: 'get_employee_statistics', arguments: '{}' } }])),
    );
    const result = await provider(fetchImpl as unknown as typeof fetch).complete({ ...request, tools: [def] });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body));
    expect(body.tools).toEqual([{ type: 'function', function: def }]);
    expect(body.tool_choice).toBe('auto');
    expect(result).toMatchObject({ content: '', toolCalls: [{ id: 'call_1', name: 'get_employee_statistics', arguments: '{}' }], finishReason: 'tool_calls' });
  });

  it('sends no tool fields when no tools are offered (request unchanged)', async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, _init?: RequestInit) => Promise.resolve(ok()));
    await provider(fetchImpl as unknown as typeof fetch).complete({ ...request, tools: [] });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body));
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('tool_choice');
  });

  it('maps assistant tool calls and tool results to the wire format', async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, _init?: RequestInit) => Promise.resolve(ok('done')));
    await provider(fetchImpl as unknown as typeof fetch).complete({
      maxOutputTokens: 100,
      messages: [
        { role: 'user', content: 'how many?' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'get_employee_statistics', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'call_1', content: '{"currentEmployees":4}' },
      ],
    });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body));
    expect(body.messages.slice(1)).toEqual([
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_employee_statistics', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '{"currentEmployees":4}' },
    ]);
  });

  it('keeps at most 4 tool calls from one response; malformed tool calls are a bad response', async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ id: `c${i}`, function: { name: 'get_employee_statistics', arguments: '{}' } }));
    const r = await provider((() => Promise.resolve(toolCallResponse(many))) as unknown as typeof fetch).complete({ ...request, tools: [def] });
    expect(r.toolCalls).toHaveLength(4);
    const bad = await failure(provider((() => Promise.resolve(toolCallResponse([{ id: '', function: { name: 'x' } }]))) as unknown as typeof fetch).complete({ ...request, tools: [def] }));
    expect(bad.kind).toBe('bad_response');
  });
});
