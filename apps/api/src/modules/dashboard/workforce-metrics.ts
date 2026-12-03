/* eslint-disable @typescript-eslint/no-explicit-any -- the tenant facade returns untyped rows */
import type { TenantDb } from '../../database/tenant';
import { WORKING_STATUSES, companyDay, companyMinutes, deriveOverviewStatus, type OverviewStatus } from '../attendance/attendance.rules';
import type { CompanyCalendar } from '../attendance/month';
import { resolveTeamEmployeeIds } from '../authorization/team-scope';

/**
 * Workforce figures shared by the dashboards (DASH-001..003) and the AI HR data tools, so both always compute the
 * same number the same way. Every function runs inside the caller's tenant transaction (`TenantDb`): the company
 * comes from the validated membership, never from arguments. Attendance states use `deriveOverviewStatus`, the policy
 * of the attendance overview, so counts match its list.
 */

export interface WorkforceCalendar extends CompanyCalendar {
  timezone: string | null;
}

/** The company's working days, work end time and "today" in the company's time zone. */
export async function loadCalendar(db: TenantDb, now: Date): Promise<WorkforceCalendar> {
  const c = await db.company.findFirst({ select: { timezone: true, workingDays: true, workEndTime: true } });
  return {
    workingDays: (c?.workingDays as number[] | undefined) ?? [1, 2, 3, 4, 5],
    workEndTime: (c?.workEndTime as string | undefined) ?? '18:00',
    timezone: (c?.timezone as string | undefined) ?? null,
    today: companyDay(now, c?.timezone),
    localMinutes: companyMinutes(now, c?.timezone),
  };
}

/** People expected at work who had joined by `today` (EMP-006: inactive people are excluded). */
export const workingWhere = (today: Date) => ({
  AND: [{ status: { in: [...WORKING_STATUSES] } }, { OR: [{ joiningDate: null }, { joiningDate: { lte: today } }] }],
});

/**
 * People whose attendance is reported for a date range: expected at work now, or left during/after the range, and
 * joined by its end (monthDays then drops the days before joining and after exit). Used by the HR data tools and by
 * workforce intelligence, so both cover the same people.
 */
export const attendancePopulationWhere = (start: Date, end: Date) => ({
  AND: [{ OR: [{ status: { in: [...WORKING_STATUSES] } }, { exitDate: { gte: start } }] }, { OR: [{ joiningDate: null }, { joiningDate: { lte: end } }] }],
});

/** Statuses that count as "not inactive" in headcounts. */
export const NOT_INACTIVE = { status: { notIn: ['INACTIVE', 'TERMINATED'] } } as const;

/** Today's attendance state per employee id. */
export async function todayStatuses(db: TenantDb, calendar: CompanyCalendar, ids: readonly string[]): Promise<Map<string, OverviewStatus>> {
  const { today } = calendar;
  const [records, leaves, holiday] = await Promise.all([
    db.attendanceRecord.findMany({ where: { date: today, employeeId: { in: [...ids] } }, select: { employeeId: true, checkInAt: true, checkOutAt: true } }),
    db.leaveRequest.findMany({ where: { employeeId: { in: [...ids] }, status: 'APPROVED', dayType: 'FULL_DAY', startDate: { lte: today }, endDate: { gte: today } }, select: { employeeId: true } }),
    db.holiday.findFirst({ where: { date: today, isActive: true }, select: { id: true } }),
  ]);
  const recordBy = new Map<string, any>((records as any[]).map((r) => [r.employeeId, r]));
  const onLeave = new Set((leaves as { employeeId: string }[]).map((l) => l.employeeId));
  const out = new Map<string, OverviewStatus>();
  for (const id of ids) {
    const rec = recordBy.get(id);
    out.set(
      id,
      deriveOverviewStatus({
        date: today,
        today,
        localMinutes: calendar.localMinutes,
        workingDays: calendar.workingDays,
        workEndTime: calendar.workEndTime,
        isHoliday: Boolean(holiday),
        onFullDayLeave: onLeave.has(id),
        checkInAt: rec?.checkInAt ?? null,
        checkOutAt: rec?.checkOutAt ?? null,
      }),
    );
  }
  return out;
}

/** The four dashboard counts. A missing check-out still counts as present (the person came in). */
export function countToday(statuses: ReadonlyMap<string, OverviewStatus>) {
  const counts: Record<OverviewStatus, number> = { PRESENT: 0, ABSENT: 0, ON_LEAVE: 0, HOLIDAY: 0, WEEKEND: 0, NOT_YET_IN: 0, MISSING_CHECKOUT: 0 };
  for (const s of statuses.values()) counts[s] += 1;
  return { present: counts.PRESENT + counts.MISSING_CHECKOUT, absent: counts.ABSENT, notYetIn: counts.NOT_YET_IN, onLeave: counts.ON_LEAVE, missingCheckout: counts.MISSING_CHECKOUT };
}

/**
 * Pending leave requests a company-wide approver (HR / Super Admin) can act on: everyone's except their own.
 */
export const companyPendingLeaveWhere = (approverEmployeeId: string | null) => ({
  status: 'PENDING',
  ...(approverEmployeeId ? { employeeId: { not: approverEmployeeId } } : {}),
});

/**
 * Pending leave requests routed to a manager: the approval queue's rule. Requests assigned to the manager, plus
 * requests of their (direct or indirect) reports whose assigned approver is someone below the manager.
 */
export async function managerPendingLeaveWhere(db: TenantDb, manager: { userId: string; employeeId: string }, teamIds?: readonly string[]) {
  const team = teamIds ?? (await resolveTeamEmployeeIds(db, manager.employeeId));
  const below = team.length ? ((await db.companyMembership.findMany({ where: { employeeId: { in: [...team] } }, select: { userId: true } })) as { userId: string }[]) : [];
  return {
    status: 'PENDING',
    employeeId: { not: manager.employeeId },
    OR: [{ originalApproverUserId: manager.userId }, { AND: [{ employeeId: { in: [...team] } }, { originalApproverUserId: { in: below.map((m) => m.userId) } }] }],
  };
}

/** ONB-004 progress of one employee's checklist. */
export function onboardingProgress(tasks: readonly { completed: boolean }[]) {
  const total = tasks.length;
  const completed = tasks.filter((t) => t.completed).length;
  const remaining = total - completed;
  const percentage = total ? Math.round((completed / total) * 100) : 0;
  const status = total === 0 || completed === 0 ? ('NOT_STARTED' as const) : completed === total ? ('COMPLETED' as const) : ('IN_PROGRESS' as const);
  return { total, completed, remaining, percentage, status };
}
