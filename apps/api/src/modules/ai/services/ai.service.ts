import {
  aiCardSchema,
  aiNoticeVersion,
  aiSourceSchema,
  type AiCard,
  type AiChatRequest,
  type AiConversationDetail,
  type AiConversationSummary,
  type AiFeedback,
  type AiFeedbackRequest,
  type AiMessage,
  type AiNoticeStatus,
  type AiSource,
  type AiStatus,
  type InsightsObservations,
  type ObservationPeriod,
} from '@gsc/contracts';
import { ConflictError, NotFoundError } from '../../../shared/errors';
import { logger as defaultLogger } from '../../../shared/utils/logger';
import type { AiConfig } from '../ai.config';
import { AiError, AiProviderError } from '../ai.errors';
import { buildSystemPrompt } from '../prompts/system.prompt';
import type { AiChatTurn, AiCompletion, AiProvider, AiTokenUsage } from '../providers/ai-provider';
import type { ToolRunner } from '../tools/tool-runner';
import type { ToolCaller } from '../tools/tool.types';
import type { InsightsService } from '../../insights/insights.service';
import { applyAiObservationWording, buildObservationWordingMessages } from '../../insights/observations.ai';
import type { AiRepositories, ConversationRow, FeedbackRow, MessageRow, TenantCtx, UsageStatus } from '../repositories/ai.repositories';
import { CHAT_REQUEST_TYPE, createAiUsageService, type AiReservation, type QuotaScope } from './ai-usage.service';

/**
 * AI assistant business logic. Route handlers stay thin (ai.controller.ts); everything here takes the caller from
 * the VALIDATED membership (`AiCaller`), never from request input.
 *
 * Chat flow: notice gate -> budget reservation -> ownership check -> provider call (no database transaction is held
 * open while the model answers) -> usage row (always, success, failure or cancellation) -> user turn + answer written
 * atomically. A failed or cancelled provider call writes only the usage row, so a retry never leaves a dangling
 * half-exchange, and no partial answer is ever stored.
 *
 * Logging: metadata only (event, ids, kind, status, latency, token counts, request id). Never the prompt, the answer,
 * the provider's free-text message, or any credential.
 */

export interface AiCaller {
  userId: string;
  companyId: string;
  roles: readonly string[];
  /** The caller's own employee record (membership). Used by HR data tools for team and self scope. */
  employeeId?: string | null;
  /** Permissions from the validated membership. HR data tools are offered and scoped from these. */
  permissions?: readonly string[];
  /** Correlation id of the HTTP request (x-request-id), for logs only. */
  requestId?: string;
}

/** Consecutive provider failures (any company) after which the assistant is reported as degraded. */
export const DEGRADED_AFTER_FAILURES = 3;

/** Rounds in which the model may call HR data tools before it must answer in text. */
export const MAX_TOOL_ROUNDS = 2;
/** Provider calls one chat request may make: each tool round plus the final answer. */
export const PROVIDER_CALLS_PER_CHAT = MAX_TOOL_ROUNDS + 1;
/** Contract limits on what one answer carries. */
const MAX_SOURCES = 10;
const MAX_CARDS = 8;

/**
 * Follow-up question offered after an answer that used `tool`, and the tool that would answer it. A follow-up is
 * suggested only when the caller can use that tool, so a suggestion never leads to "you do not have access".
 */
const FOLLOW_UPS: Record<string, { question: string; answeredBy: string }> = {
  get_employee_statistics: { question: 'Show department-wise headcount', answeredBy: 'get_department_statistics' },
  get_department_statistics: { question: 'How many employees are currently active?', answeredBy: 'get_employee_statistics' },
  get_absent_employees: { question: "Summarize this month's attendance", answeredBy: 'get_attendance_summary' },
  get_attendance_summary: { question: 'Who is absent today?', answeredBy: 'get_absent_employees' },
  get_pending_leave_requests: { question: 'Which employees are on leave this week?', answeredBy: 'get_leave_calendar' },
  get_leave_calendar: { question: 'Show pending leave approvals', answeredBy: 'get_pending_leave_requests' },
  get_onboarding_progress: { question: 'Which onboarding tasks are overdue?', answeredBy: 'get_onboarding_progress' },
  get_monthly_hr_summary: { question: 'Show employees joining this month', answeredBy: 'get_monthly_hr_summary' },
  get_leave_balance: { question: 'Show my pending leave requests', answeredBy: 'get_pending_leave_requests' },
};

