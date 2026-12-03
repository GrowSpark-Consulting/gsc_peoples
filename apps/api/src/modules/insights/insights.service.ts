import type {
  InsightMeta,
  InsightsAttendance,
  InsightsLeave,
  InsightsObservations,
  InsightsOnboarding,
  InsightsOverview,
  InsightsRangeQuery,
  ObservationPeriod,
} from '@gsc/contracts';
import type { TenantDb, TenantRunner } from '../../database/tenant';
import { toDateOnly } from '../attendance/attendance.rules';
import { DEFAULT_MIN_GROUP_SIZE, createGroupPrivacy } from '../ai/tools/group-privacy';
import { loadCalendar } from '../dashboard/workforce-metrics';
import { attendanceInsights } from './attendance.insights';
import { observationRange, resolveRange, toPeriod, type DateRange, type ResolvedRange } from './insights.period';
import { mayAccess, sectionScope, type InsightsCaller } from './insights.scope';
import { leaveInsights } from './leave.insights';
import { buildObservations } from './observations.insights';
import { onboardingInsights } from './onboarding.insights';
import { overviewInsights } from './overview.insights';

export interface InsightsServiceDeps {
  run: TenantRunner;
  now?: () => Date;
  minGroupSize?: number;
}

async function loadHolidaySet(db: TenantDb, start: Date, end: Date): Promise<Set<string>> {
  const rows = (await db.holiday.findMany({
    where: { isActive: true, date: { gte: start, lte: end } },
    select: { date: true },
  })) as { date: Date }[];
  return new Set(rows.map((r) => toDateOnly(r.date)));
}

function makeMeta(
  scope: InsightMeta['scope'],
  range: ResolvedRange,
  calendar: { today: Date; timezone: string | null },
  generatedAt: Date,
  minGroupSize: number,
  notes: string[],
): InsightMeta {
  return {
    scope,
    period: toPeriod(range.current),
    previousPeriod: toPeriod(range.previous),
    granularity: range.granularity,
    asOf: toDateOnly(calendar.today),
    generatedAt: generatedAt.toISOString(),
    timezone: calendar.timezone,
    minGroupSize,
    notes: notes.slice(0, 20),
  };
}

