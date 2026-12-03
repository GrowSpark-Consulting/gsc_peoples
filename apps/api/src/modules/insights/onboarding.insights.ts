/* eslint-disable @typescript-eslint/no-explicit-any -- the tenant facade returns untyped rows */
import type { InsightsOnboarding } from '@gsc/contracts';
import type { TenantDb } from '../../database/tenant';
import { toDateOnly } from '../attendance/attendance.rules';
import type { GroupPrivacy } from '../ai/tools/group-privacy';
import { employeeInScope, type DataScope } from '../ai/tools/tool.types';
import { NOT_INACTIVE, onboardingProgress } from '../dashboard/workforce-metrics';
import type { DateRange, ResolvedRange } from './insights.period';
import { cleanLabel, diff, pct, protectRows } from './insights.privacy';

/**
 * Onboarding intelligence. Uses the same population as the onboarding progress screen (ONB-004): employees who are
 * ONBOARDING or hold at least one onboarding task (or the caller's own checklist for `self` scope).
 */

export interface OnboardingTaskRow {
  completed: boolean;
  dueDate: Date | null;
  completedAt: Date | null;
}

export interface OnboardingEmployeeRow {
  name: string;
  department: string;
  joiningDate: Date | null;
  tasks: OnboardingTaskRow[];
}

const dayOf = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const within = (d: Date | null, r: DateRange) => d !== null && d >= r.start && d <= r.end;

function cohortStats(list: readonly OnboardingEmployeeRow[], r: DateRange) {
  const members = list.filter((e) => within(e.joiningDate, r));
  let dueTasks = 0;
  let onTime = 0;
  for (const m of members) {
    for (const t of m.tasks) {
      if (!t.dueDate) continue;
      dueTasks += 1;
      if (t.completed && t.completedAt && dayOf(t.completedAt) <= t.dueDate) onTime += 1;
    }
  }
  return { employees: members.length, onTimePercent: pct(onTime, dueTasks) };
}

export function computeOnboardingInsights(
  list: readonly OnboardingEmployeeRow[],
  range: ResolvedRange,
  today: Date,
  scope: DataScope['kind'],
  g: GroupPrivacy,
): Omit<InsightsOnboarding, 'meta'> {
  let tasks = 0;
  let completedTasks = 0;
  let pendingTasks = 0;
  let overdueTasks = 0;
  let completedLate = 0;
  let withoutDueDate = 0;
  let employeesWithOverdue = 0;

  const deptMap = new Map<string, { people: number; withOverdue: number }>();
  const employeeRows: { name: string; joiningDate: string | null; status: 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED'; percent: number; overdueTasks: number }[] = [];

  for (const e of list) {
    const pr = onboardingProgress(e.tasks);
    let empOverdue = 0;
    for (const t of e.tasks) {
      tasks += 1;
      if (!t.dueDate) withoutDueDate += 1;
      if (t.completed) {
        completedTasks += 1;
        if (t.dueDate && t.completedAt && dayOf(t.completedAt) > t.dueDate) completedLate += 1;
      } else {
        pendingTasks += 1;
        if (t.dueDate && t.dueDate < today) {
          overdueTasks += 1;
          empOverdue += 1;
        }
      }
    }
    if (empOverdue > 0) employeesWithOverdue += 1;

    const d = deptMap.get(e.department) ?? { people: 0, withOverdue: 0 };
    d.people += 1;
    if (empOverdue > 0) d.withOverdue += 1;
    deptMap.set(e.department, d);

    employeeRows.push({
      name: e.name,
      joiningDate: e.joiningDate ? toDateOnly(e.joiningDate) : null,
      status: pr.status,
      percent: pr.percentage,
      overdueTasks: empOverdue,
    });
  }

  employeeRows.sort(
    (a, b) =>
      b.overdueTasks - a.overdueTasks ||
      (b.joiningDate ?? '').localeCompare(a.joiningDate ?? '') ||
      a.name.localeCompare(b.name),
  );

  const deptRows = [...deptMap.entries()]
    .map(([label, v]) => ({ label, people: v.people, withOverdue: v.withOverdue }))
    .sort((a, b) => b.withOverdue - a.withOverdue || b.people - a.people || a.label.localeCompare(b.label));

  const currentCohort = cohortStats(list, range.current);
  const previousCohort = cohortStats(list, range.previous);

  return {
    totals: {
      employees: list.length,
      tasks,
      completedTasks,
      completionPercent: pct(completedTasks, tasks),
      pendingTasks,
      overdueTasks,
      completedLate,
      withoutDueDate,
      employeesWithOverdue,
    },
    cohorts: {
      current: currentCohort,
      previous: previousCohort,
      change: diff(currentCohort.onTimePercent, previousCohort.onTimePercent),
    },
    overdueByDepartment:
      scope === 'self'
        ? []
        : protectRows(deptRows, g, (r) => ({ value: r.withOverdue, rate: pct(r.withOverdue, r.people) })),
    employees: employeeRows.slice(0, 50),
    employeesTotal: list.length,
  };
}

export async function onboardingInsights(db: TenantDb, scope: DataScope, range: ResolvedRange, today: Date, g: GroupPrivacy) {
  const where =
    scope.kind === 'self'
      ? employeeInScope(scope)
      : { AND: [NOT_INACTIVE, { OR: [{ status: 'ONBOARDING' }, { onboardingTasks: { some: {} } }] }] };

  const rows = (await db.employee.findMany({
    where,
    select: {
      firstName: true,
      lastName: true,
      joiningDate: true,
      department: { select: { name: true } },
      onboardingTasks: { select: { completed: true, dueDate: true, completedAt: true } },
    },
  })) as any[];

  const list: OnboardingEmployeeRow[] = rows.map((r) => ({
    name: `${r.firstName} ${r.lastName}`.trim() || 'Employee',
    department: cleanLabel(r.department?.name, 'No department'),
    joiningDate: r.joiningDate,
    tasks: r.onboardingTasks,
  }));

  return computeOnboardingInsights(list, range, today, scope.kind, g);
}
