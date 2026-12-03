/* eslint-disable @typescript-eslint/no-explicit-any -- the tenant facade returns untyped rows */
import { z } from 'zod';
import { PERMISSIONS, type AiCard } from '@gsc/contracts';
import type { TenantDb } from '../../../database/tenant';
import { WORKING_STATUSES, daysBetween, isoWeekday, toDateOnly } from '../../attendance/attendance.rules';
import { monthDays, summarize, type AttendanceSummary, type CompanyCalendar } from '../../attendance/month';
import {
  NOT_INACTIVE,
  companyPendingLeaveWhere,
  countToday,
  managerPendingLeaveWhere,
  onboardingProgress,
  todayStatuses,
  workingWhere,
} from '../../dashboard/workforce-metrics';
import { escapeLike } from '../../employees/employees.repository';
import { availableDays } from '../../leave/leave.rules';
import { SUPPRESSED } from './group-privacy';
import {
  ToolDeniedError,
  employeeInScope,
  hasAnyScope,
  ownedInScope,
  requireScope,
  type AiTool,
  type DataScope,
  type ScopePermissions,
  type ToolContext,
  type ToolOutput,
} from './tool.types';

/**
 * The HR data tools. Each one: resolves the caller's scope from their permissions (never from model input), validates
 * its arguments (strict Zod), runs the SAME queries and rules the HR screens use (workforce-metrics, attendance month
 * rules, leave rules), and returns aggregates to the model and named rows to the user only.
 *
 * Numbers in answers come from here. The model explains them; it never computes headcount, attendance or balances.
 *
 * Every team- or company-level `forModel` goes through `ctx.privacy` (group-privacy.ts): sensitive counts of fewer
 * than k people are suppressed before they reach the provider. Cards keep exact figures for the authorised user.
 */