export function createInsightsService(deps: InsightsServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const minGroupSize = deps.minGroupSize ?? DEFAULT_MIN_GROUP_SIZE;
  createGroupPrivacy(minGroupSize);

  return {
    async overview(caller: InsightsCaller, query: InsightsRangeQuery): Promise<InsightsOverview> {
      const ts = now();
      return deps.run({ companyId: caller.companyId }, async (db) => {
        const scope = await sectionScope(db, caller, 'overview');
        const calendar = await loadCalendar(db, ts);
        const range = resolveRange(query, calendar.today);
        const g = createGroupPrivacy(minGroupSize);
        const data = await overviewInsights(db, scope, range, calendar.today, g);
        const notes: string[] = [
          'Department, status and employment type breakdowns reflect current records; historical headcount is reconstructed from joining and exit dates.',
        ];
        if (data.dataQuality.missingJoiningDate > 0) {
          notes.push('Employees without a joining date are placed in history using their record creation date.');
        }
        if (data.dataQuality.exitedWithoutExitDate > 0) {
          notes.push('Exited employees without an exit date are excluded from historical headcount and turnover.');
        }
        if (g.used) {
          notes.push(`Groups smaller than ${minGroupSize} people (and related cells) are hidden to protect individual privacy.`);
        }
        return { meta: makeMeta(scope.kind, range, calendar, ts, minGroupSize, notes), ...data };
      });
    },

    async attendance(caller: InsightsCaller, query: InsightsRangeQuery): Promise<InsightsAttendance> {
      const ts = now();
      return deps.run({ companyId: caller.companyId }, async (db) => {
        const scope = await sectionScope(db, caller, 'attendance');
        const calendar = await loadCalendar(db, ts);
        const range = resolveRange(query, calendar.today);
        const g = createGroupPrivacy(minGroupSize);
        const data = await attendanceInsights(db, calendar, scope, range, g);
        const notes: string[] = [
          'Attendance rate = present / (present + absent) person-days; approved leave and holidays are excluded.',
        ];
        if (g.used) {
          notes.push(`Departments smaller than ${minGroupSize} people (and related cells) are hidden to protect individual privacy.`);
        }
        return { meta: makeMeta(scope.kind, range, calendar, ts, minGroupSize, notes), ...data };
      });
    },

    async leave(caller: InsightsCaller, query: InsightsRangeQuery): Promise<InsightsLeave> {
      const ts = now();
      return deps.run({ companyId: caller.companyId }, async (db) => {
        const scope = await sectionScope(db, caller, 'leave');
        const cal = await loadCalendar(db, ts);
        const range = resolveRange(query, cal.today);
        const holidays = await loadHolidaySet(db, range.previous.start, range.current.end);
        const g = createGroupPrivacy(minGroupSize);
        const data = await leaveInsights(db, { ...cal, holidays }, scope, range, g);
        const notes: string[] = [
          'Approved leave days count working days (excluding weekends and company holidays) inside the selected period.',
        ];
        if (g.used) {
          notes.push(`Groups smaller than ${minGroupSize} people (and related cells) are hidden to protect individual privacy.`);
        }
        return { meta: makeMeta(scope.kind, range, cal, ts, minGroupSize, notes), ...data };
      });
    },

    async onboarding(caller: InsightsCaller, query: InsightsRangeQuery): Promise<InsightsOnboarding> {
      const ts = now();
      return deps.run({ companyId: caller.companyId }, async (db) => {
        const scope = await sectionScope(db, caller, 'onboarding');
        const calendar = await loadCalendar(db, ts);
        const range = resolveRange(query, calendar.today);
        const g = createGroupPrivacy(minGroupSize);
        const data = await onboardingInsights(db, scope, range, calendar.today, g);
        const notes: string[] = [
          'Cohort on-time completion measures tasks with a due date completed on or before their due date.',
        ];
        if (g.used) {
          notes.push(`Departments smaller than ${minGroupSize} people (and related cells) are hidden to protect individual privacy.`);
        }
        return { meta: makeMeta(scope.kind, range, calendar, ts, minGroupSize, notes), ...data };
      });
    },

    async observations(caller: InsightsCaller, period: ObservationPeriod): Promise<InsightsObservations> {
      const ts = now();
      return deps.run({ companyId: caller.companyId }, async (db) => {
        const scope = await sectionScope(db, caller, 'observations');
        if (scope.kind === 'self') throw new Error('unreachable: observations exclude self');
        const cal = await loadCalendar(db, ts);
        const span = observationRange(period, cal.today);
        const range: ResolvedRange = { current: span.current, previous: span.previous, granularity: 'day' };
        const holidays = await loadHolidaySet(db, range.previous.start, range.current.end);
        const g = createGroupPrivacy(minGroupSize);

        const [overview, attendance, leave] = await Promise.all([
          overviewInsights(db, scope, range, cal.today, g),
          attendanceInsights(db, cal, scope, range, g),
          leaveInsights(db, { ...cal, holidays }, scope, range, g),
        ]);

        const canOnboarding = scope.kind === 'company' && mayAccess(caller, 'onboarding');
        const onboarding = canOnboarding ? await onboardingInsights(db, scope, range, cal.today, g) : null;

        const { observations, insufficient } = buildObservations(
          { scope: scope.kind, overview, attendance, leave, onboarding },
          createGroupPrivacy(minGroupSize),
        );

        return {
          meta: {
            scope: scope.kind,
            period: toPeriod(range.current as DateRange),
            previousPeriod: toPeriod(range.previous as DateRange),
            generatedAt: ts.toISOString(),
            minGroupSize,
          },
          observations,
          insufficient,
          ai: { status: 'not_requested', rejected: 0 },
        };
      });
    },
  };
}

export type InsightsService = ReturnType<typeof createInsightsService>;

