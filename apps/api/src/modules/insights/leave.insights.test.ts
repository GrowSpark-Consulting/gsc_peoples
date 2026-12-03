import { describe, expect, it } from 'vitest';
import { createGroupPrivacy } from '../ai/tools/group-privacy';
import { resolveRange } from './insights.period';
import { computeLeaveInsights, type LeaveRequestRow } from './leave.insights';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const calendar = {
  today: d('2026-12-03'),
  workingDays: [1, 2, 3, 4, 5],
  holidays: new Set<string>(),
};

const req = (overrides: Partial<LeaveRequestRow> = {}): LeaveRequestRow => ({
  employeeId: 'e1',
  department: 'Engineering',
  leaveType: 'Annual',
  startDate: d('2026-12-01'),
  endDate: d('2026-12-01'),
  dayType: 'FULL_DAY',
  status: 'APPROVED',
  days: 1,
  createdAt: d('2026-11-28'),
  employeeName: 'Ada Lovelace',
  ...overrides,
});

describe('leave insights', () => {
  it('computes approved days, change, pending age, utilization, and suppresses small groups', () => {
    const range = resolveRange({ from: '2026-11-30', to: '2026-12-03' }, calendar.today); // prev: 11-26..11-29 (Thu,Fri), cur: 11-30..12-03 (Mon-Thu)
    const requests: LeaveRequestRow[] = [
      // Previous period: 1 day (Thu 11-26)
      req({ employeeId: 'e1', startDate: d('2026-11-26'), endDate: d('2026-11-26'), createdAt: d('2026-11-20') }),
      // Current period: 5 people on Annual leave (1 day each) + 1 person on Sick leave (0.5 day)
      ...Array.from({ length: 5 }, (_, i) =>
        req({ employeeId: `e${i + 1}`, leaveType: 'Annual', startDate: d('2026-12-01'), endDate: d('2026-12-01'), createdAt: d('2026-12-01') }),
      ),
      req({ employeeId: 'e6', leaveType: 'Sick', dayType: 'HALF_DAY', days: 0.5, startDate: d('2026-12-02'), endDate: d('2026-12-02'), createdAt: d('2026-12-02') }),
    ];
    const pending: LeaveRequestRow[] = [
      req({ employeeId: 'e1', status: 'PENDING', department: 'Engineering', createdAt: d('2026-11-20') }), // >7 days old
      req({ employeeId: 'e2', status: 'PENDING', department: 'Engineering', createdAt: d('2026-12-02') }),
    ];

    const out = computeLeaveInsights(
      requests,
      pending,
      [],
      { entitledDays: 100, usedDays: 25 },
      calendar,
      range,
      'company',
      createGroupPrivacy(5),
    );

    expect(out.current).toEqual({ approvedDays: 5.5, peopleOnLeave: 6, requestsSubmitted: 6 });
    expect(out.previous).toEqual({ approvedDays: 1, peopleOnLeave: 1, requestsSubmitted: 0 });
    expect(out.approvedDaysChange).toBe(450);
    expect(out.pending).toEqual({ now: 2, olderThan7Days: 1 });
    expect(out.utilization).toEqual({ year: 2026, entitledDays: 100, usedDays: 25, percent: 25 });
    // Sick has 1 person (< 5) -> secondary suppression hides Annual too
    expect(out.byType).toEqual([
      { hidden: true, label: 'Annual' },
      { hidden: true, label: 'Sick' },
    ]);
    // Pending dept Engineering has 2 people (< 5) -> hidden
    expect(out.pendingByDepartment).toEqual([{ hidden: true, label: 'Engineering' }]);
  });

  it('does not suppress self scope byType and omits pendingByDepartment', () => {
    const range = resolveRange({ from: '2026-11-30', to: '2026-12-03' }, calendar.today);
    const out = computeLeaveInsights(
      [req({ employeeId: 'me', leaveType: 'Annual', startDate: d('2026-12-01'), endDate: d('2026-12-01') })],
      [req({ employeeId: 'me', status: 'PENDING', createdAt: d('2026-11-20') })],
      [],
      { entitledDays: 20, usedDays: 4 },
      calendar,
      range,
      'self',
      createGroupPrivacy(5),
    );
    expect(out.byType).toEqual([{ hidden: false, label: 'Annual', people: 1, value: 1, rate: 100 }]);
    expect(out.pendingByDepartment).toEqual([]);
  });
});