const P = PERMISSIONS;
const DAY_MS = 86_400_000;
/** Rows shown in a table card. Larger results say so (`truncated`). */
export const TABLE_ROW_LIMIT = 50;
/** Company-entered labels sent to the model are shortened: they are data, and they are untrusted text. */
const label = (v: unknown, max = 60) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : null);
const fullName = (e: { firstName?: string | null; lastName?: string | null } | null | undefined) => `${e?.firstName ?? ''} ${e?.lastName ?? ''}`.trim() || 'Unnamed';
const tally = (values: (string | null | undefined)[], none = 'None') => {
  const out: Record<string, number> = {};
  for (const v of values) {
    const k = label(v) ?? none;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Requests per leave type over the WHOLE result (not just the rows shown in a card). */
async function leaveTypeTally(db: TenantDb, where: unknown): Promise<Record<string, number>> {
  const groups = (await db.leaveRequest.groupBy({ by: ['leaveTypeId'], where, _count: { _all: true } })) as { leaveTypeId: string; _count: { _all: number } }[];
  const types = groups.length ? ((await db.leaveType.findMany({ where: { id: { in: groups.map((g) => g.leaveTypeId) } }, select: { id: true, name: true } })) as { id: string; name: string }[]) : [];
  const nameOf = new Map(types.map((t) => [t.id, label(t.name) ?? 'Unknown']));
  const out: Record<string, number> = {};
  for (const g of groups) {
    const k = nameOf.get(g.leaveTypeId) ?? 'Unknown';
    out[k] = (out[k] ?? 0) + g._count._all;
  }
  return out;
}

function table(title: string, columns: [string, string][], rows: Record<string, string | number | null>[], total = rows.length): AiCard {
  return { kind: 'table', title, columns: columns.map(([key, l]) => ({ key, label: l })), rows: rows.slice(0, TABLE_ROW_LIMIT), total, truncated: total > Math.min(rows.length, TABLE_ROW_LIMIT) };
}
const metrics = (title: string, items: { label: string; value: number | string; unit?: string }[]): AiCard => ({ kind: 'metrics', title, items });

// ---------------------------------------------------------------------------------------------------------------
// Periods (company-local calendar dates)
// ---------------------------------------------------------------------------------------------------------------

export const PERIODS = ['today', 'this_week', 'last_week', 'next_week', 'this_month', 'last_month'] as const;
export type Period = (typeof PERIODS)[number];

export function periodRange(period: Period, today: Date): { start: Date; end: Date; text: string } {
  const monday = new Date(today.getTime() - (isoWeekday(today) - 1) * DAY_MS);
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const r = (start: Date, end: Date) => ({ start, end, text: start.getTime() === end.getTime() ? toDateOnly(start) : `${toDateOnly(start)} to ${toDateOnly(end)}` });
  switch (period) {
    case 'today':
      return r(today, today);
    case 'this_week':
      return r(monday, new Date(monday.getTime() + 6 * DAY_MS));
    case 'last_week':
      return r(new Date(monday.getTime() - 7 * DAY_MS), new Date(monday.getTime() - DAY_MS));
    case 'next_week':
      return r(new Date(monday.getTime() + 7 * DAY_MS), new Date(monday.getTime() + 13 * DAY_MS));
    case 'this_month':
      return r(new Date(Date.UTC(y, m, 1)), new Date(Date.UTC(y, m + 1, 0)));
    case 'last_month':
      return r(new Date(Date.UTC(y, m - 1, 1)), new Date(Date.UTC(y, m, 0)));
  }
}

/** Attendance rows for a date range (whole months are computed by the month rules, then cut to the range). */
async function attendanceInRange(db: TenantDb, calendar: CompanyCalendar, scope: DataScope, start: Date, end: Date) {
  const employees = (await db.employee.findMany({
    where: { AND: [employeeInScope(scope), { OR: [{ status: { in: [...WORKING_STATUSES] } }, { exitDate: { gte: start } }] }, { OR: [{ joiningDate: null }, { joiningDate: { lte: end } }] }] },
    select: { id: true, joiningDate: true, exitDate: true },
  })) as { id: string; joiningDate: Date | null; exitDate: Date | null }[];
  const from = toDateOnly(start);
  const to = toDateOnly(end);
  const days: Parameters<typeof summarize>[0][number][] = [];
  for (let y = start.getUTCFullYear(), m = start.getUTCMonth(); Date.UTC(y, m, 1) <= end.getTime(); m === 11 ? ((y += 1), (m = 0)) : (m += 1)) {
    if (employees.length === 0) break;
    const byEmployee = await monthDays(db, calendar, employees, y, m + 1);
    for (const rows of byEmployee.values()) for (const d of rows) if (d.date >= from && d.date <= to) days.push(d);
  }
  return { employees: employees.length, summary: summarize(days) };
}

/**
 * Team/company attendance totals for the provider. Present / absent / on-leave days partition the working days, so
 * they are suppressed together; a group of fewer than k people is not described at all.
 */
function protectAttendance(g: ToolContext['privacy'], people: number, s: AttendanceSummary, extra: { pendingCorrections?: number }) {
  const days = { presentDays: s.present, absentDays: s.absent, onLeaveDays: s.onLeave };
  const corrections = extra.pendingCorrections === undefined ? {} : { pendingCorrections: g.count(extra.pendingCorrections) };
  if (g.tooSmall(people)) return { ...g.hideAll(days), missingCheckouts: SUPPRESSED, hoursWorked: SUPPRESSED, ...corrections };
  return { ...g.partition(days), missingCheckouts: g.count(s.missingCheckout), hoursWorked: s.hoursWorked, ...corrections };
}

// ---------------------------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------------------------

const noArgs = z.strictObject({});

const EMPLOYEE_SCOPE: ScopePermissions = { all: [P.EMPLOYEE_READ_ALL], team: [P.EMPLOYEE_READ_TEAM] };

export const getEmployeeStatistics: AiTool<typeof noArgs> = {
  name: 'get_employee_statistics',
  description: 'Headcount: employees by employment status (active, onboarding, on leave, on notice), within the caller’s access (whole company for HR, the caller’s team for managers).',
  args: noArgs,
  available: (c) => hasAnyScope(c, EMPLOYEE_SCOPE),
  async run({ db, caller, calendar, privacy: g }) {
    const scope = await requireScope(db, caller, EMPLOYEE_SCOPE);
    const groups = (await db.employee.groupBy({ by: ['status'], where: employeeInScope(scope), _count: { _all: true } })) as { status: string; _count: { _all: number } }[];
    const byStatus = Object.fromEntries(groups.map((g) => [g.status, g._count._all]));
    const working = (await db.employee.count({ where: { AND: [employeeInScope(scope), workingWhere(calendar.today)] } })) as number;
    const notInactive = groups.filter((g) => g.status !== 'INACTIVE' && g.status !== 'TERMINATED').reduce((n, g) => n + g._count._all, 0);
    const inactive = (byStatus.INACTIVE ?? 0) + (byStatus.TERMINATED ?? 0);
    return {
      // Current employees by status form a partition of `currentEmployees`; `expectedAtWork` is left out because it
      // would let a suppressed status be worked out by subtraction.
      forModel: (() => {
        const current = { ACTIVE: byStatus.ACTIVE ?? 0, ONBOARDING: byStatus.ONBOARDING ?? 0, ON_LEAVE: byStatus.ON_LEAVE ?? 0, ON_NOTICE: byStatus.ON_NOTICE ?? 0 };
        return { scope: scope.kind, currentEmployees: notInactive, currentByStatus: g.tooSmall(notInactive) ? g.hideAll(current) : g.partition(current), inactiveOrTerminated: g.count(inactive) };
      })(),
      source: { label: scope.kind === 'company' ? 'Employee records' : 'Employee records (your team)', period: `as of ${toDateOnly(calendar.today)}`, scope: scope.kind },
      cards: [
        metrics('Headcount', [
          { label: 'Current employees', value: notInactive },
          { label: 'Expected at work', value: working },
          { label: 'Onboarding', value: byStatus.ONBOARDING ?? 0 },
          { label: 'On leave', value: byStatus.ON_LEAVE ?? 0 },
          { label: 'On notice', value: byStatus.ON_NOTICE ?? 0 },
          { label: 'Inactive / terminated', value: inactive },
        ]),
      ],
    };
  },
};

const directoryArgs = z.strictObject({
  query: z.string().trim().max(60).optional().describe('Part of a name or employee number. Omit to list everyone.'),
  department: z.string().trim().max(60).optional().describe('Department name, exactly as used in the company.'),
});

export const getEmployeeDirectory: AiTool<typeof directoryArgs> = {
  name: 'get_employee_directory',
  description: 'Look colleagues up in the company directory (name, title, department only), optionally by name or department. Returns how many match; the matching people are shown to the user directly.',
  args: directoryArgs,
  available: (c) => c.permissions.includes(P.DIRECTORY_READ),
  async run({ db, caller, privacy: g }, args) {
    // Same rule as the directory screen (EMP-003): everyone may look colleagues up, limited fields only.
    if (!caller.permissions.includes(P.DIRECTORY_READ)) throw new ToolDeniedError();
    const and: any[] = [NOT_INACTIVE];
    for (const token of (args.query ?? '').split(/\s+/).filter(Boolean)) {
      const c = { contains: escapeLike(token), mode: 'insensitive' } as const;
      and.push({ OR: [{ firstName: c }, { lastName: c }, { employeeNumber: c }] });
    }
    if (args.department) {
      const dept = (await db.department.findFirst({ where: { name: { equals: args.department, mode: 'insensitive' } }, select: { id: true } })) as { id: string } | null;
      if (!dept) return { forModel: { matches: 0, note: 'No department with that name exists.' }, source: { label: 'Employee directory' }, cards: [] };
      and.push({ departmentId: dept.id });
    }
    const where = { AND: and };
    const [rows, total] = (await Promise.all([
      db.employee.findMany({ where, orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }], take: TABLE_ROW_LIMIT, select: { firstName: true, lastName: true, jobTitle: true, department: { select: { name: true } }, designation: { select: { name: true } } } }),
      db.employee.count({ where }),
    ])) as [any[], number];
    return {
      forModel: { matches: total, byDepartment: g.groups(tally(rows.map((r) => r.department?.name), 'No department')), listedToUser: Math.min(total, TABLE_ROW_LIMIT) },
      source: { label: 'Employee directory' },
      cards: total ? [table('Directory', [['name', 'Name'], ['title', 'Title'], ['department', 'Department']], rows.map((r) => ({ name: fullName(r), title: r.designation?.name ?? r.jobTitle ?? null, department: r.department?.name ?? null })), total)] : [],
    };
  },
};

