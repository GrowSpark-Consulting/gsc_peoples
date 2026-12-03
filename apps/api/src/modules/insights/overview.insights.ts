import type { InsightsOverview } from '@gsc/contracts';
import type { TenantDb } from '../../database/tenant';
import { WORKING_STATUSES, toDateOnly } from '../attendance/attendance.rules';
import type { GroupPrivacy } from '../ai/tools/group-privacy';
import { employeeInScope, type DataScope } from '../ai/tools/tool.types';
import { buckets, type DateRange, type ResolvedRange } from './insights.period';
import { cleanLabel, pct, protectRows } from './insights.privacy';

/**
 * Workforce overview. Definitions (all within the caller's scope, numerator and denominator alike):
 *  - Current employees: status not INACTIVE / TERMINATED (the dashboard rule, EMP-006). Snapshot.
 *  - Expected at work: working status and joined by today (the dashboard rule). Snapshot.
 *  - Joiners in a period: joining date inside the period (whatever the person's status now).
 *  - Exits in a period: INACTIVE or TERMINATED with an exit date inside the period.
 *  - Employed on a date (reconstructed): joined on or before the date (or, without a joining date, created on or
 *    before it) and not exited before it. People who left without a recorded exit date cannot be placed in time and
 *    are left out of the history (counted in `dataQuality.exitedWithoutExitDate`).
 *  - Turnover = exits in the period / average of employed-at-start and employed-at-end, as a percentage.
 * The database keeps no history of departments, statuses or reporting lines: breakdowns are current snapshots and
 * team scope is today's reporting line.
 */

const TERMINAL = new Set(['INACTIVE', 'TERMINATED']);

export interface OverviewEmployee {
  status: string;
  employmentType: string;
  joiningDate: Date | null;
  exitDate: Date | null;
  createdAt: Date;
  department: string;
}

const dayOf = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** Whether the person was employed on `date` (see definitions). Null: cannot be placed in time. */
export function employedOn(e: OverviewEmployee, date: Date): boolean | null {
  const start = e.joiningDate ?? dayOf(e.createdAt);
  if (TERMINAL.has(e.status)) {
    if (!e.exitDate) return null;
    return start <= date && e.exitDate >= date;
  }
  return start <= date;
}

const headcountOn = (list: readonly OverviewEmployee[], date: Date) => list.reduce((n, e) => (employedOn(e, date) ? n + 1 : n), 0);
const within = (d: Date | null, r: DateRange) => d !== null && d >= r.start && d <= r.end;

function turnover(list: readonly OverviewEmployee[], r: DateRange, exits: number) {
  const average = (headcountOn(list, r.start) + headcountOn(list, r.end)) / 2;
  return { average, percent: average > 0 ? Math.round((exits / average) * 1000) / 10 : null };
}

function tally<T extends string>(values: T[]): { key: T; count: number }[] {
  const m = new Map<T, number>();
  for (const v of values) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

export function computeOverview(list: readonly OverviewEmployee[], range: ResolvedRange, today: Date, g: GroupPrivacy): Omit<InsightsOverview, 'meta'> {
  const current = list.filter((e) => !TERMINAL.has(e.status));
  const exitsIn = (r: DateRange) => list.filter((e) => TERMINAL.has(e.status) && within(e.exitDate, r)).length;
  const joinersIn = (r: DateRange) => list.filter((e) => within(e.joiningDate, r)).length;
  const exits = { current: exitsIn(range.current), previous: exitsIn(range.previous) };
  const t = turnover(list, range.current, exits.current);
  const tp = turnover(list, range.previous, exits.previous);
  return {
    headcount: {
      current: current.length,
      expectedAtWork: current.filter((e) => (WORKING_STATUSES as readonly string[]).includes(e.status) && (!e.joiningDate || e.joiningDate <= today)).length,
      basis: 'snapshot',
    },
    joiners: { current: joinersIn(range.current), previous: joinersIn(range.previous), basis: 'period' },
    exits: { ...exits, basis: 'period' },
    turnover: { currentPercent: t.percent, previousPercent: tp.percent, averageHeadcount: t.average, basis: 'reconstructed' },
    headcountTrend: { basis: 'reconstructed', points: buckets(range.current, range.granularity).map((b) => ({ date: toDateOnly(b.end), headcount: headcountOn(list, b.end) })) },
    byDepartment: protectRows(
      tally(current.map((e) => e.department)).map(({ key, count }) => ({ label: key, people: count })),
      g,
      (r) => ({ value: r.people, rate: pct(r.people, current.length) }),
    ),
    byStatus: protectRows(
      tally(list.map((e) => e.status)).map(({ key, count }) => ({ label: key, people: count })),
      g,
      (r) => ({ value: r.people, rate: pct(r.people, list.length) }),
    ),
    byEmploymentType: protectRows(
      tally(current.map((e) => e.employmentType)).map(({ key, count }) => ({ label: key, people: count })),
      g,
      (r) => ({ value: r.people, rate: pct(r.people, current.length) }),
    ),
    dataQuality: {
      missingJoiningDate: current.filter((e) => !e.joiningDate).length,
      exitedWithoutExitDate: list.filter((e) => TERMINAL.has(e.status) && !e.exitDate).length,
    },
  };
}

export async function overviewInsights(db: TenantDb, scope: DataScope, range: ResolvedRange, today: Date, g: GroupPrivacy) {
  // One query over the scope's employees, a handful of columns, no names.
  const rows = (await db.employee.findMany({
    where: employeeInScope(scope),
    select: { status: true, employmentType: true, joiningDate: true, exitDate: true, createdAt: true, department: { select: { name: true } } },
  })) as (Omit<OverviewEmployee, 'department'> & { department: { name: string } | null })[];
  const list: OverviewEmployee[] = rows.map((r) => ({ ...r, department: cleanLabel(r.department?.name, 'No department') }));
  return computeOverview(list, range, today, g);
}
