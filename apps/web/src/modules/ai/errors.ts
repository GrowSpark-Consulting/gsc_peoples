import { AI_ERROR_CODES } from '@gsc/contracts';
import { describeApiError } from '@/lib/api-client';
import { ApiError } from '@/modules/employees/errors';

/**
 * Turns any AI request failure into something the UI can show and act on. Messages are written here, not taken from
 * the server, except for codes whose server message is already user-facing (quota: it says whose limit and when it
 * resets). 401 needs no handling: lib/api-client already redirects to sign-in.
 */
export interface AiErrorView {
  message: string;
  /** Worth offering a "Try again" button (transient). */
  retryable: boolean;
  kind: 'disabled' | 'notice' | 'quota' | 'busy' | 'timeout' | 'unavailable' | 'not_found' | 'forbidden' | 'validation' | 'network' | 'auth' | 'unknown';
}

export function describeAiError(e: unknown): AiErrorView {
  if (!(e instanceof ApiError)) return { kind: 'unknown', retryable: true, message: describeApiError(e) };
  switch (e.code) {
    case AI_ERROR_CODES.DISABLED:
      return { kind: 'disabled', retryable: false, message: 'The AI assistant is turned off right now. Everything else in GSC Peoples works as usual.' };
    case AI_ERROR_CODES.NOTICE_REQUIRED:
      return { kind: 'notice', retryable: false, message: 'Please read and accept the AI assistant notice before sending a message.' };
    case AI_ERROR_CODES.QUOTA_EXCEEDED:
      return { kind: 'quota', retryable: false, message: e.message || "Today's AI assistant limit has been reached." };
    case AI_ERROR_CODES.PROVIDER_BUSY:
      return { kind: 'busy', retryable: true, message: 'The AI assistant is busy. Please try again in a moment.' };
    case AI_ERROR_CODES.TIMEOUT:
      return { kind: 'timeout', retryable: true, message: 'The AI assistant took too long to answer. Please try again.' };
    case AI_ERROR_CODES.UNAVAILABLE:
    case AI_ERROR_CODES.BAD_RESPONSE:
      return { kind: 'unavailable', retryable: true, message: 'The AI assistant is temporarily unavailable. Please try again.' };
  }
  if (e.status === 0) return { kind: 'network', retryable: true, message: describeApiError(e) };
  if (e.status === 401) return { kind: 'auth', retryable: false, message: 'Your session has ended. Please sign in again.' };
  if (e.status === 403) return { kind: 'forbidden', retryable: false, message: 'You do not have access to the AI assistant.' };
  if (e.status === 404) return { kind: 'not_found', retryable: false, message: 'This conversation no longer exists.' };
  // POST /ai/notice with a version the server no longer uses (notice text, provider or retention changed).
  if (e.status === 409) return { kind: 'notice', retryable: false, message: 'The AI assistant notice has been updated. Please read the current version.' };
  if (e.status === 429) return { kind: 'busy', retryable: true, message: 'You are sending messages too quickly. Please wait a moment.' };
  if (e.code === 'VALIDATION_ERROR') return { kind: 'validation', retryable: false, message: 'Please enter a message (up to 4,000 characters).' };
  return { kind: 'unknown', retryable: e.status >= 500, message: describeApiError(e) };
}
