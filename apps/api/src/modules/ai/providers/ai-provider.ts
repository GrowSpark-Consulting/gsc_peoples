/**
 * Provider abstraction. The service depends only on this interface, so the model vendor can change (or a fake can be
 * injected in tests) without touching business logic. Implementations run server-side only and must throw
 * `AiProviderError` (ai.errors.ts) for every failure.
 */

/** A tool call the model asked for. `arguments` is the model's raw JSON text: untrusted until validated. */
export interface AiToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type AiChatTurn =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: AiToolCall[] }
  /** The server's result for one tool call, sent back to the model. */
  | { role: 'tool'; toolCallId: string; content: string };

/** A tool the model may ask for. The server decides what (if anything) a call returns. */
export interface AiToolDefinition {
  name: string;
  description: string;
  /** JSON Schema of the arguments object. */
  parameters: Record<string, unknown>;
}

export interface AiCompletionRequest {
  messages: AiChatTurn[];
  maxOutputTokens: number;
  /** Tools offered for this call. Absent or empty: the model must answer in text. */
  tools?: AiToolDefinition[];
  /**
   * Caller cancellation (e.g. the browser disconnected). Implementations must stop work as soon as it aborts and
   * throw `AiProviderError('cancelled')`, never retry after it. Independent of the provider's own deadline.
   */
  signal?: AbortSignal;
}

export interface AiTokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface AiCompletion {
  /** Answer text (never the model's hidden reasoning). Non-empty unless `toolCalls` is non-empty. */
  content: string;
  /** Tool calls requested instead of (or alongside) an answer. Empty when the model answered. */
  toolCalls: AiToolCall[];
  /** Model id reported by the provider (falls back to the requested one). */
  model: string;
  /** Null when the provider did not report usage. */
  usage: AiTokenUsage | null;
  /** e.g. "stop" or "length" (answer truncated at the output limit). */
  finishReason: string | null;
}

export interface AiProvider {
  /** Stable machine key, e.g. "groq". Part of the privacy-notice version, so changing provider forces re-acknowledgement. */
  readonly name: string;
  /** Configured model id, used for metering when a call fails before the provider reports one. */
  readonly model: string;
  complete(request: AiCompletionRequest): Promise<AiCompletion>;
}
