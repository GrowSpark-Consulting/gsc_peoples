import type { Request, RequestHandler, Response } from 'express';
import type { ZodType } from 'zod';
import {
  aiChatResponseSchema,
  aiConversationDetailResponseSchema,
  aiConversationListResponseSchema,
  aiFeedbackResponseSchema,
  aiNoticeResponseSchema,
  aiStatusResponseSchema,
  aiUsageResponseSchema,
  insightsObservationsResponseSchema,
  PERMISSIONS,
  type AiChatRequest,
  type AiFeedbackRequest,
  type AiConversationListQuery,
  type AiNoticeAcknowledgeRequest,
  type AiUsageQuery,
  type ObservationPeriod,
} from '@gsc/contracts';
import { AppError, ForbiddenError, UnauthorizedError } from '../../shared/errors';
import { AiError } from './ai.errors';
import type { AiCaller, AiService } from './services/ai.service';

/** The caller as the AI service sees it. Built only from the validated membership (`resolveTenant`). */
function callerOf(req: Request): AiCaller {
  const user = req.user;
  if (!user) throw new UnauthorizedError();
  return {
    userId: user.userId,
    companyId: user.companyId,
    roles: user.roles,
    employeeId: user.employeeId ?? null,
    permissions: user.permissions,
    requestId: typeof req.id === 'string' ? req.id : undefined,
  };
}

/** AI PRD 7: every response is validated before it leaves the server. A mismatch is a server bug (500). */
function send<T>(res: Response, schema: ZodType<T>, body: T, status = 200) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AppError(500, 'INTERNAL_ERROR', 'The server produced an invalid response');
  res.status(status).json(parsed.data);
}

/** Adds Retry-After for AI errors that carry one, then lets the standard error handler answer. */
function withRetryAfter(res: Response, err: unknown): never {
  if (err instanceof AiError && err.retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(err.retryAfterSeconds));
  throw err;
}

type Handler = 'chat' | 'listConversations' | 'getConversation' | 'deleteConversation' | 'usage' | 'status' | 'noticeStatus' | 'acknowledgeNotice' | 'setFeedback' | 'clearFeedback' | 'wordObservations';

export function createAiController(service: AiService): Record<Handler, RequestHandler> {
  return {
    chat: async (req, res) => {
      // If the browser goes away before the answer is sent (tab closed, navigation, network drop), stop the provider
      // call: no tokens are spent on an answer nobody will receive, and nothing partial is stored.
      const abort = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) abort.abort();
      });
      try {
        const data = await service.chat(callerOf(req), req.body as AiChatRequest, { signal: abort.signal });
        send(res, aiChatResponseSchema, { data });
      } catch (err) {
        withRetryAfter(res, err);
      }
    },

    listConversations: async (req, res) => {
      const result = await service.listConversations(callerOf(req), req.query as unknown as AiConversationListQuery);
      send(res, aiConversationListResponseSchema, result);
    },

    getConversation: async (req, res) => {
      const data = await service.getConversation(callerOf(req), String(req.params.id));
      send(res, aiConversationDetailResponseSchema, { data });
    },

    deleteConversation: async (req, res) => {
      await service.deleteConversation(callerOf(req), String(req.params.id));
      res.status(204).end();
    },

    usage: async (req, res) => {
      const query = req.query as unknown as AiUsageQuery;
      const caller = callerOf(req);
      if (query.scope === 'company' && !req.user!.permissions.includes(PERMISSIONS.AI_USAGE_READ_ALL)) throw new ForbiddenError();
      if (query.scope === 'self' && !req.user!.permissions.includes(PERMISSIONS.AI_CHAT)) throw new ForbiddenError();
      const data = await service.usage(caller, query);
      send(res, aiUsageResponseSchema, { data });
    },

    status: async (req, res) => {
      send(res, aiStatusResponseSchema, { data: await service.status(callerOf(req)) });
    },

    noticeStatus: async (req, res) => {
      send(res, aiNoticeResponseSchema, { data: await service.noticeStatus(callerOf(req)) });
    },

    acknowledgeNotice: async (req, res) => {
      send(res, aiNoticeResponseSchema, { data: await service.acknowledgeNotice(callerOf(req), (req.body as AiNoticeAcknowledgeRequest).version) });
    },

    setFeedback: async (req, res) => {
      const data = await service.setFeedback(callerOf(req), String(req.params.messageId), req.body as AiFeedbackRequest);
      send(res, aiFeedbackResponseSchema, { data });
    },

    clearFeedback: async (req, res) => {
      await service.clearFeedback(callerOf(req), String(req.params.messageId));
      res.status(204).end();
    },

    wordObservations: async (req, res) => {
      const abort = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) abort.abort();
      });
      try {
        const { period } = req.body as { period: ObservationPeriod };
        const data = await service.wordObservations(callerOf(req), period, { signal: abort.signal });
        send(res, insightsObservationsResponseSchema, { data });
      } catch (err) {
        withRetryAfter(res, err);
      }
    },
  };
}
