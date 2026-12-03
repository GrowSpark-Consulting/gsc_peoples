import {
  insightsAttendanceResponseSchema,
  insightsLeaveResponseSchema,
  insightsObservationsResponseSchema,
  insightsOnboardingResponseSchema,
  insightsOverviewResponseSchema,
  type InsightsRangeQuery,
  type ObservationPeriod,
} from '@gsc/contracts';
import { apiRequest } from '@/lib/api-client';

export const getInsightsOverview = (query: InsightsRangeQuery) =>
  apiRequest('/insights/overview', { query, schema: insightsOverviewResponseSchema }).then((r) => r.data);

export const getInsightsAttendance = (query: InsightsRangeQuery) =>
  apiRequest('/insights/attendance', { query, schema: insightsAttendanceResponseSchema }).then((r) => r.data);

export const getInsightsLeave = (query: InsightsRangeQuery) =>
  apiRequest('/insights/leave', { query, schema: insightsLeaveResponseSchema }).then((r) => r.data);

export const getInsightsOnboarding = (query: InsightsRangeQuery) =>
  apiRequest('/insights/onboarding', { query, schema: insightsOnboardingResponseSchema }).then((r) => r.data);

export const getInsightsObservations = (period: ObservationPeriod) =>
  apiRequest('/insights/observations', { query: { period }, schema: insightsObservationsResponseSchema }).then((r) => r.data);

export const wordInsightsObservations = (period: ObservationPeriod) =>
  apiRequest('/ai/insights/observations', {
    method: 'POST',
    body: { period },
    schema: insightsObservationsResponseSchema,
  }).then((r) => r.data);
