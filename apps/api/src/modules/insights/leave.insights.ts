/* eslint-disable @typescript-eslint/no-explicit-any -- the tenant facade returns untyped rows */
import type { InsightGroupRow, InsightsLeave } from '@gsc/contracts';
import type { TenantDb } from '../../database/tenant';
import { daysBetween, toDateOnly } from '../attendance/attendance.rules';
import type { GroupPrivacy } from '../ai/tools/group-privacy';
import { ownedInScope, type DataScope } from '../ai/tools/tool.types';
import { eachDate, isCountedDay } from '../leave/leave.rules';
import { addDays, bucketIndex, buckets, type DateRange, type ResolvedRange } from './insights.period';
import { cleanLabel, pct, pctChange, protectRows, round2 } from './insights.privacy';

/**
 * Leave intelligence. All metrics are computed within the caller's scope (`ownedInScope(scope)`), using the same
 * working-day and holiday rules as `leave.rules.ts`.
 *
 * Cross-group comparisons (`byType`, `pendingByDepartment`) apply small-group suppression (`protectRows`) for
 * `company` and `team` scopes so small groups never reach the browser.
 */

export const UPCOMING_LEAVE_DAYS = 14;

export interface LeaveRequestRow {
  employeeId: string;
  department: string;
  leaveType: string;
  startDate: Date;
  endDate: Date;
  dayType: 'FULL_DAY' | 'HALF_DAY';
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  days: number;
  createdAt: Date;
  employeeName: string | null;
}

export interface LeaveBalanceTotals {
  entitledDays: number;
  usedDays: number;
}

const fullName = (e?: { firstName: string; lastName: string } | null) =>
  e ? `${e.firstName} ${e.lastName}`.trim() || null : null;

const clampStart = (a: Date, b: Date) => (a > b ? a : b);
const clampEnd = (a: Date, b: Date) => (a < b ? a : b);

export interface LeaveCalendar {
  today: Date;
  workingDays: readonly number[];
  holidays: ReadonlySet<string>;
}

function countedDatesInRange(req: Pick<LeaveRequestRow, 'startDate' | 'endDate' | 'dayType'>, range: DateRange, calendar: Pick<LeaveCalendar, 'workingDays' | 'holidays'>): { date: string; weight: number }[] {
  const s = clampStart(req.startDate, range.start);
  const e = clampEnd(req.endDate, range.end);
  if (s > e) return [];
  const weight = req.dayType === 'HALF_DAY' ? 0.5 : 1;
  return eachDate(s, e)
    .filter((d) => isCountedDay(d, calendar.workingDays, calendar.holidays))
    .map((d) => ({ date: toDateOnly(d), weight }));
}