/** Sources and cards stored with an answer (ai_messages.metadata). Re-validated when read back. */
interface AnswerMetadata {
  sources?: AiSource[];
  cards?: AiCard[];
}
function readMetadata(raw: unknown): AnswerMetadata {
  if (!raw || typeof raw !== 'object') return {};
  const m = raw as Record<string, unknown>;
  const sources = aiSourceSchema.array().max(MAX_SOURCES).safeParse(m.sources);
  const cards = aiCardSchema.array().max(MAX_CARDS).safeParse(m.cards);
  return { ...(sources.success && sources.data.length ? { sources: sources.data } : {}), ...(cards.success && cards.data.length ? { cards: cards.data } : {}) };
}
/**
 * How long an unreleased allowance reservation keeps counting: every provider call of one request at its full
 * deadline, plus a margin for database work. After that a crashed request's reservation no longer blocks anyone.
 */
export const reservationTtlMs = (config: Pick<AiConfig, 'timeoutMs'>) => config.timeoutMs * PROVIDER_CALLS_PER_CHAT + 60_000;

/** Messages of context sent to the model, and their total size cap (oldest dropped first). */
export const HISTORY_MESSAGE_LIMIT = 20;
export const HISTORY_CHAR_BUDGET = 24_000;
/** Messages returned by GET /ai/conversations/:id (newest kept). */
export const DETAIL_MESSAGE_LIMIT = 200;
const TITLE_MAX = 80;

type Log = Pick<typeof defaultLogger, 'info' | 'warn' | 'error'>;
type ChatOptions = { signal?: AbortSignal };

export interface AiServiceDeps {
  repos: AiRepositories;
  provider: AiProvider | null;
  config: AiConfig;
  now?: () => Date;
  /** Monotonic clock for latency (ms). */
  monotonic?: () => number;
  logger?: Log;
  /** HR data tools. Used only when `config.hrToolsEnabled`; null/absent = the model gets no tools. */
  toolRunner?: ToolRunner | null;
  /** Workforce intelligence service for optional AI observation wording. */
  insights?: InsightsService;
}

