import { z } from 'zod';

/**
 * Workforce intelligence (AI roadmap Sprint 4): `/api/v1/insights/*` and `POST /api/v1/ai/insights/observations`.
 *
 * Every figure is computed on the server from HR records, inside the caller's tenant and scope. Scope is decided by
 * the server from the caller's permissions (company > team > self); no request field can widen it.
 *
 * Privacy: totals for the caller's own scope are exact (as on the dashboards). Comparisons ACROSS groups of sensitive
 * states (attendance, leave, exits, overdue onboarding by department or leave type) pass small-group suppression on
 * the server: a hidden cell is sent as `{ hidden: true }` without any number, and no percentage or change derived
 * from a hidden cell is sent either. Observations are built only from unsuppressed values.
 */

const isoDate = z.iso.date(); // YYYY-MM-DD, company-local calendar date

export const INSIGHT_MAX_RANGE_DAYS = 366;
export const INSIGHT_MAX_LOOKBACK_DAYS = 730;
export const INSIGHT_DAILY_SERIES_MAX_DAYS = 92;
export const INSIGHT_DEFAULT_RANGE_DAYS = 30;

export const insightsRangeQuerySchema = z.strictObject({
  from: isoDate.optional(),
  to: isoDate.optional(),
});
export type InsightsRangeQuery = z.infer<typeof insightsRangeQuerySchema>;

export const INSIGHT_SCOPES = ['company', 'team', 'self'] as const;
export const insightScopeSchema = z.enum(INSIGHT_SCOPES);
export type InsightScope = z.infer<typeof insightScopeSchema>;

/** How a figure was obtained: the current state, rebuilt from dates, or counted over the selected period. */
export const insightBasisSchema = z.enum(['snapshot', 'reconstructed', 'period']);
export type InsightBasis = z.infer<typeof insightBasisSchema>;

export const insightPeriodSchema = z.strictObject({ from: isoDate, to: isoDate, days: z.number().int().min(1) });
export type InsightPeriod = z.infer<typeof insightPeriodSchema>;

export const insightMetaSchema = z.strictObject({
  scope: insightScopeSchema,
  period: insightPeriodSchema,
  previousPeriod: insightPeriodSchema,
  granularity: z.enum(['day', 'month']),
  /** Company-local "today" used for the calculation. */
  asOf: isoDate,
  /** When the server read the data (data freshness). */
  generatedAt: z.iso.datetime(),
  timezone: z.string().nullable(),
  /** Small-group threshold applied to group comparisons (server configuration). */
  minGroupSize: z.number().int().min(2),
  /** Plain-language limitations of this section's data (never contains personal data). */
  notes: z.array(z.string().max(300)).max(20),
});
export type InsightMeta = z.infer<typeof insightMetaSchema>;

const count = z.number().int().min(0);
const percent = z.number().min(0).max(100);
/** A change in percentage points or percent; null when either side is unavailable or protected. */
const change = z.number().nullable();

/** One row of a cross-group comparison. A hidden row carries its label only: no count, rate or share. */
export const insightGroupRowSchema = z.discriminatedUnion('hidden', [
  z.strictObject({
    hidden: z.literal(false),
    label: z.string().max(80),
    /** People the row describes (population of the group in scope). */
    people: count,
    value: z.number().min(0),
    /** Percentage for rate rows (e.g. attendance rate); null when not meaningful. */
    rate: percent.nullable(),
  }),
  z.strictObject({ hidden: z.literal(true), label: z.string().max(80) }),
]);
export type InsightGroupRow = z.infer<typeof insightGroupRowSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------------------------------------------

