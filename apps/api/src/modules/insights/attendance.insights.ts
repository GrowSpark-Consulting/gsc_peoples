import type { AttendanceTotals, InsightsAttendance } from '@gsc/contracts';
import type { TenantDb } from '../../database/tenant';
import { AppError } from '../../shared/errors';
import { toDateOnly } from '../attendance/attendance.rules';
import { monthDays, type AttendanceDay, type CompanyCalendar } from '../attendance/month';
import type { GroupPrivacy } from '../ai/tools/group-privacy';
import { employeeInScope, type DataScope } from '../ai/tools/tool.types';
import { attendancePopulationWhere } from '../dashboard/workforce-metrics';
import { bucketIndex, buckets, daysIn, type DateRange, type ResolvedRange } from './insights.period';
import { cleanLabel, diff, pct, protectRows } from './insights.privacy';

/**
 * Attendance intelligence. Day states come from `monthDays` (the ATT-003 rows behind the attendance history,
 * overview, report, dashboards and HR data tools), so every count here equals what those screens show. Nothing here
 * re-defines attendance: present = PRESENT or MISSING_CHECKOUT, absent = ABSENT, on leave = approved full-day leave
 * without a check-in, holidays and weekends are not working days. There is no "late" state (no rule exists).
 *
 * Attendance rate = present / (present + absent) person-days: approved leave and holidays are excluded from the
 * denominator. Numerator and denominator always come from the same rows, i.e. the same scope and period.
 */

/** Upper bound on person-days computed per request (both periods). Larger requests are refused with 422. */
export const MAX_PERSON_DAYS = 2_000_000;

interface Tally {
  present: number;
  absent: number;
  onLeave: number;
  holidays: number;
  missingCheckout: number;
  minutes: number;
  people: Set<string>;
}
const newTally = (): Tally => ({ present: 0, absent: 0, onLeave: 0, holidays: 0, missingCheckout: 0, minutes: 0, people: new Set() });

function addDay(t: Tally, employeeId: string, d: AttendanceDay) {
  t.people.add(employeeId);
  if (d.status === 'PRESENT' || d.status === 'MISSING_CHECKOUT') t.present += 1;
  if (d.status === 'MISSING_CHECKOUT') t.missingCheckout += 1;
  if (d.status === 'ABSENT') t.absent += 1;
  if (d.status === 'ON_LEAVE') t.onLeave += 1;
  if (d.status === 'HOLIDAY') t.holidays += 1;
  t.minutes += d.workedMinutes ?? 0;
}

export const totalsOf = (t: Tally): AttendanceTotals => ({
  presentDays: t.present,
  absentDays: t.absent,
  onLeaveDays: t.onLeave,
  holidayDays: t.holidays,
  missingCheckouts: t.missingCheckout,
  hoursWorked: Math.round((t.minutes / 60) * 100) / 100,
  attendanceRate: pct(t.present, t.present + t.absent),
  peopleCovered: t.people.size,
});

const inRange = (date: string, r: DateRange) => date >= toDateOnly(r.start) && date <= toDateOnly(r.end);

/**
 * Streaming accumulator: day rows are added one month at a time and never kept, so memory does not grow with the
 * length of the range.
 */
export function createAttendanceAccumulator(range: ResolvedRange) {
  const current = newTally();
  const previous = newTally();
  const series = buckets(range.current, range.granularity);
  const bySeries = series.map(newTally);
  const byDepartment = new Map<string, Tally>();
  return {
    add(employeeId: string, department: string, d: AttendanceDay) {
      if (inRange(d.date, range.previous)) addDay(previous, employeeId, d);
      if (!inRange(d.date, range.current)) return;
      addDay(current, employeeId, d);
      const i = bucketIndex(series, d.date);
      if (i >= 0) addDay(bySeries[i]!, employeeId, d);
      if (!byDepartment.has(department)) byDepartment.set(department, newTally());
      addDay(byDepartment.get(department)!, employeeId, d);
    },
    result(scope: DataScope['kind'], g: GroupPrivacy): Omit<InsightsAttendance, 'meta'> {
      const cur = totalsOf(current);
      const prev = totalsOf(previous);
      const departments = [...byDepartment.entries()]
        .map(([label, t]) => ({ label, people: t.people.size, t }))
        .sort((a, b) => b.people - a.people || a.label.localeCompare(b.label));
      return {
        current: cur,
        previous: prev,
        rateChange: diff(cur.attendanceRate, prev.attendanceRate),
        series: series.map((b, i) => {
          const t = bySeries[i]!;
          return { date: toDateOnly(b.start), presentDays: t.present, absentDays: t.absent, onLeaveDays: t.onLeave, attendanceRate: pct(t.present, t.present + t.absent) };
        }),
        // Department comparison only above the caller's own record; suppressed below k people.
        byDepartment: scope === 'self' ? [] : protectRows(departments, g, (r) => ({ value: r.t.present + r.t.absent, rate: pct(r.t.present, r.t.present + r.t.absent) })),
      };
    },
  };
}

/** Loads the scope's people and streams their day rows (previous period start to current period end) into `sink`. */
export async function streamAttendance(
  db: TenantDb,
  calendar: CompanyCalendar,
  scope: DataScope,
  span: DateRange,
  sink: (employeeId: string, department: string, d: AttendanceDay) => void,
): Promise<number> {
  const employees = (await db.employee.findMany({
    where: { AND: [employeeInScope(scope), attendancePopulationWhere(span.start, span.end)] },
    select: { id: true, joiningDate: true, exitDate: true, department: { select: { name: true } } },
  })) as { id: string; joiningDate: Date | null; exitDate: Date | null; department: { name: string } | null }[];
  if (employees.length * daysIn(span) > MAX_PERSON_DAYS) {
    throw new AppError(422, 'RANGE_TOO_LARGE', 'This range is too large to analyse for this many employees. Choose a shorter range.');
  }
  const deptOf = new Map(employees.map((e) => [e.id, cleanLabel(e.department?.name, 'No department')]));
  if (employees.length === 0) return 0;
  for (let y = span.start.getUTCFullYear(), m = span.start.getUTCMonth(); Date.UTC(y, m, 1) <= span.end.getTime(); m === 11 ? ((y += 1), (m = 0)) : (m += 1)) {
    if (Date.UTC(y, m, 1) > calendar.today.getTime()) break; // no attendance in the future
    const byEmployee = await monthDays(db, calendar, employees, y, m + 1);
    for (const [employeeId, rows] of byEmployee) for (const d of rows) sink(employeeId, deptOf.get(employeeId)!, d);
  }
  return employees.length;
}

export async function attendanceInsights(db: TenantDb, calendar: CompanyCalendar, scope: DataScope, range: ResolvedRange, g: GroupPrivacy) {
  const acc = createAttendanceAccumulator(range);
  await streamAttendance(db, calendar, scope, { start: range.previous.start, end: range.current.end }, acc.add);
  return acc.result(scope.kind, g);
}
