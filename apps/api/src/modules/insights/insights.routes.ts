import { Router, type Request, type Response } from 'express';
import type { ZodType } from 'zod';
import {
  insightsAttendanceResponseSchema,
  insightsLeaveResponseSchema,
  insightsObservationsResponseSchema,
  insightsOnboardingResponseSchema,
  insightsOverviewResponseSchema,
  insightsRangeQuerySchema,
  observationsQuerySchema,
  type InsightsRangeQuery,
  type ObservationPeriod,
} from '@gsc/contracts';
import { requireAnyPermission } from '../../middleware/authorization/authorize';
import { validate } from '../../middleware/validation/validate';
import { AppError, UnauthorizedError } from '../../shared/errors';
import { ANY_INSIGHTS_PERMISSION, type InsightsCaller } from './insights.scope';
import type { InsightsService } from './insights.service';

function callerOf(req: Request): InsightsCaller {
  const user = req.user;
  if (!user) throw new UnauthorizedError();
  return {
    userId: user.userId,
    companyId: user.companyId,
    employeeId: user.employeeId ?? null,
    permissions: user.permissions,
  };
}

function send<T>(res: Response, schema: ZodType<T>, body: T) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AppError(500, 'INTERNAL_ERROR', 'The server produced an invalid response');
  res.status(200).json(parsed.data);
}

export function createInsightsRouter(service: InsightsService): Router {
  const router = Router();
  const gate = requireAnyPermission(...ANY_INSIGHTS_PERMISSION);

  router.get('/overview', gate, validate({ query: insightsRangeQuerySchema }), async (req, res) => {
    const data = await service.overview(callerOf(req), req.query as unknown as InsightsRangeQuery);
    send(res, insightsOverviewResponseSchema, { data });
  });

  router.get('/attendance', gate, validate({ query: insightsRangeQuerySchema }), async (req, res) => {
    const data = await service.attendance(callerOf(req), req.query as unknown as InsightsRangeQuery);
    send(res, insightsAttendanceResponseSchema, { data });
  });

  router.get('/leave', gate, validate({ query: insightsRangeQuerySchema }), async (req, res) => {
    const data = await service.leave(callerOf(req), req.query as unknown as InsightsRangeQuery);
    send(res, insightsLeaveResponseSchema, { data });
  });

  router.get('/onboarding', gate, validate({ query: insightsRangeQuerySchema }), async (req, res) => {
    const data = await service.onboarding(callerOf(req), req.query as unknown as InsightsRangeQuery);
    send(res, insightsOnboardingResponseSchema, { data });
  });

  router.get('/observations', gate, validate({ query: observationsQuerySchema }), async (req, res) => {
    const { period } = req.query as unknown as { period: ObservationPeriod };
    const data = await service.observations(callerOf(req), period);
    send(res, insightsObservationsResponseSchema, { data });
  });

  return router;
}
