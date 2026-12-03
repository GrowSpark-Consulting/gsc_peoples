import type { AiUsageTotals } from '@gsc/contracts';
import { AiError } from '../ai.errors';
import type { QuotaScope, TenantCtx, UsageEntry, UsageRepository } from '../repositories/ai.repositories';

/**
 * Metering and daily budgets (AI PRD sections 3.3 and 9). Counts come from `ai_usage_logs` in PostgreSQL, so the
 * budget survives restarts. Days are UTC days (00:00 UTC resets, stated to users).
 *
 * Concurrency (multi-instance): `reserve()` asks the repository to check today's usage rows PLUS the requests still
 * waiting for the provider (`ai_usage_reservations`) against both limits and insert a reservation, atomically and
 * serialised per company by a PostgreSQL advisory lock. That holds across any number of API instances, because the
 * shared state is in the database, not in process memory. The reservation is deleted in the same transaction that
 * writes the request's usage row (`record(..., reservationId)`), so a request is never counted twice or missed. If a
 * process dies mid-request its reservation stops counting at `expiresAt` (crash recovery).
 */

export const CHAT_REQUEST_TYPE = 'chat';

export interface AiUsageLimits {
  dailyUserLimit: number;
  dailyCompanyLimit: number;
}

export const utcDayStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const secondsUntilNextUtcDay = (now: Date) => Math.max(1, Math.ceil((utcDayStart(now).getTime() + 86_400_000 - now.getTime()) / 1000));

export type { QuotaScope };

export interface AiReservation {
  id: string;
  /** Idempotent; never throws (a failed release is logged and the row expires on its own). */
  release: () => Promise<void>;
}

export function createAiUsageService(deps: {
  repo: UsageRepository;
  limits: AiUsageLimits;
  now: () => Date;
  /** How long an unreleased reservation keeps counting. Must exceed the longest possible request. */
  reservationTtlMs: number;
  onReleaseError?: (err: unknown) => void;
}) {
  const { repo, limits, now, reservationTtlMs } = deps;

  return {
    /**
     * Reserves one request against today's user and company allowance, or throws 429 AI_QUOTA_EXCEEDED (with the
     * scope on `quotaScope` for logging). Pass the reservation id to `record()`, and call `release()` in a finally.
     */
    async reserve(ctx: TenantCtx, userId: string): Promise<AiReservation> {
      const t = now();
      const result = await repo.reserve(ctx, {
        userId,
        requestType: CHAT_REQUEST_TYPE,
        since: utcDayStart(t),
        now: t,
        expiresAt: new Date(t.getTime() + reservationTtlMs),
        userLimit: limits.dailyUserLimit,
        companyLimit: limits.dailyCompanyLimit,
      });
      if (!result.ok) {
        const message =
          result.scope === 'user'
            ? "You have reached today's AI assistant limit. It resets at midnight UTC."
            : "Your company has reached today's AI assistant limit. It resets at midnight UTC.";
        throw Object.assign(AiError.quota(message, secondsUntilNextUtcDay(t)), { quotaScope: result.scope });
      }
      const id = result.id;
      return {
        id,
        release: () => repo.release(ctx, id).catch((err: unknown) => deps.onReleaseError?.(err)),
      };
    },

    activeReservations: (ctx: TenantCtx) => repo.activeReservations(ctx, now()),

    record(ctx: TenantCtx, entry: UsageEntry, reservationId?: string): Promise<void> {
      return repo.record(
        ctx,
        {
          ...entry,
          inputTokens: Math.max(0, Math.round(entry.inputTokens)),
          outputTokens: Math.max(0, Math.round(entry.outputTokens)),
          latencyMs: Math.max(0, Math.round(entry.latencyMs)),
        },
        reservationId,
      );
    },

    /** Totals for the last `days` days, plus today's counts against the limits. `userId` undefined = whole company. */
    async summary(ctx: TenantCtx, input: { userId: string; scope: 'self' | 'company'; days: number }) {
      const t = now();
      const since = new Date(utcDayStart(t).getTime() - (input.days - 1) * 86_400_000);
      const today = utcDayStart(t);
      const scopedUser = input.scope === 'self' ? input.userId : undefined;
      const [groups, userToday, companyToday] = await Promise.all([
        repo.totals(ctx, { since, userId: scopedUser }),
        repo.count(ctx, { since: today, requestType: CHAT_REQUEST_TYPE, userId: input.userId }),
        input.scope === 'company' ? repo.count(ctx, { since: today, requestType: CHAT_REQUEST_TYPE }) : Promise.resolve(undefined),
      ]);
      const totals: AiUsageTotals = { requests: 0, succeeded: 0, failed: 0, inputTokens: 0, outputTokens: 0 };
      for (const g of groups) {
        totals.requests += g.count;
        if (g.status === 'SUCCESS') totals.succeeded += g.count;
        else totals.failed += g.count;
        totals.inputTokens += g.inputTokens;
        totals.outputTokens += g.outputTokens;
      }
      return {
        since: since.toISOString(),
        totals,
        today: {
          userRequests: userToday,
          userLimit: limits.dailyUserLimit,
          ...(companyToday === undefined ? {} : { companyRequests: companyToday, companyLimit: limits.dailyCompanyLimit }),
        },
      };
    },
  };
}

export type AiUsageService = ReturnType<typeof createAiUsageService>;