const ATTENDANCE_SCOPE: ScopePermissions = { all: [P.ATTENDANCE_READ_ALL], team: [P.ATTENDANCE_READ_TEAM], self: [P.ATTENDANCE_READ_SELF] };
const attendancePeriodArgs = z.strictObject({ period: z.enum(['today', 'this_week', 'last_week', 'this_month', 'last_month']).default('today') });

export const getAttendanceSummary: AiTool<typeof attendancePeriodArgs> = {
  name: 'get_attendance_summary',
  description: 'Attendance totals for a period (present, absent, on-leave and holiday days, missing check-outs, hours worked, pending corrections), for the whole company, the caller’s team, or the caller only, depending on their access. Future days are not counted.',
  args: attendancePeriodArgs,
  available: (c) => hasAnyScope(c, ATTENDANCE_SCOPE),
  async run({ db, caller, calendar, privacy: g }, { period }) {
    const scope = await requireScope(db, caller, ATTENDANCE_SCOPE);
    const range = periodRange(period, calendar.today);
    const end = range.end > calendar.today ? calendar.today : range.end;
    const { employees, summary } = range.start > calendar.today ? { employees: 0, summary: summarize([]) } : await attendanceInRange(db, calendar, scope, range.start, end);
    const pendingCorrections = (await db.attendanceCorrection.count({ where: { status: 'PENDING', ...ownedInScope(scope) } })) as number;
    const s: AttendanceSummary = summary;
    return {
      forModel: {
        scope: scope.kind,
        period: range.text,
        countedThrough: toDateOnly(end),
        employeesCovered: employees,
        holidayDays: s.holidays,
        ...(scope.kind === 'self'
          ? { presentDays: s.present, absentDays: s.absent, onLeaveDays: s.onLeave, missingCheckouts: s.missingCheckout, hoursWorked: s.hoursWorked, pendingCorrections }
          : protectAttendance(g, employees, s, { pendingCorrections })),
      },
      source: { label: scope.kind === 'self' ? 'Your attendance records' : 'Attendance records', period: range.text, scope: scope.kind },
      cards: [
        metrics(`Attendance, ${range.text}`, [
          { label: 'Present days', value: s.present },
          { label: 'Absent days', value: s.absent },
          { label: 'On-leave days', value: s.onLeave },
          { label: 'Missing check-outs', value: s.missingCheckout },
          { label: 'Hours worked', value: s.hoursWorked, unit: 'h' },
          { label: 'Pending corrections', value: pendingCorrections },
        ]),
      ],
    };
  },
};

