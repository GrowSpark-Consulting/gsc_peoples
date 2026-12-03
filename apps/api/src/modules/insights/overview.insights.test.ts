import { describe, expect, it } from 'vitest';
import { createGroupPrivacy } from '../ai/tools/group-privacy';
import { resolveRange } from './insights.period';
import { computeOverview, employedOn, type OverviewEmployee } from './overview.insights';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const emp = (overrides: Partial<OverviewEmployee> = {}): OverviewEmployee => ({
  status: 'ACTIVE',
  employmentType: 'FULL_TIME',
  joiningDate: d('2025-01-01'),
  exitDate: null,
  createdAt: d('2025-01-01'),
  department: 'Engineering',
  ...overrides,
});

describe('overview insights', () => {
  it('reconstructs employedOn honestly when joiningDate or exitDate is missing', () => {
    const noJoin = emp({ joiningDate: null, createdAt: new Date('2026-11-15T14:30:00Z') });
    expect(employedOn(noJoin, d('2026-11-14'))).toBe(false);
    expect(employedOn(noJoin, d('2026-11-15'))).toBe(true);

    const exited = emp({ status: 'TERMINATED', joiningDate: d('2026-01-01'), exitDate: d('2026-11-20') });
    expect(employedOn(exited, d('2026-11-20'))).toBe(true);
    expect(employedOn(exited, d('2026-11-21'))).toBe(false);

    const missingExit = emp({ status: 'INACTIVE', joiningDate: d('2026-01-01'), exitDate: null });
    expect(employedOn(missingExit, d('2026-11-20'))).toBeNull();
  });

  it('computes headcount, joiners, exits, turnover, data quality and suppresses small breakdowns', () => {
    const today = d('2026-12-03');
    const range = resolveRange({ from: '2026-11-04', to: '2026-12-03' }, today);
    const list: OverviewEmployee[] = [
      // 6 in Engineering (ACTIVE, FULL_TIME)
      ...Array.from({ length: 5 }, () => emp()),
      emp({ joiningDate: d('2026-11-10') }), // joined in current period
      // 2 in Finance (1 ONBOARDING, 1 ACTIVE, PART_TIME) -> < 5, triggers secondary suppression
      emp({ department: 'Finance', status: 'ONBOARDING', employmentType: 'PART_TIME' }),
      emp({ department: 'Finance', status: 'ACTIVE', employmentType: 'PART_TIME', joiningDate: null, createdAt: d('2026-06-01') }),
      // 1 exited in current period
      emp({ department: 'Engineering', status: 'TERMINATED', exitDate: d('2026-11-25') }),
      // 1 exited without exitDate (excluded from reconstructed history)
      emp({ department: 'Engineering', status: 'INACTIVE', exitDate: null }),
    ];

    const out = computeOverview(list, range, today, createGroupPrivacy(5));
    expect(out.headcount.current).toBe(8);
    expect(out.headcount.expectedAtWork).toBe(7); // excludes ONBOARDING
    expect(out.joiners).toEqual({ current: 1, previous: 0, basis: 'period' });
    expect(out.exits).toEqual({ current: 1, previous: 0, basis: 'period' });
    expect(out.dataQuality).toEqual({ missingJoiningDate: 1, exitedWithoutExitDate: 1 });
    expect(out.turnover.currentPercent).toBeGreaterThan(0);
    expect(out.headcountTrend.points.length).toBe(30);

    // Engineering = 6, Finance = 2 -> hidden sum 2 < 5, so Engineering is also hidden (secondary suppression)
    expect(out.byDepartment).toEqual([
      { hidden: true, label: 'Engineering' },
      { hidden: true, label: 'Finance' },
    ]);
    // Status: ACTIVE=7, ON_LEAVE=1, TERMINATED=1, INACTIVE=1 -> hidden sum (1+1+1=3) < 5, so ACTIVE=7 is also hidden
    expect(out.byStatus.every((r) => r.hidden)).toBe(true);
    // EmploymentType: FULL_TIME=6, PART_TIME=2 -> both hidden
    expect(out.byEmploymentType.every((r) => r.hidden)).toBe(true);
  });

  it('keeps large groups visible when hidden groups sum to at least k', () => {
    const today = d('2026-12-03');
    const range = resolveRange({ from: '2026-11-04', to: '2026-12-03' }, today);
    const list: OverviewEmployee[] = [
      ...Array.from({ length: 6 }, () => emp({ department: 'Engineering' })),
      ...Array.from({ length: 3 }, () => emp({ department: 'Finance' })),
      ...Array.from({ length: 2 }, () => emp({ department: 'HR' })),
    ];
    const out = computeOverview(list, range, today, createGroupPrivacy(5));
    expect(out.byDepartment).toEqual([
      { hidden: false, label: 'Engineering', people: 6, value: 6, rate: 54.5 },
      { hidden: true, label: 'Finance' },
      { hidden: true, label: 'HR' },
    ]);
  });

  it('hides all breakdown rows when total population is below k', () => {
    const today = d('2026-12-03');
    const range = resolveRange({ from: '2026-11-04', to: '2026-12-03' }, today);
    const list: OverviewEmployee[] = [emp({ department: 'Engineering' }), emp({ department: 'Engineering' })];
    const out = computeOverview(list, range, today, createGroupPrivacy(5));
    expect(out.byDepartment).toEqual([{ hidden: true, label: 'Engineering' }]);
    expect(out.byStatus).toEqual([{ hidden: true, label: 'ACTIVE' }]);
    expect(out.byEmploymentType).toEqual([{ hidden: true, label: 'FULL_TIME' }]);
  });
});
