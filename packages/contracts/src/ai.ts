import { z } from 'zod';

/**
 * AI Intelligence module contracts (AI PRD section 7), shared by the API and the web app.
 *
 * Envelope follows the existing API convention (`{ data }` on success, `{ error }` on failure, see api.ts), not
 * the PRD's `{ success, data }` example: one response shape across the whole API. The client never supplies a
 * user id, role or company id; the server derives all of them from the validated session membership.
 */

/** Longest user message accepted by POST /ai/chat (characters, after trimming). */
export const AI_MESSAGE_MAX_CHARS = 4000;

/** Error codes the AI endpoints add to the standard error body. */
export const AI_ERROR_CODES = {
  /** AI_ENABLED=false, or the provider is not configured. Normal HR features keep working. */
  DISABLED: 'AI_DISABLED',
  /** The caller or the company used up today's AI allowance (AI_DAILY_USER_LIMIT / AI_DAILY_COMPANY_LIMIT). */
  QUOTA_EXCEEDED: 'AI_QUOTA_EXCEEDED',
  /** The provider is rate limiting this deployment. Retry later (Retry-After is set when known). */
  PROVIDER_BUSY: 'AI_PROVIDER_BUSY',
  /** The provider did not answer in time (AI_REQUEST_TIMEOUT_MS). */
  TIMEOUT: 'AI_TIMEOUT',
  /** The provider is unreachable, misconfigured or failing. Details are logged server-side only. */
  UNAVAILABLE: 'AI_UNAVAILABLE',
  /** The provider answered with something the server could not use (empty or malformed). */
  BAD_RESPONSE: 'AI_BAD_RESPONSE',
  /** Chat refused (HTTP 428) until the caller acknowledges the current AI privacy notice (AI_NOTICE_VERSION). */
  NOTICE_REQUIRED: 'AI_NOTICE_REQUIRED',
} as const;
export type AiErrorCode = (typeof AI_ERROR_CODES)[keyof typeof AI_ERROR_CODES];

const id = z.string().min(1).max(64);

// ---------------------------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------------------------

export const aiChatRequestSchema = z.strictObject({
  /** Continue an existing conversation the caller owns. Omit to start a new one. */
  conversationId: z.uuid().optional(),
  message: z.string().trim().min(1, 'Message is required').max(AI_MESSAGE_MAX_CHARS),
});
export type AiChatRequest = z.infer<typeof aiChatRequestSchema>;

export const aiConversationListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});
export type AiConversationListQuery = z.infer<typeof aiConversationListQuerySchema>;

export const aiConversationParamsSchema = z.object({ id: z.uuid() });

export const AI_USAGE_SCOPES = ['self', 'company'] as const;
export const aiUsageQuerySchema = z.object({
  /** `company` requires `ai-usage:read:all`. */
  scope: z.enum(AI_USAGE_SCOPES).default('self'),
  days: z.coerce.number().int().min(1).max(90).default(30),
});
export type AiUsageQuery = z.infer<typeof aiUsageQuerySchema>;

// ---------------------------------------------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------------------------------------------

export const AI_MESSAGE_ROLES = ['USER', 'ASSISTANT'] as const;
export const aiMessageRoleSchema = z.enum(AI_MESSAGE_ROLES);

/** Who the figures behind an answer cover, as resolved by the server from the caller's permissions. */
export const AI_DATA_SCOPES = ['company', 'team', 'self'] as const;

/** Reference to company data an answer was built from (one per HR data tool call). */
export const aiSourceSchema = z.object({
  /** Tool name, e.g. `get_absent_employees`. */
  kind: z.string().min(1).max(40),
  /** Human description, e.g. "Attendance today". */
  label: z.string().min(1).max(200),
  /** Reporting period in plain words or ISO dates, e.g. "2026-12-01 to 2026-12-31". */
  period: z.string().max(80).optional(),
  scope: z.enum(AI_DATA_SCOPES).optional(),
  /** When the server ran the query (ISO timestamp): data freshness. */
  generatedAt: z.string().optional(),
});
export type AiSource = z.infer<typeof aiSourceSchema>;

const cardValue = z.union([z.string().max(300), z.number(), z.null()]);

/**
 * Structured result shown under an answer. Built by the SERVER from the authorised query result, never by the model,
 * and never sent to the AI provider: names in a table reach the browser of an authorised user only.
 */