const TODAY_SCOPE: ScopePermissions = { all: [P.ATTENDANCE_READ_ALL], team: [P.ATTENDANCE_READ_TEAM] };
const STATUS_LABEL: Record<string, string> = { ABSENT: 'Absent', NOT_YET_IN: 'Not checked in yet', ON_LEAVE: 'On leave', MISSING_CHECKOUT: 'Missing check-out' };

export const getAbsentEmployees: AiTool<typeof noArgs> = {
  name: 'get_absent_employees',
  description: 'Who is not at work today: counts of absent, not-yet-checked-in and on-leave employees (by department), within the caller’s access. The people are listed to the user directly.',
  args: noArgs,
  available: (c) => hasAnyScope(c, TODAY_SCOPE),
  async run({ db, caller, calendar, privacy: g }) {
    const scope = await requireScope(db, caller, TODAY_SCOPE);
    const people = (await db.employee.findMany({
      where: { AND: [employeeInScope(scope), workingWhere(calendar.today)] },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
      select: { id: true, firstName: true, lastName: true, department: { select: { name: true } } },
    })) as any[];
    const statuses = await todayStatuses(db, calendar, people.map((p) => p.id));
    const counts = countToday(statuses);
    const nonWorking = [...statuses.values()].find((s) => s === 'WEEKEND' || s === 'HOLIDAY') ?? null;
    const away = people.filter((p) => ['ABSENT', 'NOT_YET_IN', 'ON_LEAVE'].includes(statuses.get(p.id)!));
    const day = toDateOnly(calendar.today);
    return {
      forModel: {
        scope: scope.kind,
        date: day,
        nonWorkingDay: nonWorking,
        expectedAtWork: people.length,
        ...(() => {
          const cells = { present: counts.present, absent: counts.absent, notCheckedInYet: counts.notYetIn, onLeave: counts.onLeave };
          const absentByDepartment = tally(away.filter((p) => statuses.get(p.id) === 'ABSENT').map((p) => p.department?.name), 'No department');
          return g.tooSmall(people.length)
            ? { ...g.hideAll(cells), missingCheckout: SUPPRESSED, absentByDepartment: SUPPRESSED }
            : { ...g.partition(cells), missingCheckout: g.count(counts.missingCheckout), absentByDepartment: g.groups(absentByDepartment) };
        })(),
      },
      source: { label: 'Attendance today', period: day, scope: scope.kind },
      cards: [
        metrics(`Today (${day})`, [
          { label: 'Present', value: counts.present },
          { label: 'Absent', value: counts.absent },
          { label: 'Not checked in yet', value: counts.notYetIn },
          { label: 'On leave', value: counts.onLeave },
        ]),
        ...(away.length ? [table('Not at work today', [['name', 'Name'], ['department', 'Department'], ['status', 'Status']], away.map((p) => ({ name: fullName(p), department: p.department?.name ?? null, status: STATUS_LABEL[statuses.get(p.id)!] ?? null })))] : []),
      ],
    };
  },
};

export const getLeaveBalance: AiTool<typeof noArgs> = {
  name: 'get_leave_balance',
  description: 'The caller’s OWN leave balances for the current year, per leave type (allocated, adjusted, used, pending, available). Never another person’s.',
  args: noArgs,
  available: (c) => c.permissions.includes(P.LEAVE_READ_SELF) && c.employeeId !== null,
  async run({ db, caller, calendar }) {
    if (!caller.permissions.includes(P.LEAVE_READ_SELF) || !caller.employeeId) throw new ToolDeniedError();
    const year = calendar.today.getUTCFullYear();
    // Same computation as the employee dashboard (DASH-003): active types, this year's balance or the type's allocation.
    const [types, balances] = (await Promise.all([
      db.leaveType.findMany({ where: { isActive: true }, orderBy: { name: 'asc' } }),
      db.leaveBalance.findMany({ where: { employeeId: caller.employeeId, year } }),
    ])) as [any[], any[]];
    const byType = new Map<string, any>(balances.map((b) => [b.leaveTypeId, b]));
    const rows = types.map((t) => {
      const b = byType.get(t.id) ?? { allocated: t.annualAllocation, adjusted: 0, used: 0, pendingReserved: 0 };
      return { leaveType: label(t.name)!, allocated: b.allocated, adjusted: b.adjusted, used: b.used, pending: b.pendingReserved, available: availableDays(b) };
    });
    return {
      forModel: { scope: 'self', year, balances: rows },
      source: { label: 'Your leave balances', period: String(year), scope: 'self' },
      cards: rows.length ? [table(`Leave balances ${year}`, [['leaveType', 'Leave type'], ['allocated', 'Allocated'], ['adjusted', 'Adjusted'], ['used', 'Used'], ['pending', 'Pending'], ['available', 'Available']], rows)] : [],
    };
  },
};