export const insightsOverviewSchema = z.strictObject({
  meta: insightMetaSchema,
  headcount: z.strictObject({ current: count, expectedAtWork: count, basis: z.literal('snapshot') }),
  joiners: z.strictObject({ current: count, previous: count, basis: z.literal('period') }),
  exits: z.strictObject({ current: count, previous: count, basis: z.literal('period') }),
  turnover: z.strictObject({
    currentPercent: z.number().min(0).nullable(),
    previousPercent: z.number().min(0).nullable(),
    averageHeadcount: z.number().min(0),
    basis: z.literal('reconstructed'),
  }),
  headcountTrend: z.strictObject({
    basis: z.literal('reconstructed'),
    points: z.array(z.strictObject({ date: isoDate, headcount: count })).max(400),
  }),
  /** Current employees per department. Suppressed below k people (with secondary suppression). */
  byDepartment: z.array(insightGroupRowSchema).max(200),
  /** Employees in scope by status. Suppressed below k people (with secondary suppression). */
  byStatus: z.array(insightGroupRowSchema).max(10),
  /** Current employees by employment type. Suppressed below k people (with secondary suppression). */
  byEmploymentType: z.array(insightGroupRowSchema).max(10),
  dataQuality: z.strictObject({ missingJoiningDate: count, exitedWithoutExitDate: count }),
});
export type InsightsOverview = z.infer<typeof insightsOverviewSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Attendance
// ---------------------------------------------------------------------------------------------------------------

export const attendanceTotalsSchema = z.strictObject({
  presentDays: count,
  absentDays: count,
  onLeaveDays: count,
  holidayDays: count,
  missingCheckouts: count,
  hoursWorked: z.number().min(0),
  /** present / (present + absent) person-days; approved leave and holidays excluded. Null without such days. */
  attendanceRate: percent.nullable(),
  peopleCovered: count,
});
export type AttendanceTotals = z.infer<typeof attendanceTotalsSchema>;

export const insightsAttendanceSchema = z.strictObject({
  meta: insightMetaSchema,
  current: attendanceTotalsSchema,
  previous: attendanceTotalsSchema,
  /** Percentage points, current minus previous. */
  rateChange: change,
  series: z
    .array(z.strictObject({ date: isoDate, presentDays: count, absentDays: count, onLeaveDays: count, attendanceRate: percent.nullable() }))
    .max(400),
  /** Attendance rate by department (company and team scope; empty for self). Suppressed below k people. */
  byDepartment: z.array(insightGroupRowSchema).max(200),
});
export type InsightsAttendance = z.infer<typeof insightsAttendanceSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Leave
// ---------------------------------------------------------------------------------------------------------------

export const insightsLeaveSchema = z.strictObject({
  meta: insightMetaSchema,
  current: z.strictObject({ approvedDays: z.number().min(0), peopleOnLeave: count, requestsSubmitted: count }),
  previous: z.strictObject({ approvedDays: z.number().min(0), peopleOnLeave: count, requestsSubmitted: count }),
  /** Percent change of approved leave days; null when the previous period had none. */
  approvedDaysChange: change,
  pending: z.strictObject({ now: count, olderThan7Days: count }),
  series: z.array(z.strictObject({ date: isoDate, approvedDays: z.number().min(0) })).max(400),
  /** Approved leave days in the period by leave type. Suppressed below k people for company and team scope. */
  byType: z.array(insightGroupRowSchema).max(100),
  /** Pending requests by department (company and team scope). Suppressed below k people. */
  pendingByDepartment: z.array(insightGroupRowSchema).max(200),
  utilization: z.strictObject({ year: z.number().int(), entitledDays: z.number(), usedDays: z.number().min(0), percent: z.number().min(0).nullable() }),
  upcoming: z.strictObject({
    days: z.number().int(),
    rows: z
      .array(
        z.strictObject({
          employeeName: z.string().max(200).nullable(),
          leaveType: z.string().max(80),
          startDate: isoDate,
          endDate: isoDate,
          days: z.number(),
          status: z.enum(['APPROVED', 'PENDING']),
        }),
      )
      .max(20),
    total: count,
  }),
});
export type InsightsLeave = z.infer<typeof insightsLeaveSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------------------------------------------