export const aiCardSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('metrics'),
    title: z.string().min(1).max(120),
    items: z.array(z.object({ label: z.string().min(1).max(80), value: z.union([z.number(), z.string().max(80)]), unit: z.string().max(20).optional() })).max(12),
  }),
  z.object({
    kind: z.literal('table'),
    title: z.string().min(1).max(120),
    columns: z.array(z.object({ key: z.string().min(1).max(40), label: z.string().min(1).max(60) })).min(1).max(8),
    rows: z.array(z.record(z.string(), cardValue)).max(100),
    /** Rows matching the query; more than `rows.length` when the table was cut at its row limit. */
    total: z.number().int().min(0),
    truncated: z.boolean(),
  }),
]);
export type AiCard = z.infer<typeof aiCardSchema>;

export const aiMessageSchema = z.object({
  id,
  role: aiMessageRoleSchema,
  content: z.string(),
  createdAt: z.string(),
  /** The caller's rating of an ASSISTANT message (conversation detail only); absent or null when unrated. */
  feedback: z.enum(['HELPFUL', 'NOT_HELPFUL']).nullable().optional(),
  /** ASSISTANT answers built from HR data: what they were built from, and the server-computed results. */
  sources: z.array(aiSourceSchema).max(10).optional(),
  cards: z.array(aiCardSchema).max(8).optional(),
});
export type AiMessage = z.infer<typeof aiMessageSchema>;