export const getPendingLeaveRequests: AiTool<typeof noArgs> = {
  name: 'get_pending_leave_requests',
  description: 'Pending leave requests: for approvers, the requests waiting for their decision (same routing as the approval queue); for everyone else, their own pending requests.',
  args: noArgs,
  available: (c) => c.permissions.includes(P.LEAVE_DECIDE_ALL) || (c.permissions.includes(P.LEAVE_DECIDE_TEAM) && c.employeeId !== null) || (c.permissions.includes(P.LEAVE_READ_SELF) && c.employeeId !== null),
  async run({ db, caller, calendar, privacy: g }) {
    let where: any;
    let scope: 'company' | 'team' | 'self';
    if (caller.permissions.includes(P.LEAVE_DECIDE_ALL)) {
      where = companyPendingLeaveWhere(caller.employeeId);
      scope = 'company';
    } else if (caller.permissions.includes(P.LEAVE_DECIDE_TEAM) && caller.employeeId) {
      where = await managerPendingLeaveWhere(db, { userId: caller.userId, employeeId: caller.employeeId });
      scope = 'team';
    } else if (caller.permissions.includes(P.LEAVE_READ_SELF) && caller.employeeId) {
      where = { status: 'PENDING', employeeId: caller.employeeId };
      scope = 'self';
    } else throw new ToolDeniedError();
    const [rows, total] = (await Promise.all([
      db.leaveRequest.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: TABLE_ROW_LIMIT, include: { employee: { select: { firstName: true, lastName: true } }, leaveType: { select: { name: true } } } }),
      db.leaveRequest.count({ where }),
    ])) as [any[], number];
    const totalDays = (await db.leaveRequest.aggregate({ where, _sum: { days: true } })) as { _sum: { days: number | null } };
    const oldest = rows[0]?.createdAt as Date | undefined;
    const oldestWaitingDays = oldest ? Math.max(0, daysBetween(new Date(Date.UTC(oldest.getUTCFullYear(), oldest.getUTCMonth(), oldest.getUTCDate())), calendar.today)) : null;
    const byLeaveType = await leaveTypeTally(db, where);
    // Other people's requests: a queue of fewer than k says nothing beyond "a few" (its days and age describe them).
    const few = scope !== 'self' && g.tooSmall(total);
    return {
      forModel: {
        scope,
        meaning: scope === 'self' ? 'your own pending requests' : 'requests waiting for your decision',
        pendingRequests: scope === 'self' ? total : g.count(total),
        totalDays: few ? SUPPRESSED : round2(totalDays._sum.days ?? 0),
        byLeaveType: scope === 'self' ? byLeaveType : few ? SUPPRESSED : g.groups(byLeaveType),
        oldestWaitingDays: few ? SUPPRESSED : oldestWaitingDays,
      },
      source: { label: scope === 'self' ? 'Your leave requests' : 'Leave approval queue', period: `as of ${toDateOnly(calendar.today)}`, scope },
      cards: total
        ? [table(scope === 'self' ? 'Your pending leave requests' : 'Waiting for your decision', [['name', 'Employee'], ['leaveType', 'Leave type'], ['start', 'From'], ['end', 'To'], ['days', 'Days'], ['submitted', 'Submitted']], rows.map((r) => ({ name: fullName(r.employee), leaveType: r.leaveType?.name ?? null, start: toDateOnly(r.startDate), end: toDateOnly(r.endDate), days: r.days, submitted: toDateOnly(r.createdAt) })), total)]
        : [],
    };
  },
};

const LEAVE_SCOPE: ScopePermissions = { all: [P.LEAVE_READ_ALL], team: [P.LEAVE_READ_TEAM], self: [P.LEAVE_READ_SELF] };
const leavePeriodArgs = z.strictObject({ period: z.enum(['today', 'this_week', 'next_week', 'this_month']).default('this_week') });