export const insightsOnboardingSchema = z.strictObject({
  meta: insightMetaSchema,
  totals: z.strictObject({
    employees: count,
    tasks: count,
    completedTasks: count,
    completionPercent: percent.nullable(),
    pendingTasks: count,
    overdueTasks: count,
    completedLate: count,
    withoutDueDate: count,
    employeesWithOverdue: count,
  }),
  /** Employees who joined in the period vs the previous period: share of their due tasks completed on time. */
  cohorts: z.strictObject({
    current: z.strictObject({ employees: count, onTimePercent: percent.nullable() }),
    previous: z.strictObject({ employees: count, onTimePercent: percent.nullable() }),
    change,
  }),
  /** Employees with overdue tasks by department (company scope). Suppressed below k people. */
  overdueByDepartment: z.array(insightGroupRowSchema).max(200),
  employees: z
    .array(
      z.strictObject({
        name: z.string().max(200),
        joiningDate: isoDate.nullable(),
        status: z.enum(['NOT_STARTED', 'IN_PROGRESS', 'COMPLETED']),
        percent,
        overdueTasks: count,
      }),
    )
    .max(50),
  employeesTotal: count,
});
export type InsightsOnboarding = z.infer<typeof insightsOnboardingSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Observations
// ---------------------------------------------------------------------------------------------------------------

/** Fixed periods only: no arbitrary ranges or filters, which limits differencing through repeated requests. */
export const OBSERVATION_PERIODS = ['last_month', 'last_4_weeks'] as const;
export const observationPeriodSchema = z.enum(OBSERVATION_PERIODS);
export type ObservationPeriod = z.infer<typeof observationPeriodSchema>;

export const observationsQuerySchema = z.strictObject({ period: observationPeriodSchema.default('last_month') });
export const observationsRequestSchema = z.strictObject({ period: observationPeriodSchema.default('last_month') });

export const OBSERVATION_KINDS = [
  'attendance_rate_change',
  'department_attendance_lower',
  'leave_days_change',
  'pending_leave_concentration',
  'pending_leave_waiting',
  'onboarding_on_time_change',
  'onboarding_overdue',
  'exits_change',
] as const;
export const observationKindSchema = z.enum(OBSERVATION_KINDS);
export type ObservationKind = z.infer<typeof observationKindSchema>;

export const observationFactValueSchema = z.union([z.number(), z.string().max(80)]);

export const observationSchema = z.strictObject({
  id: z.string().regex(/^c[0-9]{1,2}$/),
  kind: observationKindSchema,
  area: z.enum(['workforce', 'attendance', 'leave', 'onboarding']),
  text: z.string().min(1).max(280),
  /** Who worded the sentence. The figures always come from the server. */
  wording: z.enum(['server', 'ai']),
  facts: z.record(z.string().max(40), observationFactValueSchema),
});
export type Observation = z.infer<typeof observationSchema>;

export const insightsObservationsSchema = z.strictObject({
  meta: z.strictObject({
    scope: z.enum(['company', 'team']),
    period: insightPeriodSchema,
    previousPeriod: insightPeriodSchema,
    generatedAt: z.iso.datetime(),
    minGroupSize: z.number().int().min(2),
  }),
  observations: z.array(observationSchema).max(12),
  /** Areas where nothing could be said safely or meaningfully. Never contains a figure. */
  insufficient: z.array(z.strictObject({ area: z.enum(['workforce', 'attendance', 'leave', 'onboarding']), reason: z.string().max(200) })).max(20),
  ai: z.strictObject({
    status: z.enum(['not_requested', 'ok', 'partial', 'unavailable']),
    /** Sentences from the model that were refused (unknown id, new numbers, causes, recommendations ...). */
    rejected: z.number().int().min(0),
  }),
});
export type InsightsObservations = z.infer<typeof insightsObservationsSchema>;

export const insightsOverviewResponseSchema = z.object({ data: insightsOverviewSchema });
export const insightsAttendanceResponseSchema = z.object({ data: insightsAttendanceSchema });
export const insightsLeaveResponseSchema = z.object({ data: insightsLeaveSchema });
export const insightsOnboardingResponseSchema = z.object({ data: insightsOnboardingSchema });
export const insightsObservationsResponseSchema = z.object({ data: insightsObservationsSchema });