export const aiConversationSummarySchema = z.object({
  id,
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AiConversationSummary = z.infer<typeof aiConversationSummarySchema>;

export const AI_RESPONSE_TYPES = ['general', 'hr_insight', 'limitation'] as const;

export const aiChatResponseSchema = z.object({
  data: z.object({
    conversationId: id,
    /** The persisted user message, so the client can reconcile its optimistic copy. */
    userMessage: aiMessageSchema,
    message: aiMessageSchema,
    type: z.enum(AI_RESPONSE_TYPES),
    sources: z.array(aiSourceSchema).max(20),
    suggestedQuestions: z.array(z.string().max(200)).max(5),
  }),
});
export type AiChatResponse = z.infer<typeof aiChatResponseSchema>;

export const aiConversationListResponseSchema = z.object({
  data: z.array(aiConversationSummarySchema),
  page: z.object({ page: z.number().int(), pageSize: z.number().int(), total: z.number().int() }),
});
export type AiConversationListResponse = z.infer<typeof aiConversationListResponseSchema>;

export const aiConversationDetailResponseSchema = z.object({
  data: aiConversationSummarySchema.extend({ messages: z.array(aiMessageSchema) }),
});
export type AiConversationDetail = z.infer<typeof aiConversationDetailResponseSchema>['data'];

const usageTotals = z.object({
  requests: z.number().int().min(0),
  succeeded: z.number().int().min(0),
  failed: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
});
export type AiUsageTotals = z.infer<typeof usageTotals>;

export const aiUsageResponseSchema = z.object({
  data: z.object({
    scope: z.enum(AI_USAGE_SCOPES),
    days: z.number().int(),
    /** Start of the reporting window (ISO timestamp, UTC). */
    since: z.string(),
    totals: usageTotals,
    today: z.object({
      /** Requests counted against the daily allowance since 00:00 UTC. */
      userRequests: z.number().int().min(0),
      userLimit: z.number().int().min(0),
      /** Only present for scope=company. */
      companyRequests: z.number().int().min(0).optional(),
      companyLimit: z.number().int().min(0).optional(),
    }),
    enabled: z.boolean(),
  }),
});
export type AiUsage = z.infer<typeof aiUsageResponseSchema>['data'];

// ---------------------------------------------------------------------------------------------------------------
// Sprint 2: privacy notice acknowledgement and answer feedback
// ---------------------------------------------------------------------------------------------------------------

/**
 * Date of the current AI privacy-notice TEXT. Bump it (ISO date) whenever the wording changes materially.
 *
 * What a user acknowledges is the EFFECTIVE version, `aiNoticeVersion(...)`: this date plus the terms the server is
 * configured with (which provider processes messages, how long conversations are kept). Changing any of them, by a
 * code change or by an operator changing AI_PROVIDER / AI_CONVERSATION_RETENTION_DAYS, produces a new version, and
 * the API refuses chat (428 AI_NOTICE_REQUIRED) until the user acknowledges it. A client cannot skip or forge it.
 *
 * An acknowledgement records that this user saw the notice. It is NOT company approval for processing employee
 * information with an external provider; that is a separate, outstanding decision (docs/ai, blocker B2).
 */
export const AI_NOTICE_VERSION = '2026-12-03';

/** Format of an effective notice version, e.g. `2026-12-03+groq.r90` or `2026-12-03+groq.rnone`. */
export const AI_NOTICE_VERSION_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}(\+[a-z0-9]{1,20}\.r([0-9]{1,5}|none)(\.hr)?)?$/;

/**
 * `hrData`: HR data tools are enabled (AI_HR_TOOLS_ENABLED), so aggregate HR figures within the user's own access are
 * sent to the processor. Adds `.hr`, e.g. `2026-12-03+groq.rnone.hr`; switching the tools on or off is a new version.
 */
export function aiNoticeVersion(terms: { processorKey: string; retentionDays: number | null; hrData?: boolean }, textVersion: string = AI_NOTICE_VERSION): string {
  return `${textVersion}+${terms.processorKey}.r${terms.retentionDays ?? 'none'}${terms.hrData ? '.hr' : ''}`;
}

export const aiNoticeAcknowledgeRequestSchema = z.strictObject({
  /** The effective version the client displayed (from GET /ai/notice). Must equal the server's current one. */
  version: z.string().max(60).regex(AI_NOTICE_VERSION_PATTERN),
});
export type AiNoticeAcknowledgeRequest = z.infer<typeof aiNoticeAcknowledgeRequestSchema>;

export const aiNoticeResponseSchema = z.object({
  data: z.object({
    /** Effective version to acknowledge (see aiNoticeVersion). */
    version: z.string(),
    /** When the caller acknowledged THIS version, or null. */
    acknowledgedAt: z.string().nullable(),
    /** The facts the notice text states. They come from the server configuration, never from the client. */
    terms: z.object({
      /** Who processes the messages, e.g. "Groq". */
      processor: z.string().min(1).max(60),
      /** Days after the last message when a conversation is deleted automatically; null = kept until the user deletes it. */
      retentionDays: z.number().int().min(1).nullable(),
      /** HR data tools are on: the notice must say which HR figures are sent (aggregates, never names). */
      hrData: z.boolean(),
    }),
  }),
});
export type AiNoticeStatus = z.infer<typeof aiNoticeResponseSchema>['data'];

export const AI_FEEDBACK_RATINGS = ['HELPFUL', 'NOT_HELPFUL'] as const;
export const aiFeedbackRatingSchema = z.enum(AI_FEEDBACK_RATINGS);
export type AiFeedbackRating = z.infer<typeof aiFeedbackRatingSchema>;
export const AI_FEEDBACK_COMMENT_MAX_CHARS = 1000;

export const aiFeedbackParamsSchema = z.object({ messageId: z.uuid() });

export const aiFeedbackRequestSchema = z.strictObject({
  rating: aiFeedbackRatingSchema,
  /** Optional free text. Stored in GSC Peoples only, never sent to the AI provider. Empty string clears it. */
  comment: z.string().trim().max(AI_FEEDBACK_COMMENT_MAX_CHARS).optional(),
});
export type AiFeedbackRequest = z.infer<typeof aiFeedbackRequestSchema>;

export const aiFeedbackSchema = z.object({
  messageId: id,
  rating: aiFeedbackRatingSchema,
  comment: z.string().nullable(),
  updatedAt: z.string(),
});
export type AiFeedback = z.infer<typeof aiFeedbackSchema>;

export const aiFeedbackResponseSchema = z.object({ data: aiFeedbackSchema });

// ---------------------------------------------------------------------------------------------------------------
// Operations: GET /ai/status (company administrators, `ai-usage:read:all`)
// ---------------------------------------------------------------------------------------------------------------

/**
 * `disabled`: AI_ENABLED=false. `not_configured`: enabled but no provider could be built. `degraded`: the provider
 * failed several times in a row (any company). `ready`: otherwise. Figures are the caller's company only.
 */
export const AI_STATUS_STATES = ['disabled', 'not_configured', 'degraded', 'ready'] as const;

const count = z.number().int().min(0);

export const aiStatusResponseSchema = z.object({
  data: z.object({
    state: z.enum(AI_STATUS_STATES),
    /** Display name of the processor, never an endpoint URL or credential. */
    provider: z.string(),
    model: z.string(),
    limits: z.object({ dailyUserLimit: count, dailyCompanyLimit: count, ratePerMinute: count, maxOutputTokens: count, timeoutMs: count }),
    retentionDays: z.number().int().min(1).nullable(),
    noticeVersion: z.string(),
    /** Whether the assistant answers from HR data (AI_HR_TOOLS_ENABLED). */
    hrDataTools: z.boolean(),
    /** Chat requests of this company being answered right now (live allowance reservations). */
    inFlight: count,
    last24h: z.object({
      since: z.string(),
      requests: count,
      succeeded: count,
      timeouts: count,
      providerBusy: count,
      badResponses: count,
      providerErrors: count,
      cancelled: count,
      averageLatencyMs: count.nullable(),
    }),
  }),
});
export type AiStatus = z.infer<typeof aiStatusResponseSchema>['data'];
