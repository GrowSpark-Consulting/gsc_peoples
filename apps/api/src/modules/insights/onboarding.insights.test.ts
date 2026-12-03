import { describe, expect, it } from 'vitest';
import { createGroupPrivacy } from '../ai/tools/group-privacy';
import { resolveRange } from './insights.period';
import { computeOnboardingInsights, type OnboardingEmployeeRow } from './onboarding.insights';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe('onboarding insights', () => {
  it('computes task totals, cohort on-time completion, and suppresses small departments', () => {
    const today = d('2026-12-03');
    const range = resolveRange({ from: '2026-11-20', to: '2026-12-03' }, today); // prev: 11-06..11-19, cur: 11-20..12-03
    const list: OnboardingEmployeeRow[] = [
      // Previous cohort: 2 tasks with dueDate, 1 on time, 1 late -> 50%
      {
        name: 'Prev One',
        department: 'Engineering',
        joiningDate: d('2026-11-10'),
        tasks: [
          { completed: true, dueDate: d('2026-11-15'), completedAt: new Date('2026-11-15T10:00:00Z') },
          { completed: true, dueDate: d('2026-11-15'), completedAt: new Date('2026-11-16T10:00:00Z') }, // late
        ],
      },
      // Current cohort: 1 task with dueDate on time, 1 overdue, 1 without dueDate -> 50% onTime? Wait: 1/2 = 50%
      {
        name: 'Cur Overdue',
        department: 'Finance',
        joiningDate: d('2026-11-25'),
        tasks: [
          { completed: true, dueDate: d('2026-11-30'), completedAt: new Date('2026-11-29T10:00:00Z') },
          { completed: false, dueDate: d('2026-12-01'), completedAt: null }, // overdue
          { completed: false, dueDate: null, completedAt: null }, // without due date
        ],
      },
    ];

    const out = computeOnboardingInsights(list, range, today, 'company', createGroupPrivacy(5));
    expect(out.totals).toEqual({
      employees: 2,
      tasks: 5,
      completedTasks: 3,
      completionPercent: 60,
      pendingTasks: 2,
      overdueTasks: 1,
      completedLate: 1,
      withoutDueDate: 1,
      employeesWithOverdue: 1,
    });
    expect(out.cohorts).toEqual({
      current: { employees: 1, onTimePercent: 50 },
      previous: { employees: 1, onTimePercent: 50 },
      change: 0,
    });
    expect(out.overdueByDepartment).toEqual([
      { hidden: true, label: 'Finance' },
      { hidden: true, label: 'Engineering' },
    ]);
    expect(out.employees[0]).toMatchObject({ name: 'Cur Overdue', overdueTasks: 1, status: 'IN_PROGRESS' });
  });

  it('returns empty overdueByDepartment for self scope', () => {
    const today = d('2026-12-03');
    const range = resolveRange({ from: '2026-11-20', to: '2026-12-03' }, today);
    const out = computeOnboardingInsights(
      [{ name: 'Me', department: 'Engineering', joiningDate: d('2026-11-25'), tasks: [] }],
      range,
      today,
      'self',
      createGroupPrivacy(5),
    );
    expect(out.overdueByDepartment).toEqual([]);
    expect(out.employeesTotal).toBe(1);
  });
});
