import { z } from 'zod';
import { AiProviderError } from '../ai.errors';
import type { AiChatTurn, AiCompletion, AiCompletionRequest, AiProvider } from './ai-provider';

/**
 * Groq Cloud through its OpenAI-compatible Chat Completions endpoint (`POST {baseUrl}/chat/completions`).
 * Plain `fetch`, no SDK dependency.
 *
 * - The API key lives only in this closure and the Authorization header. It is never logged, never put in an error
 *   message and never returned to callers.
 * - One deadline (AI_REQUEST_TIMEOUT_MS) covers every attempt, so retries can never stretch a request past it.
 * - Transient failures (network, 5xx) are retried at most `maxRetries` times with a short backoff. 4xx is never
 *   retried; a 429 is surfaced immediately with the provider's Retry-After so the client can back off.
 * - The response envelope is validated with Zod. The model's `reasoning` field (gpt-oss) is ignored on purpose:
 *   it is never stored or shown.
 * - `request.signal` (client disconnected) aborts the in-flight HTTP call at once and is never retried; it is reported
 *   as `cancelled`, distinct from the provider's own deadline (`timeout`).
 */

/** Tool calls accepted from one response; extra calls are dropped (the service also bounds rounds). */
export const MAX_TOOL_CALLS_PER_RESPONSE = 4;

/** Provider-neutral turn -> OpenAI-compatible chat message. Plain turns are sent unchanged. */
function toWire(turn: AiChatTurn): Record<string, unknown> {
  if (turn.role === 'tool') return { role: 'tool', tool_call_id: turn.toolCallId, content: turn.content };
  if (turn.role === 'assistant' && turn.toolCalls?.length) {
    return {
      role: 'assistant',
      content: turn.content || null,
      tool_calls: turn.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })),
    };
  }
  return { role: turn.role, content: turn.content };
}

export interface GroqProviderOptions {
  apiKey: string;
  model: string;
  baseUrl: string;
  timeoutMs: number;
  maxRetries?: number;
  temperature?: number;
  /** Test seams. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Only the fields the service uses. Unknown fields are allowed (the provider adds new ones over time). */
const completionSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
          tool_calls: z
            .array(z.object({ id: z.string().min(1).max(100), function: z.object({ name: z.string().min(1).max(64), arguments: z.string().max(20_000).default('{}') }) }))
            .nullable()
            .optional(),
        }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative().optional(),
      completion_tokens: z.number().int().nonnegative().optional(),
    })
    .nullable()
    .optional(),
});

const errorBodySchema = z.object({ error: z.object({ code: z.unknown().optional(), type: z.unknown().optional() }).partial() }).partial();

/** Short, safe provider error code for logs (never the provider's free-text message). */
async function providerCode(res: Response): Promise<string | undefined> {
  try {
    const parsed = errorBodySchema.safeParse(await res.json());
    const raw = parsed.success ? (parsed.data.error?.code ?? parsed.data.error?.type) : undefined;
    return typeof raw === 'string' ? raw.replace(/[^\w.-]/g, '').slice(0, 60) || undefined : undefined;
  } catch {
    return undefined;
  }
}

function retryAfterSeconds(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(3600, Math.ceil(seconds));
  const date = Date.parse(raw);
  return Number.isNaN(date) ? undefined : Math.min(3600, Math.max(0, Math.ceil((date - Date.now()) / 1000)));
}

export function createGroqProvider(options: GroqProviderOptions): AiProvider {
  const { apiKey, model, timeoutMs } = options;
  if (!apiKey) throw new Error('Groq provider requires an API key');
  const endpoint = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const maxRetries = options.maxRetries ?? 1;
  const doFetch = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  async function complete(request: AiCompletionRequest): Promise<AiCompletion> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const caller = request.signal;
    const signal = caller ? AbortSignal.any([deadline, caller]) : deadline;
    const cancelled = () => new AiProviderError('cancelled', 'The caller cancelled the AI request');
    if (caller?.aborted) throw cancelled();
    const tools = request.tools?.length
      ? { tools: request.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })), tool_choice: 'auto' }
      : {};
    const body = JSON.stringify({
      model,
      messages: request.messages.map(toWire),
      max_completion_tokens: request.maxOutputTokens,
      temperature: options.temperature ?? 0.2,
      stream: false,
      ...tools,
    });
    const timedOut = () => new AiProviderError('timeout', `Groq did not answer within ${timeoutMs} ms`);

    let last: AiProviderError | undefined;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        await sleep(250 * attempt);
        if (caller?.aborted) throw cancelled();
        if (deadline.aborted) throw timedOut();
      }
      let res: Response;
      try {
        res = await doFetch(endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body,
          signal,
        });
      } catch {
        if (caller?.aborted) throw cancelled();
        if (deadline.aborted) throw timedOut();
        last = new AiProviderError('unavailable', 'Groq could not be reached (network error)');
        continue;
      }

      if (res.status === 401 || res.status === 403) {
        throw new AiProviderError('auth', `Groq rejected the credentials (HTTP ${res.status})`, { status: res.status, providerCode: await providerCode(res) });
      }
      if (res.status === 429) {
        throw new AiProviderError('rate_limited', 'Groq is rate limiting this deployment (HTTP 429)', {
          status: 429,
          providerCode: await providerCode(res),
          retryAfterSeconds: retryAfterSeconds(res),
        });
      }
      if (res.status >= 500) {
        last = new AiProviderError('unavailable', `Groq failed (HTTP ${res.status})`, { status: res.status, providerCode: await providerCode(res) });
        continue;
      }
      if (!res.ok) {
        throw new AiProviderError('bad_request', `Groq refused the request (HTTP ${res.status})`, { status: res.status, providerCode: await providerCode(res) });
      }

      let json: unknown;
      try {
        json = await res.json();
      } catch {
        if (caller?.aborted) throw cancelled();
        if (deadline.aborted) throw timedOut();
        throw new AiProviderError('bad_response', 'Groq returned a body that is not JSON', { status: res.status });
      }
      const parsed = completionSchema.safeParse(json);
      if (!parsed.success) throw new AiProviderError('bad_response', 'Groq returned an unexpected response shape', { status: res.status });

      const choice = parsed.data.choices[0]!;
      const content = choice.message.content?.trim() ?? '';
      const toolCalls = (choice.message.tool_calls ?? []).slice(0, MAX_TOOL_CALLS_PER_RESPONSE).map((c) => ({ id: c.id, name: c.function.name, arguments: c.function.arguments }));
      if (!content && toolCalls.length === 0) {
        // gpt-oss can spend the whole output budget on reasoning and return no answer text.
        throw new AiProviderError('bad_response', `Groq returned no answer text (finish_reason=${choice.finish_reason ?? 'unknown'})`, { status: res.status });
      }
      const usage = parsed.data.usage;
      return {
        content,
        toolCalls,
        model: parsed.data.model ?? model,
        usage:
          usage && (usage.prompt_tokens !== undefined || usage.completion_tokens !== undefined)
            ? { inputTokens: usage.prompt_tokens ?? 0, outputTokens: usage.completion_tokens ?? 0 }
            : null,
        finishReason: choice.finish_reason ?? null,
      };
    }
    throw last ?? new AiProviderError('unavailable', 'Groq request failed');
  }

  return { name: 'groq', model, complete };
}
