/**
 * AI module types. The shapes come from the shared Zod contracts (@gsc/contracts/ai.ts), so web and API can never
 * drift; this file only adds client-side state types.
 */
export type {
  AiCard,
  AiChatRequest,
  AiChatResponse,
  AiConversationDetail,
  AiConversationListResponse,
  AiConversationSummary,
  AiErrorCode,
  AiFeedback,
  AiFeedbackRating,
  AiMessage,
  AiNoticeStatus,
  AiSource,
  AiStatus,
  AiUsage,
  AiUsageTotals,
} from '@gsc/contracts';
export { AI_ERROR_CODES, AI_FEEDBACK_COMMENT_MAX_CHARS, AI_MESSAGE_MAX_CHARS, AI_NOTICE_VERSION } from '@gsc/contracts';

import type { AiMessage, AiNoticeStatus } from '@gsc/contracts';

/** What the privacy notice states (processor, retention), as configured on the server. */
export type AiNoticeTerms = AiNoticeStatus['terms'];

/** A message as the chat view holds it: confirmed by the server, or an optimistic copy still in flight / failed. */
export type ChatMessage = AiMessage & {
  status: 'sent' | 'pending' | 'failed';
  /** Follow-up questions the server suggested with this answer (only for answers received in this session). */
  followUps?: string[];
};