export const getLeaveCalendar: AiTool<typeof leavePeriodArgs> = {
  name: 'get_leave_calendar',
  description: 'Who is on leave (approved, plus pending requests flagged as pending) during a period, by leave type, within the caller’s access.',
  args: leavePeriodArgs,
  available: (c) => hasAnyScope(c, LEAVE_SCOPE),
  async run({ db, caller, calendar, privacy: g }, { period }) {
    const scope = await requireScope(db, caller, LEAVE_SCOPE);
    const range = periodRange(period, calendar.today);
    const where = { ...ownedInScope(scope), status: { in: ['APPROVED', 'PENDING'] }, startDate: { lte: range.end }, endDate: { gte: range.start } };
    const [rows, total] = (await Promise.all([
      db.leaveRequest.findMany({ where, orderBy: [{ startDate: 'asc' }, { id: 'asc' }], take: TABLE_ROW_LIMIT, include: { employee: { select: { firstName: true, lastName: true } }, leaveType: { select: { name: true } } } }),
      db.leaveRequest.count({ where }),
    ])) as [any[], number];
    // Counts over the whole period, not only the rows listed in the card (at most TABLE_ROW_LIMIT).
    const [statusGroups, approvedPeople, byLeaveTypeAll] = (await Promise.all([
      db.leaveRequest.groupBy({ by: ['status'], where, _count: { _all: true } }),
      db.leaveRequest.groupBy({ by: ['employeeId'], where: { ...where, status: 'APPROVED' } }),
      leaveTypeTally(db, where),
    ])) as [{ status: string; _count: { _all: number } }[], unknown[], Record<string, number>];
    const approvedCount = statusGroups.find((g) => g.status === 'APPROVED')?._count._all ?? 0;
    return {
      forModel: (() => {
        const status = { approved: approvedCount, pending: total - approvedCount };
        const people = approvedPeople.length;
        const byLeaveType = byLeaveTypeAll;
        const base = { scope: scope.kind, period: range.text, listedToUser: Math.min(total, TABLE_ROW_LIMIT) };
        if (scope.kind === 'self') return { ...base, requests: total, ...status, peopleOnApprovedLeave: people, byLeaveType };
        if (g.tooSmall(total)) return { ...base, requests: SUPPRESSED, ...g.hideAll(status), peopleOnApprovedLeave: SUPPRESSED, byLeaveType: SUPPRESSED };
        return { ...base, requests: total, ...g.partition(status), peopleOnApprovedLeave: g.count(people), byLeaveType: g.groups(byLeaveType) };
      })(),
      source: { label: 'Leave calendar', period: range.text, scope: scope.kind },
      cards: total
        ? [table(`Leave, ${range.text}`, [['name', 'Employee'], ['leaveType', 'Leave type'], ['start', 'From'], ['end', 'To'], ['days', 'Days'], ['status', 'Status']], rows.map((r) => ({ name: fullName(r.employee), leaveType: r.leaveType?.name ?? null, start: toDateOnly(r.startDate), end: toDateOnly(r.endDate), days: r.days, status: r.status === 'APPROVED' ? 'Approved' : 'Pending' })), total)]
        : [],
    };
  },
};

const onboardingArgs = z.strictObject({ filter: z.enum(['all', 'not_completed', 'overdue']).default('all') });