export function conversationTitle(message: string): string {
  const flat = message.replace(/\s+/g, ' ').trim();
  return flat.length <= TITLE_MAX ? flat : `${flat.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

const usageStatusFor = (e: AiProviderError): UsageStatus =>
  e.kind === 'rate_limited'
    ? 'RATE_LIMITED'
    : e.kind === 'timeout'
      ? 'TIMEOUT'
      : e.kind === 'bad_response'
        ? 'BAD_RESPONSE'
        : e.kind === 'cancelled'
          ? 'CANCELLED'
          : 'PROVIDER_ERROR';

export const toMessageDto = (m: MessageRow): AiMessage => ({ id: m.id, role: m.role, content: m.content, createdAt: m.createdAt.toISOString(), ...(m.role === 'ASSISTANT' ? readMetadata(m.metadata) : {}) });
export const toFeedbackDto = (f: FeedbackRow): AiFeedback => ({ messageId: f.messageId, rating: f.rating, comment: f.comment, updatedAt: f.updatedAt.toISOString() });
export const toConversationDto = (c: ConversationRow): AiConversationSummary => ({
  id: c.id,
  title: c.title,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

/** Latest turns that fit the budget, oldest first. */
export function selectHistory(history: readonly MessageRow[]): AiChatTurn[] {
  const picked: AiChatTurn[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0 && picked.length < HISTORY_MESSAGE_LIMIT; i--) {
    const m = history[i]!;
    if (used + m.content.length > HISTORY_CHAR_BUDGET) break;
    used += m.content.length;
    picked.push({ role: m.role === 'USER' ? 'user' : 'assistant', content: m.content });
  }
  return picked.reverse();
}

export function createAiService(deps: AiServiceDeps) {
  const { repos, provider, config } = deps;
  const now = deps.now ?? (() => new Date());
  const monotonic = deps.monotonic ?? (() => performance.now());
  const log = deps.logger ?? defaultLogger;
  const usage = createAiUsageService({
    repo: repos.usage,
    limits: { dailyUserLimit: config.dailyUserLimit, dailyCompanyLimit: config.dailyCompanyLimit },
    now,
    reservationTtlMs: reservationTtlMs(config),
    onReleaseError: (err) => log.error({ event: 'ai.usage.release_failed', err }, 'Could not release an AI allowance reservation; it expires on its own'),
  });
  const ctxOf = (caller: AiCaller): TenantCtx => ({ companyId: caller.companyId });
  const ids = (caller: AiCaller) => ({ requestId: caller.requestId, companyId: caller.companyId, userId: caller.userId });
  /** The version a user must acknowledge: notice text date + the configured processor and retention. */
  const toolRunner = config.hrToolsEnabled ? (deps.toolRunner ?? null) : null;
  const noticeVersion = aiNoticeVersion({ processorKey: config.providerKey, retentionDays: config.retentionDays, hrData: config.hrToolsEnabled });
  const noticeTerms = { processor: config.providerDisplayName, retentionDays: config.retentionDays, hrData: config.hrToolsEnabled };
  const toolCallerOf = (caller: AiCaller): ToolCaller => ({ userId: caller.userId, companyId: caller.companyId, employeeId: caller.employeeId ?? null, permissions: caller.permissions ?? [] });
  /** Provider health across the process (not per company: it describes the provider, not anyone's usage). */
  let consecutiveFailures = 0;

  /** The part of `chat` that runs while a quota reservation is held. */
  async function chatWithinQuota(caller: AiCaller, input: AiChatRequest, options: ChatOptions, active: AiProvider, reservationId: string) {
    const ctx = ctxOf(caller);

    let history: MessageRow[] = [];
    if (input.conversationId) {
      const conversation = await repos.conversations.find(ctx, caller.userId, input.conversationId);
      // Same answer for "does not exist", "another user's" and "another company's": no existence oracle.
      if (!conversation) throw new NotFoundError('Conversation not found');
      history = await repos.messages.listRecent(ctx, conversation.id, HISTORY_MESSAGE_LIMIT);
    }

    const askedAt = now();
    const toolCaller = toolCallerOf(caller);
    const offered = toolRunner ? toolRunner.definitionsFor(toolCaller) : [];
    const messages: AiChatTurn[] = [
      { role: 'system', content: buildSystemPrompt({ roleKey: caller.roles[0], today: askedAt, tools: offered.length > 0 }) },
      ...selectHistory(history),
      { role: 'user', content: input.message },
    ];

    const started = monotonic();
    const sources: AiSource[] = [];
    const cards: AiCard[] = [];
    const toolsUsed = new Set<string>();
    const total: AiTokenUsage = { inputTokens: 0, outputTokens: 0 };
    let usageReported = true;
    let completion: AiCompletion;
    try {
      // Bounded tool loop: at most MAX_TOOL_ROUNDS rounds of tool calls, then the model must answer in text (no tools
      // are offered on the last call). Tool calls are executed by the server with the caller's own scope.
      for (let round = 0; ; round++) {
        const tools = round < MAX_TOOL_ROUNDS ? offered : [];
        completion = await active.complete({ messages, maxOutputTokens: config.maxOutputTokens, signal: options.signal, ...(tools.length ? { tools } : {}) });
        if (completion.usage) {
          total.inputTokens += completion.usage.inputTokens;
          total.outputTokens += completion.usage.outputTokens;
        } else usageReported = false;
        if (completion.toolCalls.length === 0 || tools.length === 0 || !toolRunner) break;
        messages.push({ role: 'assistant', content: completion.content, toolCalls: completion.toolCalls });
        for (const call of completion.toolCalls) {
          if (options.signal?.aborted) throw new AiProviderError('cancelled', 'The caller cancelled the AI request');
          const result = await toolRunner.execute(toolCaller, call, { requestId: caller.requestId });
          messages.push({ role: 'tool', toolCallId: call.id, content: result.content });
          if (result.source && sources.length < MAX_SOURCES) sources.push(result.source);
          if (result.outcome === 'ok') toolsUsed.add(call.name);
          for (const card of result.cards) if (cards.length < MAX_CARDS) cards.push(card);
        }
      }
      // The model asked for a tool on the last call (where none are offered) instead of answering.
      if (!completion.content) throw new AiProviderError('bad_response', 'The model returned no answer text after its tool calls');
    } catch (err) {
      const e = err instanceof AiProviderError ? err : new AiProviderError('unavailable', 'Unexpected provider failure');
      const latencyMs = monotonic() - started;
      // A cancellation says nothing about the provider's health.
      if (e.kind !== 'cancelled') consecutiveFailures += 1;
      // Metadata only: never the prompt, the answer or the provider's free-text message.
      log[e.kind === 'auth' || e.kind === 'bad_request' ? 'error' : e.kind === 'cancelled' ? 'info' : 'warn'](
        { event: e.kind === 'cancelled' ? 'ai.chat.cancelled' : 'ai.chat.failed', ...ids(caller), provider: active.name, kind: e.kind, status: e.details.status, providerCode: e.details.providerCode, latencyMs: Math.round(latencyMs), consecutiveFailures },
        e.kind === 'cancelled' ? 'AI request cancelled by the client' : 'AI provider call failed',
      );
      await usage
        .record(ctx, { userId: caller.userId, model: active.model, requestType: CHAT_REQUEST_TYPE, inputTokens: 0, outputTokens: 0, status: usageStatusFor(e), latencyMs }, reservationId)
        .catch((recordErr: unknown) => log.error({ event: 'ai.usage.record_failed', err: recordErr }, 'Could not record AI usage'));
      throw AiError.fromProvider(e);
    }
    const latencyMs = monotonic() - started;
    consecutiveFailures = 0;
    // Summed over every provider call of this request. Missing provider usage counts as 0 tokens and is flagged in
    // the log (`usageReported`), so reports can tell "unknown" from "none".
    const tokens = total;
    await usage.record(ctx, {
      userId: caller.userId,
      model: completion.model,
      requestType: CHAT_REQUEST_TYPE,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      status: 'SUCCESS',
      latencyMs,
    }, reservationId);
    log.info(
      { event: 'ai.chat', ...ids(caller), provider: active.name, model: completion.model, latencyMs: Math.round(latencyMs), ...tokens, usageReported, finishReason: completion.finishReason, tools: [...toolsUsed] },
      'AI chat completed',
    );

    const answeredAt = new Date(Math.max(now().getTime(), askedAt.getTime() + 1)); // strictly after the question
    const saved = await repos.messages.appendExchange(ctx, {
      userId: caller.userId,
      conversationId: input.conversationId,
      title: conversationTitle(input.message),
      user: { content: input.message, createdAt: askedAt },
      assistant: {
        content: completion.content,
        createdAt: answeredAt,
        model: completion.model,
        tokenUsage: usageReported ? tokens : null,
        metadata: sources.length || cards.length ? { sources, cards } : null,
      },
    });
    const available = new Set(offered.map((t) => t.name));
    const suggestedQuestions = [
      ...new Set([...toolsUsed].map((t) => FOLLOW_UPS[t]).filter((f): f is { question: string; answeredBy: string } => Boolean(f) && available.has(f!.answeredBy)).map((f) => f.question)),
    ].slice(0, 3);
    return {
      conversationId: saved.conversation.id,
      userMessage: toMessageDto(saved.userMessage),
      message: toMessageDto(saved.assistantMessage),
      type: sources.length ? ('hr_insight' as const) : ('general' as const),
      sources,
      suggestedQuestions,
    };
  }

  return {
    isEnabled: () => config.enabled && provider !== null,
    noticeVersion,

    async chat(caller: AiCaller, input: AiChatRequest, options: ChatOptions = {}) {
      if (!config.enabled || !provider) {
        log.info({ event: 'ai.chat.disabled', ...ids(caller) }, 'AI chat refused: AI is disabled');
        throw AiError.disabled();
      }
      const ctx = ctxOf(caller);
      // Server-side gate: no message reaches the provider before the caller acknowledged the CURRENT notice.
      if (!(await repos.notice.find(ctx, caller.userId, noticeVersion))) {
        log.info({ event: 'ai.chat.notice_required', ...ids(caller) }, 'AI chat refused: notice not acknowledged');
        throw AiError.noticeRequired();
      }
      let reservation: AiReservation;
      try {
        reservation = await usage.reserve(ctx, caller.userId);
      } catch (e) {
        const scope = (e as { quotaScope?: QuotaScope }).quotaScope;
        if (scope) log.info({ event: 'ai.chat.quota_exceeded', scope, ...ids(caller) }, 'AI chat refused: daily allowance used');
        throw e;
      }
      try {
        return await chatWithinQuota(caller, input, options, provider, reservation.id);
      } finally {
        await reservation.release();
      }
    },

    async listConversations(caller: AiCaller, page: { page: number; pageSize: number }) {
      const { rows, total } = await repos.conversations.list(ctxOf(caller), caller.userId, { skip: (page.page - 1) * page.pageSize, take: page.pageSize });
      return { data: rows.map(toConversationDto), page: { page: page.page, pageSize: page.pageSize, total } };
    },

    async getConversation(caller: AiCaller, id: string): Promise<AiConversationDetail> {
      const ctx = ctxOf(caller);
      const conversation = await repos.conversations.find(ctx, caller.userId, id);
      if (!conversation) throw new NotFoundError('Conversation not found');
      const messages = await repos.messages.listRecent(ctx, conversation.id, DETAIL_MESSAGE_LIMIT);
      const answers = messages.filter((m) => m.role === 'ASSISTANT').map((m) => m.id);
      const ratings = new Map((await repos.feedback.listFor(ctx, caller.userId, answers)).map((f) => [f.messageId, f.rating]));
      return {
        ...toConversationDto(conversation),
        messages: messages.map((m) => (m.role === 'ASSISTANT' ? { ...toMessageDto(m), feedback: ratings.get(m.id) ?? null } : toMessageDto(m))),
      };
    },

    async noticeStatus(caller: AiCaller): Promise<AiNoticeStatus> {
      const at = await repos.notice.find(ctxOf(caller), caller.userId, noticeVersion);
      return { version: noticeVersion, acknowledgedAt: at?.toISOString() ?? null, terms: noticeTerms };
    },

    /**
     * Idempotent. Records that this user acknowledged the notice version they were shown. A client showing an older
     * notice (text, provider or retention changed since it loaded) gets 409 and must reload it.
     * Not company approval for external processing.
     */
    async acknowledgeNotice(caller: AiCaller, version: string): Promise<AiNoticeStatus> {
      if (version !== noticeVersion) throw new ConflictError('The AI assistant notice has changed. Please read the current notice.');
      const at = await repos.notice.acknowledge(ctxOf(caller), caller.userId, noticeVersion, now());
      return { version: noticeVersion, acknowledgedAt: at.toISOString(), terms: noticeTerms };
    },

    /**
     * Rate one of the caller's own ASSISTANT messages. A second submission replaces the first (one row per message
     * and user). Missing, USER-turn, another user's and another company's message ids all answer the same 404.
     * Works with AI disabled: it calls no provider.
     */
    async setFeedback(caller: AiCaller, messageId: string, input: AiFeedbackRequest): Promise<AiFeedback> {
      const ctx = ctxOf(caller);
      if (!(await repos.feedback.findOwnedAnswer(ctx, caller.userId, messageId))) throw new NotFoundError('Message not found');
      const row = await repos.feedback.upsert(ctx, { userId: caller.userId, messageId, rating: input.rating, comment: input.comment ? input.comment : null, at: now() });
      return toFeedbackDto(row);
    },

    async clearFeedback(caller: AiCaller, messageId: string): Promise<void> {
      const ctx = ctxOf(caller);
      if (!(await repos.feedback.findOwnedAnswer(ctx, caller.userId, messageId))) throw new NotFoundError('Message not found');
      await repos.feedback.delete(ctx, caller.userId, messageId);
    },

    /** Hard delete of the conversation and all its messages. Usage rows (no content) are kept. */
    async deleteConversation(caller: AiCaller, id: string): Promise<void> {
      const deleted = await repos.conversations.delete(ctxOf(caller), caller.userId, id);
      if (!deleted) throw new NotFoundError('Conversation not found');
    },

    async usage(caller: AiCaller, input: { scope: 'self' | 'company'; days: number }) {
      const summary = await usage.summary(ctxOf(caller), { userId: caller.userId, scope: input.scope, days: input.days });
      return { scope: input.scope, days: input.days, ...summary, enabled: config.enabled && provider !== null };
    },

    /**
     * Operational view for company administrators (`ai-usage:read:all`). The state describes the provider; the
     * figures are THIS company's only (from its usage log), so no other tenant's activity is visible. No credential,
     * endpoint URL or provider error text is included.
     */
    async status(caller: AiCaller): Promise<AiStatus> {
      const t = now();
      const since = new Date(t.getTime() - 24 * 3_600_000);
      const [groups, inFlight] = await Promise.all([repos.usage.totals(ctxOf(caller), { since }), usage.activeReservations(ctxOf(caller))]);
      const by = (st: UsageStatus) => groups.find((g) => g.status === st)?.count ?? 0;
      const requests = groups.reduce((n, g) => n + g.count, 0);
      const latencyTotal = groups.reduce((n, g) => n + g.latencyMs, 0);
      const state: AiStatus['state'] = !config.enabled ? 'disabled' : !provider ? 'not_configured' : consecutiveFailures >= DEGRADED_AFTER_FAILURES ? 'degraded' : 'ready';
      return {
        state,
        provider: config.providerDisplayName,
        model: config.model,
        limits: { dailyUserLimit: config.dailyUserLimit, dailyCompanyLimit: config.dailyCompanyLimit, ratePerMinute: config.ratePerMinute, maxOutputTokens: config.maxOutputTokens, timeoutMs: config.timeoutMs },
        retentionDays: config.retentionDays,
        noticeVersion,
        hrDataTools: toolRunner !== null,
        inFlight,
        last24h: {
          since: since.toISOString(),
          requests,
          succeeded: by('SUCCESS'),
          timeouts: by('TIMEOUT'),
          providerBusy: by('RATE_LIMITED'),
          badResponses: by('BAD_RESPONSE'),
          providerErrors: by('PROVIDER_ERROR'),
          cancelled: by('CANCELLED'),
          averageLatencyMs: requests ? Math.round(latencyTotal / requests) : null,
        },
      };
    },

    /**
     * Optional AI wording for deterministic observations. Reuses the same notice gate, daily quota, usage logging,
     * and provider error handling as chat, while sending only unsuppressed observation facts (never PII or raw rows).
     */
    async wordObservations(caller: AiCaller, period: ObservationPeriod, options: ChatOptions = {}): Promise<InsightsObservations> {
      if (!deps.insights) throw AiError.disabled();
      const deterministic = await deps.insights.observations(
        { userId: caller.userId, companyId: caller.companyId, employeeId: caller.employeeId ?? null, permissions: caller.permissions ?? [] },
        period,
      );
      if (deterministic.observations.length === 0) return deterministic;
      if (!config.enabled || !provider) {
        return { ...deterministic, ai: { status: 'unavailable', rejected: 0 } };
      }
      const ctx = ctxOf(caller);
      if (!(await repos.notice.find(ctx, caller.userId, noticeVersion))) {
        log.info({ event: 'ai.insights.notice_required', ...ids(caller) }, 'AI observation wording refused: notice not acknowledged');
        throw AiError.noticeRequired();
      }
      let reservation: AiReservation;
      try {
        reservation = await usage.reserve(ctx, caller.userId);
      } catch (e) {
        const scope = (e as { quotaScope?: QuotaScope }).quotaScope;
        if (scope) log.info({ event: 'ai.insights.quota_exceeded', scope, ...ids(caller) }, 'AI observation wording refused: daily allowance used');
        throw e;
      }
      try {
        const messages = buildObservationWordingMessages(deterministic);
        const started = monotonic();
        let completion: AiCompletion;
        try {
          completion = await provider.complete({ messages, maxOutputTokens: config.maxOutputTokens, signal: options.signal });
        } catch (err) {
          const e = err instanceof AiProviderError ? err : new AiProviderError('unavailable', 'Unexpected provider failure');
          const latencyMs = monotonic() - started;
          if (e.kind !== 'cancelled') consecutiveFailures += 1;
          log[e.kind === 'cancelled' ? 'info' : 'warn'](
            { event: e.kind === 'cancelled' ? 'ai.insights.cancelled' : 'ai.insights.failed', ...ids(caller), provider: provider.name, kind: e.kind, latencyMs: Math.round(latencyMs) },
            e.kind === 'cancelled' ? 'AI observation wording cancelled' : 'AI observation wording failed',
          );
          await usage
            .record(ctx, { userId: caller.userId, model: provider.model, requestType: 'insights_observations', inputTokens: 0, outputTokens: 0, status: usageStatusFor(e), latencyMs }, reservation.id)
            .catch((recordErr: unknown) => log.error({ event: 'ai.usage.record_failed', err: recordErr }, 'Could not record AI usage'));
          if (e.kind === 'cancelled') throw AiError.fromProvider(e);
          return { ...deterministic, ai: { status: 'unavailable', rejected: 0 } };
        }
        const latencyMs = monotonic() - started;
        consecutiveFailures = 0;
        const tokens = completion.usage ?? { inputTokens: 0, outputTokens: 0 };
        await usage.record(
          ctx,
          { userId: caller.userId, model: completion.model, requestType: 'insights_observations', inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens, status: 'SUCCESS', latencyMs },
          reservation.id,
        );
        log.info({ event: 'ai.insights', ...ids(caller), provider: provider.name, model: completion.model, latencyMs: Math.round(latencyMs), ...tokens }, 'AI observation wording completed');
        const worded = applyAiObservationWording(deterministic, completion.content);
        return { ...deterministic, ...worded };
      } finally {
        await reservation.release();
      }
    },
  };
}

export type AiService = ReturnType<typeof createAiService>;
