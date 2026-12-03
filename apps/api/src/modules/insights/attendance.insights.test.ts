import { describe, expect, it } from 'vitest';
import type { AttendanceDay } from '../attendance/month';
import { createGroupPrivacy } from '../ai/tools/group-privacy';
import { createAttendanceAccumulator } from './attendance.insights';
import { resolveRange } from './insights.period';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const day = (date: string, status: AttendanceDay['status'], workedMinutes: number | null = null): AttendanceDay => ({
  date,
  status,
  checkInAt: null,
  checkOutAt: null,
  workedMinutes,
  halfDayLeave: false,
  holidayName: null,
  corrected: false,
});

describe('attendance insights', () => {
  it('accumulates current vs previous totals, rateChange, series, and suppresses small departments', () => {
    const today = d('2026-12-03');
    const range = resolveRange({ from: '2026-11-30', to: '2026-12-03' }, today); // 4 days: prev 11-26..11-29, cur 11-30..12-03
    const acc = createAttendanceAccumulator(range);

    // 5 people in Engineering (visible)
    for (let i = 1; i <= 5; i++) {
      acc.add(`eng-${i}`, 'Engineering', day('2026-11-27', 'PRESENT', 480));
      acc.add(`eng-${i}`, 'Engineering', day('2026-12-01', 'PRESENT', 480));
      acc.add(`eng-${i}`, 'Engineering', day('2026-12-02', i === 1 ? 'ABSENT' : 'PRESENT', i === 1 ? null : 480));
    }
    // 2 people in Finance (< 5, triggers secondary suppression on Engineering too because 2 < 5!)
    acc.add('fin-1', 'Finance', day('2026-12-01', 'ABSENT'));
    acc.add('fin-2', 'Finance', day('2026-12-01', 'ON_LEAVE'));

    const res = acc.result('company', createGroupPrivacy(5));
    expect(res.previous.presentDays).toBe(5);
    expect(res.previous.attendanceRate).toBe(100);
    // Current: Eng has 9 present, 1 absent; Fin has 0 present, 1 absent, 1 onLeave => 9 present, 2 absent => 9/11 = 81.8%
    expect(res.current.presentDays).toBe(9);
    expect(res.current.absentDays).toBe(2);
    expect(res.current.onLeaveDays).toBe(1);
    expect(res.current.attendanceRate).toBe(81.8);
    expect(res.rateChange).toBe(-18.2);
    expect(res.series).toHaveLength(4);
    expect(res.byDepartment).toEqual([
      { hidden: true, label: 'Engineering' },
      { hidden: true, label: 'Finance' },
    ]);
  });

  it('omits byDepartment for self scope', () => {
    const today = d('2026-12-03');
    const range = resolveRange({ from: '2026-12-01', to: '2026-12-03' }, today);
    const acc = createAttendanceAccumulator(range);
    acc.add('me', 'Engineering', day('2026-12-01', 'MISSING_CHECKOUT', 0));
    const res = acc.result('self', createGroupPrivacy(5));
    expect(res.current.presentDays).toBe(1);
    expect(res.current.missingCheckouts).toBe(1);
    expect(res.byDepartment).toEqual([]);
  });
});
