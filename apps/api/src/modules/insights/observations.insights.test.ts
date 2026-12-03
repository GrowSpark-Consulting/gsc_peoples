import { describe, expect, it } from 'vitest';
import { createGroupPrivacy } from '../ai/tools/group-privacy';
import { buildObservations, type ObservationInputs } from './observations.insights';

const emptyInputs = (): ObservationInputs => ({
  scope: 'company',
  overview: {
    headcount: { current: 20, expectedAtWork: 20, basis: 'snapshot' },
    joiners: { current: 2, previous: 1, basis: 'period' },
    exits: { current: 0, previous: 0, basis: 'period' },
    turnover: { currentPercent: 0, previousPercent: 0, averageHeadcount: 20, basis: 'reconstructed' },
    headcountTrend: { basis: 'reconstructed', points: [] },
    byDepartment: [],
    byStatus: [],
    byEmploymentType: [],
    dataQuality: { missingJoiningDate: 0, exitedWithoutExitDate: 0 },
  },
  attendance: {
    current: { presentDays: 100, absentDays: 10, onLeaveDays: 5, holidayDays: 0, missingCheckouts: 0, hoursWorked: 800, attendanceRate: 90.9, peopleCovered: 20 },
    previous: { presentDays: 105, absentDays: 5, onLeaveDays: 5, holidayDays: 0, missingCheckouts: 0, hoursWorked: 840, attendanceRate: 95.5, peopleCovered: 20 },
    rateChange: -4.6,
    series: [],
    byDepartment: [
      { hidden: false, label: 'Sales', people: 6, value: 30, rate: 80 },
      { hidden: true, label: 'Finance' },
    ],
  },
  leave: {
    current: { approvedDays: 20, peopleOnLeave: 6, requestsSubmitted: 8 },
    previous: { approvedDays: 10, peopleOnLeave: 5, requestsSubmitted: 4 },
    approvedDaysChange: 100,
    pending: { now: 10, olderThan7Days: 6 },
    series: [],
    byType: [],
    pendingByDepartment: [
      { hidden: false, label: 'Sales', people: 5, value: 6, rate: null },
      { hidden: true, label: 'Finance' },
    ],
    utilization: { year: 2026, entitledDays: 200, usedDays: 50, percent: 25 },
    upcoming: { days: 14, rows: [], total: 0 },
  },
  onboarding: {
    totals: { employees: 6, tasks: 12, completedTasks: 6, completionPercent: 50, pendingTasks: 6, overdueTasks: 3, completedLate: 0, withoutDueDate: 0, employeesWithOverdue: 5 },
    cohorts: { current: { employees: 5, onTimePercent: 60 }, previous: { employees: 5, onTimePercent: 80 }, change: -20 },
    overdueByDepartment: [],
    employees: [],
    employeesTotal: 6,
  },
});

describe('observations insights', () => {
  it('emits deterministic observations from unsuppressed metrics only', () => {
    const res = buildObservations(emptyInputs(), createGroupPrivacy(5));
    const kinds = res.observations.map((o) => o.kind);
    expect(kinds).toEqual([
      'attendance_rate_change',
      'department_attendance_lower',
      'leave_days_change',
      'pending_leave_concentration',
      'pending_leave_waiting',
      'onboarding_on_time_change',
      'onboarding_overdue',
    ]);
    expect(res.observations.every((o) => o.wording === 'server' && /^c[0-9]{1,2}$/.test(o.id))).toBe(true);
    // Finance was hidden, so it must never appear in any observation text or facts
    expect(JSON.stringify(res.observations)).not.toContain('Finance');
  });

  it('suppresses observations when counts or populations are below k and reports insufficient without numbers', () => {
    const inp = emptyInputs();
    inp.scope = 'team';
    inp.overview.exits = { current: 2, previous: 0, basis: 'period' }; // 2 < k=5 -> suppressed
    inp.attendance.current.peopleCovered = 3; // < 5 -> suppressed
    inp.leave.current.peopleOnLeave = 2; // < 5 -> suppressed
    inp.leave.pending = { now: 3, olderThan7Days: 2 }; // < 5 -> suppressed
    inp.onboarding = null;

    const res = buildObservations(inp, createGroupPrivacy(5));
    expect(res.observations).toEqual([]);
    expect(res.insufficient.map((i) => i.area)).toEqual(['workforce', 'attendance', 'leave', 'onboarding']);
    // No numbers in insufficient reasons
    expect(res.insufficient.every((i) => !/\d/.test(i.reason))).toBe(true);
  });
});
