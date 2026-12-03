import { AI_ERROR_CODES, type AiErrorCode } from '@gsc/contracts';
import { AppError } from '../../shared/errors';

/**
 * Provider failure, classified. Raised by providers only; the service turns it into an `AiError` for the client.
 * `message` is for server logs and never contains the API key, the prompt or the provider's response body.
 */
export type AiProviderErrorKind =
  | 'auth' // the provider rejected our credentials (401/403)
  | 'rate_limited' // the provider is throttling this deployment (429)
  | 'timeout' // no answer within AI_REQUEST_TIMEOUT_MS
  | 'unavailable' // network failure or 5xx after retries
  | 'bad_request' // the provider refused the request (400/404/413/422): a bug or an over-long context
  | 'bad_response' // 2xx with a body we cannot use (malformed, no choices, empty content)
  | 'cancelled'; // the caller aborted (client disconnected); never retried

export class AiProviderError extends Error {
  constructor(
    public readonly kind: AiProviderErrorKind,
    message: string,
    public readonly details: { status?: number; providerCode?: string; retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.name = 'AiProviderError';
  }
}

/** Client-facing AI error: a normal `AppError` (standard error body) plus an optional Retry-After. */
export class AiError extends AppError {
  constructor(
    statusCode: number,
    code: AiErrorCode,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(statusCode, code, message);
  }

  static disabled() {
    return new AiError(503, AI_ERROR_CODES.DISABLED, 'The AI assistant is not available right now. All other features work normally.');
  }

  static noticeRequired() {
    return new AiError(428, AI_ERROR_CODES.NOTICE_REQUIRED, 'Please read and acknowledge the AI assistant notice before sending a message.');
  }

  static quota(message: string, retryAfterSeconds: number) {
    return new AiError(429, AI_ERROR_CODES.QUOTA_EXCEEDED, message, retryAfterSeconds);
  }

  /** Never exposes the provider's own message: it may quote configuration or request details. */
  static fromProvider(e: AiProviderError): AiError {
    switch (e.kind) {
      case 'rate_limited':
        return new AiError(503, AI_ERROR_CODES.PROVIDER_BUSY, 'The AI assistant is busy. Please try again in a moment.', e.details.retryAfterSeconds ?? 30);
      case 'timeout':
        return new AiError(504, AI_ERROR_CODES.TIMEOUT, 'The AI assistant took too long to answer. Please try again.');
      case 'bad_response':
        return new AiError(502, AI_ERROR_CODES.BAD_RESPONSE, 'The AI assistant returned an answer that could not be used. Please try again.');
      case 'cancelled':
        // The client has gone away; nobody reads this answer. Kept generic like every other provider failure.
        return new AiError(503, AI_ERROR_CODES.UNAVAILABLE, 'The request was cancelled before the AI assistant answered.');
      case 'bad_request':
        return new AiError(502, AI_ERROR_CODES.UNAVAILABLE, 'The AI assistant could not process this request. Try a shorter question or a new conversation.');
      case 'auth':
      case 'unavailable':
      default:
        return new AiError(503, AI_ERROR_CODES.UNAVAILABLE, 'The AI assistant is temporarily unavailable. All other features work normally.');
    }
  }
}
