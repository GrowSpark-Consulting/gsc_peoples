import {
  aiChatResponseSchema,
  aiConversationDetailResponseSchema,
  aiConversationListResponseSchema,
  aiFeedbackResponseSchema,
  aiNoticeResponseSchema,
  aiStatusResponseSchema,
  aiUsageResponseSchema,
  type AiChatRequest,
  type AiFeedbackRequest,
} from '@gsc/contracts';
import { apiRequest } from '@/lib/api-client';

/**
 * Client for /api/v1/ai. Same security model as every other module (lib/api-client.ts): the httpOnly session cookie
 * authenticates, writes carry the CSRF token, and the browser never sends a user id, role or company id. No AI
 * provider key or endpoint exists in the web app; the browser only ever talks to the GSC Peoples API.
 * Every response is parsed with the shared contract.
 */

export const AI_CONVERSATIONS_PAGE_SIZE = 20;

export const sendChatMessage = (body: AiChatRequest) =>
  apiRequest('/ai/chat', { method: 'POST', body, schema: aiChatResponseSchema }).then((r) => r.data);

export const listConversations = (page = 1, pageSize = AI_CONVERSATIONS_PAGE_SIZE) =>
  apiRequest('/ai/conversations', { query: { page, pageSize }, schema: aiConversationListResponseSchema });

export const getConversation = (id: string) =>
  apiRequest(`/ai/conversations/${encodeURIComponent(id)}`, { schema: aiConversationDetailResponseSchema }).then((r) => r.data);

export const deleteConversation = (id: string) => apiRequest(`/ai/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const getAiUsage = (scope: 'self' | 'company' = 'self', days = 30) =>
  apiRequest('/ai/usage', { query: { scope, days }, schema: aiUsageResponseSchema }).then((r) => r.data);

/** Whether the caller has acknowledged the CURRENT AI privacy notice. The API refuses chat until they have. */
export const getAiNotice = () => apiRequest('/ai/notice', { schema: aiNoticeResponseSchema }).then((r) => r.data);

/**
 * Records the caller's acknowledgement of the notice version this client SHOWED (from getAiNotice). If the notice
 * changed in the meantime the API answers 409 and the client must show the current one.
 */
export const acknowledgeAiNotice = (version: string) =>
  apiRequest('/ai/notice', { method: 'POST', body: { version }, schema: aiNoticeResponseSchema }).then((r) => r.data);

/** Rates one of the caller's own answers; a second call replaces the first. */
export const setMessageFeedback = (messageId: string, body: AiFeedbackRequest) =>
  apiRequest(`/ai/messages/${encodeURIComponent(messageId)}/feedback`, { method: 'PUT', body, schema: aiFeedbackResponseSchema }).then((r) => r.data);

export const clearMessageFeedback = (messageId: string) => apiRequest(`/ai/messages/${encodeURIComponent(messageId)}/feedback`, { method: 'DELETE' });

/** Operations view for Super Admins (ai-usage:read:all): provider state, limits and this company's last 24 hours. */
export const getAiStatus = () => apiRequest('/ai/status', { schema: aiStatusResponseSchema }).then((r) => r.data);