export function computeLeaveInsights(
  requests: readonly LeaveRequestRow[],
  pendingRows: readonly LeaveRequestRow[],
  upcomingRows: readonly LeaveRequestRow[],
  balances: LeaveBalanceTotals,
  calendar: LeaveCalendar,
  range: ResolvedRange,
  scope: DataScope['kind'],
  g: GroupPrivacy,
): Omit<InsightsLeave, 'meta'> {
  const seriesBuckets = buckets(range.current, range.granularity);
  const seriesDays = seriesBuckets.map(() => 0);

  let curDays = 0;
  let prevDays = 0;
  const curPeople = new Set<string>();
  const prevPeople = new Set<string>();
  const byTypeMap = new Map<string, { days: number; people: Set<string> }>();

  let curSubmitted = 0;
  let prevSubmitted = 0;
  const curEndExcl = addDays(range.current.end, 1);
  const prevEndExcl = addDays(range.previous.end, 1);

  for (const r of requests) {
    if (r.createdAt >= range.current.start && r.createdAt < curEndExcl) curSubmitted += 1;
    if (r.createdAt >= range.previous.start && r.createdAt < prevEndExcl) prevSubmitted += 1;

    if (r.status !== 'APPROVED') continue;

    for (const { date, weight } of countedDatesInRange(r, range.previous, calendar)) {
      void date;
      prevDays += weight;
      prevPeople.add(r.employeeId);
    }

    for (const { date, weight } of countedDatesInRange(r, range.current, calendar)) {
      curDays += weight;
      curPeople.add(r.employeeId);
      const idx = bucketIndex(seriesBuckets, date);
      if (idx >= 0) seriesDays[idx] = seriesDays[idx]! + weight;
      let entry = byTypeMap.get(r.leaveType);
      if (!entry) {
        entry = { days: 0, people: new Set() };
        byTypeMap.set(r.leaveType, entry);
      }
      entry.days += weight;
      entry.people.add(r.employeeId);
    }
  }

  const curRounded = round2(curDays);
  const prevRounded = round2(prevDays);

  const typeEntries = [...byTypeMap.entries()]
    .map(([label, v]) => ({ label, people: v.people.size, days: round2(v.days) }))
    .sort((a, b) => b.days - a.days || a.label.localeCompare(b.label));

  const byType: InsightGroupRow[] =
    scope === 'self'
      ? typeEntries.map((r) => ({ hidden: false as const, label: r.label, people: r.people, value: r.days, rate: pct(r.days, curRounded) }))
      : protectRows(typeEntries, g, (r) => ({ value: r.days, rate: pct(r.days, curRounded) }));

  let olderThan7Days = 0;
  const pendingDeptMap = new Map<string, { count: number; people: Set<string> }>();
  for (const p of pendingRows) {
    const createdDay = new Date(Date.UTC(p.createdAt.getUTCFullYear(), p.createdAt.getUTCMonth(), p.createdAt.getUTCDate()));
    if (daysBetween(createdDay, calendar.today) > 7) olderThan7Days += 1;
    let dept = pendingDeptMap.get(p.department);
    if (!dept) {
      dept = { count: 0, people: new Set() };
      pendingDeptMap.set(p.department, dept);
    }
    dept.count += 1;
    dept.people.add(p.employeeId);
  }

  const pendingDeptEntries = [...pendingDeptMap.entries()]
    .map(([label, v]) => ({ label, people: v.people.size, count: v.count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  const pendingByDepartment: InsightGroupRow[] =
    scope === 'self' ? [] : protectRows(pendingDeptEntries, g, (r) => ({ value: r.count, rate: null }));

  const entitledDays = round2(balances.entitledDays);
  const usedDays = round2(balances.usedDays);

  return {
    current: { approvedDays: curRounded, peopleOnLeave: curPeople.size, requestsSubmitted: curSubmitted },
    previous: { approvedDays: prevRounded, peopleOnLeave: prevPeople.size, requestsSubmitted: prevSubmitted },
    approvedDaysChange: pctChange(curRounded, prevRounded),
    pending: { now: pendingRows.length, olderThan7Days },
    series: seriesBuckets.map((b, i) => ({ date: toDateOnly(b.start), approvedDays: round2(seriesDays[i]!) })),
    byType,
    pendingByDepartment,
    utilization: {
      year: calendar.today.getUTCFullYear(),
      entitledDays,
      usedDays,
      percent: entitledDays > 0 ? pct(usedDays, entitledDays) : null,
    },
    upcoming: {
      days: UPCOMING_LEAVE_DAYS,
      rows: upcomingRows.slice(0, 20).map((r) => ({
        employeeName: r.employeeName,
        leaveType: r.leaveType,
        startDate: toDateOnly(r.startDate),
        endDate: toDateOnly(r.endDate),
        days: r.days,
        status: r.status === 'APPROVED' ? ('APPROVED' as const) : ('PENDING' as const),
      })),
      total: upcomingRows.length,
    },
  };
}

function mapLeaveRow(r: any): LeaveRequestRow {
  return {
    employeeId: r.employeeId,
    department: cleanLabel(r.employee?.department?.name, 'No department'),
    leaveType: cleanLabel(r.leaveType?.name, 'Leave'),
    startDate: r.startDate,
    endDate: r.endDate,
    dayType: r.dayType,
    status: r.status,
    days: r.days,
    createdAt: r.createdAt,
    employeeName: fullName(r.employee),
  };
}

export async function leaveInsights(db: TenantDb, calendar: LeaveCalendar, scope: DataScope, range: ResolvedRange, g: GroupPrivacy) {
  const scopeWhere = ownedInScope(scope);
  const curEndExcl = addDays(range.current.end, 1);
  const upcomingEnd = addDays(calendar.today, UPCOMING_LEAVE_DAYS - 1);
  const year = calendar.today.getUTCFullYear();

  const include = {
    employee: { select: { firstName: true, lastName: true, department: { select: { name: true } } } },
    leaveType: { select: { name: true } },
  };

  const [periodRaw, pendingRaw, upcomingRaw, balanceAgg] = (await Promise.all([
    db.leaveRequest.findMany({
      where: {
        ...scopeWhere,
        OR: [
          { status: 'APPROVED', startDate: { lte: range.current.end }, endDate: { gte: range.previous.start } },
          { createdAt: { gte: range.previous.start, lt: curEndExcl } },
        ],
      },
      include,
    }),
    db.leaveRequest.findMany({
      where: { ...scopeWhere, status: 'PENDING' },
      include,
    }),
    db.leaveRequest.findMany({
      where: {
        ...scopeWhere,
        status: { in: ['APPROVED', 'PENDING'] },
        startDate: { lte: upcomingEnd },
        endDate: { gte: calendar.today },
      },
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
      include,
    }),
    db.leaveBalance.aggregate({
      where: { ...scopeWhere, year },
      _sum: { allocated: true, adjusted: true, used: true },
    }),
  ])) as [any[], any[], any[], { _sum: { allocated: number | null; adjusted: number | null; used: number | null } }];

  const balances: LeaveBalanceTotals = {
    entitledDays: (balanceAgg._sum.allocated ?? 0) + (balanceAgg._sum.adjusted ?? 0),
    usedDays: balanceAgg._sum.used ?? 0,
  };

  return computeLeaveInsights(
    periodRaw.map(mapLeaveRow),
    pendingRaw.map(mapLeaveRow),
    upcomingRaw.map(mapLeaveRow),
    balances,
    calendar,
    range,
    scope.kind,
    g,
  );
}