export const getOnboardingProgress: AiTool<typeof onboardingArgs> = {
  name: 'get_onboarding_progress',
  description: 'Onboarding checklist progress: for HR, every onboarding employee (completion, overdue tasks), optionally only those not completed or with overdue tasks; for others, their own checklist.',
  args: onboardingArgs,
  available: (c) => c.permissions.includes(P.ONBOARDING_READ_ALL) || (c.permissions.includes(P.ONBOARDING_READ_SELF) && c.employeeId !== null),
  async run({ db, caller, calendar, privacy: g }, { filter }) {
    const all = caller.permissions.includes(P.ONBOARDING_READ_ALL);
    if (!all && !(caller.permissions.includes(P.ONBOARDING_READ_SELF) && caller.employeeId)) throw new ToolDeniedError();
    const today = calendar.today;
    // Same population as the onboarding progress screen (ONB-004): onboarding, or holding a checklist.
    const where = all ? { AND: [NOT_INACTIVE, { OR: [{ status: 'ONBOARDING' }, { onboardingTasks: { some: {} } }] }] } : { id: caller.employeeId };
    const people = (await db.employee.findMany({
      where,
      orderBy: [{ joiningDate: 'desc' }, { firstName: 'asc' }, { id: 'asc' }],
      select: { id: true, firstName: true, lastName: true, joiningDate: true, onboardingTasks: { select: { completed: true, dueDate: true, title: true } } },
    })) as any[];
    const rows = people.map((p) => {
      const pr = onboardingProgress(p.onboardingTasks);
      const overdue = p.onboardingTasks.filter((t: any) => !t.completed && t.dueDate && t.dueDate < today).length;
      return { p, pr, overdue };
    });
    const shown = rows.filter((r) => filter === 'all' || (filter === 'overdue' ? r.overdue > 0 : r.pr.status !== 'COMPLETED'));
    const count = (s: string) => rows.filter((r) => r.pr.status === s).length;
    const scope = all ? ('company' as const) : ('self' as const);
    return {
      forModel: (() => {
        const progress = { notStarted: count('NOT_STARTED'), inProgress: count('IN_PROGRESS'), completed: count('COMPLETED') };
        const withOverdue = rows.filter((r) => r.overdue > 0).length;
        const overdueTasks = rows.reduce((n, r) => n + r.overdue, 0);
        const average = rows.length ? Math.round(rows.reduce((n, r) => n + r.pr.percentage, 0) / rows.length) : null;
        const base = { scope, filter, employees: rows.length };
        if (scope === 'self') return { ...base, ...progress, employeesWithOverdueTasks: withOverdue, overdueTasks, averageCompletionPercent: average, matchingFilter: shown.length };
        if (g.tooSmall(rows.length)) return { ...base, ...g.hideAll(progress), employeesWithOverdueTasks: SUPPRESSED, overdueTasks: SUPPRESSED, averageCompletionPercent: SUPPRESSED, matchingFilter: SUPPRESSED };
        const overduePeople = g.count(withOverdue);
        return { ...base, ...g.partition(progress), employeesWithOverdueTasks: overduePeople, overdueTasks: overduePeople === SUPPRESSED ? SUPPRESSED : overdueTasks, averageCompletionPercent: average, matchingFilter: g.count(shown.length) };
      })(),
      source: { label: scope === 'self' ? 'Your onboarding checklist' : 'Onboarding checklists', period: `as of ${toDateOnly(today)}`, scope },
      cards: shown.length
        ? [table(scope === 'self' ? 'Your onboarding' : 'Onboarding progress', [['name', 'Employee'], ['joined', 'Joining date'], ['status', 'Status'], ['percent', 'Done %'], ['overdue', 'Overdue tasks']], shown.map((r) => ({ name: fullName(r.p), joined: r.p.joiningDate ? toDateOnly(r.p.joiningDate) : null, status: r.pr.status.replace('_', ' ').toLowerCase(), percent: r.pr.percentage, overdue: r.overdue })), shown.length)]
        : [],
    };
  },
};

export const getDepartmentStatistics: AiTool<typeof noArgs> = {
  name: 'get_department_statistics',
  description: 'Headcount per department (current employees), within the caller’s access.',
  args: noArgs,
  available: (c) => hasAnyScope(c, EMPLOYEE_SCOPE),
  async run({ db, caller, calendar, privacy: g }) {
    const scope = await requireScope(db, caller, EMPLOYEE_SCOPE);
    const groups = (await db.employee.groupBy({ by: ['departmentId'], where: { AND: [employeeInScope(scope), NOT_INACTIVE] }, _count: { _all: true } })) as { departmentId: string | null; _count: { _all: number } }[];
    const ids = groups.map((g) => g.departmentId).filter((x): x is string => Boolean(x));
    const depts = ids.length ? ((await db.department.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })) as { id: string; name: string }[]) : [];
    const nameOf = new Map(depts.map((d) => [d.id, d.name]));
    const rows = groups
      .map((g) => ({ department: g.departmentId ? (label(nameOf.get(g.departmentId)) ?? 'Unknown') : 'No department', headcount: g._count._all }))
      .sort((a, b) => b.headcount - a.headcount || a.department.localeCompare(b.department));
    return {
      // Departments smaller than k are not named to the provider: they are merged into one "Other groups" entry.
      forModel: { scope: scope.kind, departments: Object.entries(g.groups(Object.fromEntries(rows.map((r) => [r.department, r.headcount])))).map(([department, headcount]) => ({ department, headcount })), total: rows.reduce((n, r) => n + r.headcount, 0) },
      source: { label: 'Employee records by department', period: `as of ${toDateOnly(calendar.today)}`, scope: scope.kind },
      cards: rows.length ? [table('Headcount by department', [['department', 'Department'], ['headcount', 'Employees']], rows)] : [],
    };
  },
};

const SUMMARY_SCOPE: ScopePermissions = { all: [P.EMPLOYEE_READ_ALL, P.ATTENDANCE_READ_ALL, P.LEAVE_READ_ALL], team: [P.EMPLOYEE_READ_TEAM, P.ATTENDANCE_READ_TEAM, P.LEAVE_READ_TEAM] };
const monthArgs = z.strictObject({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe('Month as YYYY-MM. Omit for the current month.') });

