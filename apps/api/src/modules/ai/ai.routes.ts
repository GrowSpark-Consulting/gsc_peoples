import { Router, type Request, type RequestHandler } from 'express';
import {
  aiChatRequestSchema,
  aiConversationListQuerySchema,
  aiConversationParamsSchema,
  aiFeedbackParamsSchema,
  aiFeedbackRequestSchema,
  aiNoticeAcknowledgeRequestSchema,
  aiUsageQuerySchema,
  observationsRequestSchema,
  PERMISSIONS,
} from '@gsc/contracts';
import { requireAnyPermission, requirePermission } from '../../middleware/authorization/authorize';
import { rateLimit } from '../../middleware/rate-limit';
import { validate } from '../../middleware/validation/validate';
import { logger } from '../../shared/utils/logger';
import { ANY_INSIGHTS_PERMISSION } from '../insights/insights.scope';
import { createAiController } from './ai.controller';
import type { AiService } from './services/ai.service';

/**
 * /api/v1/ai. Mounted after `authenticate`, `requireCsrf` and `resolveTenant` (app.ts): every request here has a
 * verified identity, a CSRF-checked session for writes and an ACTIVE membership; the company comes from that
 * membership only. Permissions are checked here (route gate) and ownership in the service.
 */
/** Per-member limit on the other AI writes (feedback, notice, delete). Generous for people, a ceiling for scripts. */
export const AI_WRITE_RATE_PER_MINUTE = 60;

export function createAiRouter(service: AiService, options: { ratePerMinute: number; writeRatePerMinute?: number }): Router {
  const router = Router();
  const controller = createAiController(service);
  // Keyed by company + user from the validated membership, never by client input.
  const member = (req: Request) => `${req.user?.companyId}:${req.user?.userId}`;
  const logged = (limiter: RequestHandler, event: string): RequestHandler => (req, res, next) =>
    limiter(req, res, (err?: unknown) => {
      if (err) logger.info({ event, requestId: typeof req.id === 'string' ? req.id : undefined, companyId: req.user?.companyId, userId: req.user?.userId }, 'AI request rate limited');
      next(err);
    });
  // Burst limit per member (on top of the daily budget).
  const chatLimiter = logged(rateLimit({ windowMs: 60_000, max: options.ratePerMinute, key: member }), 'ai.chat.rate_limited');
  const writeLimiter = logged(rateLimit({ windowMs: 60_000, max: options.writeRatePerMinute ?? AI_WRITE_RATE_PER_MINUTE, key: member }), 'ai.write.rate_limited');

  router.post('/chat', requirePermission(PERMISSIONS.AI_CHAT), chatLimiter, validate({ body: aiChatRequestSchema }), controller.chat);
  router.get('/conversations', requirePermission(PERMISSIONS.AI_CHAT), validate({ query: aiConversationListQuerySchema }), controller.listConversations);
  router.get('/conversations/:id', requirePermission(PERMISSIONS.AI_CHAT), validate({ params: aiConversationParamsSchema }), controller.getConversation);
  router.delete('/conversations/:id', requirePermission(PERMISSIONS.AI_CHAT), writeLimiter, validate({ params: aiConversationParamsSchema }), controller.deleteConversation);
  router.get('/notice', requirePermission(PERMISSIONS.AI_CHAT), controller.noticeStatus);
  router.post('/notice', requirePermission(PERMISSIONS.AI_CHAT), writeLimiter, validate({ body: aiNoticeAcknowledgeRequestSchema }), controller.acknowledgeNotice);
  router.put('/messages/:messageId/feedback', requirePermission(PERMISSIONS.AI_CHAT), writeLimiter, validate({ params: aiFeedbackParamsSchema, body: aiFeedbackRequestSchema }), controller.setFeedback);
  router.delete('/messages/:messageId/feedback', requirePermission(PERMISSIONS.AI_CHAT), writeLimiter, validate({ params: aiFeedbackParamsSchema }), controller.clearFeedback);
  // scope=self needs ai:chat, scope=company needs ai-usage:read:all (checked in the controller).
  router.get('/usage', requireAnyPermission(PERMISSIONS.AI_CHAT, PERMISSIONS.AI_USAGE_READ_ALL), validate({ query: aiUsageQuerySchema }), controller.usage);
  // Operational state for company administrators: provider state + this company's last-24h figures.
  router.get('/status', requirePermission(PERMISSIONS.AI_USAGE_READ_ALL), controller.status);
  // Optional AI wording for deterministic workforce-intelligence observations.
  router.post(
    '/insights/observations',
    requirePermission(PERMISSIONS.AI_CHAT),
    requireAnyPermission(...ANY_INSIGHTS_PERMISSION),
    chatLimiter,
    validate({ body: observationsRequestSchema }),
    controller.wordObservations,
  );
  return router;
}