export const getMonthlyHrSummary: AiTool<typeof monthArgs> = {
  name: 'get_monthly_hr_summary',
  description: 'One month at a glance, within the caller’s access: joiners and leavers, attendance totals, approved leave days, and approvals pending now. Covers the current month or one of the previous 24.',
  args: monthArgs,
  available: (c) => hasAnyScope(c, SUMMARY_SCOPE),
  async run({ db, caller, calendar, privacy: g }, { month }) {
    const scope = await requireScope(db, caller, SUMMARY_SCOPE);
    const today = calendar.today;
    const [y, m] = month ? month.split('-').map(Number) : [today.getUTCFullYear(), today.getUTCMonth() + 1];
    const start = new Date(Date.UTC(y!, m! - 1, 1));
    const end = new Date(Date.UTC(y!, m!, 0));
    const monthsBack = (today.getUTCFullYear() - y!) * 12 + (today.getUTCMonth() + 1 - m!);
    if (monthsBack < 0 || monthsBack > 24) return { forModel: { error: 'month_out_of_range', note: 'Only the current month and the previous 24 months are available.' }, source: { label: 'Monthly HR summary' }, cards: [] };
    const text = `${toDateOnly(start)} to ${toDateOnly(end)}`;
    const range = { gte: start, lte: end };
    const [joiners, leavers, leave, corrections] = (await Promise.all([
      db.employee.findMany({ where: { AND: [employeeInScope(scope), { joiningDate: range }] }, orderBy: [{ joiningDate: 'asc' }, { id: 'asc' }], select: { firstName: true, lastName: true, joiningDate: true, department: { select: { name: true } } } }),
      db.employee.count({ where: { AND: [employeeInScope(scope), { exitDate: range }] } }),
      db.leaveRequest.aggregate({ where: { ...ownedInScope(scope), status: 'APPROVED', startDate: range }, _sum: { days: true }, _count: { _all: true } }),
      db.attendanceCorrection.count({ where: { ...ownedInScope(scope), status: 'PENDING' } }),
    ])) as [any[], number, any, number];
    const pendingLeave =
      scope.kind === 'company'
        ? caller.permissions.includes(P.LEAVE_DECIDE_ALL)
          ? ((await db.leaveRequest.count({ where: companyPendingLeaveWhere(caller.employeeId) })) as number)
          : null
        : caller.employeeId && caller.permissions.includes(P.LEAVE_DECIDE_TEAM)
          ? ((await db.leaveRequest.count({ where: await managerPendingLeaveWhere(db, { userId: caller.userId, employeeId: caller.employeeId }, scope.employeeIds) })) as number)
          : null;
    const attendanceEnd = end > today ? today : end;
    const { employees: covered, summary } = await attendanceInRange(db, calendar, scope, start, attendanceEnd);
    const leaveRequests = g.count(leave._count?._all ?? 0);
    return {
      forModel: {
        scope: scope.kind,
        period: text,
        attendanceCountedThrough: toDateOnly(attendanceEnd),
        joiners: joiners.length,
        joinersByDepartment: g.groups(tally(joiners.map((j) => j.department?.name), 'No department')),
        leavers: g.count(leavers),
        approvedLeaveRequestsStarting: leaveRequests,
        approvedLeaveDays: leaveRequests === SUPPRESSED ? SUPPRESSED : round2(leave._sum?.days ?? 0),
        attendance: { employeesCovered: covered, ...protectAttendance(g, covered, summary, {}) },
        pendingNow: { leaveApprovals: pendingLeave === null ? null : g.count(pendingLeave), attendanceCorrections: g.count(corrections) },
      },
      source: { label: 'Employee, attendance and leave records', period: text, scope: scope.kind },
      cards: [
        metrics(`Month ${toDateOnly(start).slice(0, 7)}`, [
          { label: 'Joiners', value: joiners.length },
          { label: 'Leavers', value: leavers },
          { label: 'Approved leave days', value: round2(leave._sum?.days ?? 0) },
          { label: 'Absent days', value: summary.absent },
          { label: 'Missing check-outs', value: summary.missingCheckout },
          ...(pendingLeave === null ? [] : [{ label: 'Leave approvals pending', value: pendingLeave }]),
        ]),
        ...(joiners.length ? [table('Joiners', [['name', 'Employee'], ['joined', 'Joining date'], ['department', 'Department']], joiners.map((j) => ({ name: fullName(j), joined: toDateOnly(j.joiningDate), department: j.department?.name ?? null })))] : []),
      ],
    };
  },
};

/** The allowlist. A tool not in this list cannot be called, whatever the model asks for. */
export const HR_TOOLS: readonly AiTool<any>[] = [
  getEmployeeStatistics,
  getEmployeeDirectory,
  getAttendanceSummary,
  getAbsentEmployees,
  getLeaveBalance,
  getPendingLeaveRequests,
  getLeaveCalendar,
  getOnboardingProgress,
  getDepartmentStatistics,
  getMonthlyHrSummary,
];

export type { ToolContext, ToolOutput };
