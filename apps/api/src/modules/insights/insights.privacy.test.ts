import { describe, expect, it } from 'vitest';
import { createGroupPrivacy } from '../ai/tools/group-privacy';
import { protectRows } from './insights.privacy';
import { isValidObservationWording } from './observations.ai';

describe('insights privacy adversarial checks', () => {
  it('enforces primary, secondary, and total-population-below-k suppression with configurable k', () => {
    // Primary + secondary: Engineering=6, Finance=2, k=5 => hidden sum 2 < 5 => Engineering also hidden
    const res1 = protectRows(
      [
        { label: 'Engineering', people: 6 },
        { label: 'Finance', people: 2 },
      ],
      createGroupPrivacy(5),
      (r) => ({ value: r.people, rate: 50 }),
    );
    expect(res1).toEqual([
      { hidden: true, label: 'Engineering' },
      { hidden: true, label: 'Finance' },
    ]);

    // Configurable k=2: Finance=2 >= 2 and Engineering=6 >= 2 => both visible
    const res2 = protectRows(
      [
        { label: 'Engineering', people: 6 },
        { label: 'Finance', people: 2 },
      ],
      createGroupPrivacy(2),
      (r) => ({ value: r.people, rate: 50 }),
    );
    expect(res2.every((r) => !r.hidden)).toBe(true);

    // Total population < k hides ALL cells including zeros so nothing can be subtracted
    const res3 = protectRows(
      [
        { label: 'Engineering', people: 3 },
        { label: 'Finance', people: 0 },
      ],
      createGroupPrivacy(5),
      (r) => ({ value: r.people, rate: null }),
    );
    expect(res3).toEqual([
      { hidden: true, label: 'Engineering' },
      { hidden: true, label: 'Finance' },
    ]);
  });

  it('rejects AI wording with invented numbers, identifiers, or recommendations', () => {
    const obs = {
      id: 'c1',
      kind: 'pending_leave_waiting' as const,
      area: 'leave' as const,
      text: '6 of 10 pending leave requests have been waiting more than 7 days.',
      wording: 'server' as const,
      facts: { olderThan7Days: 6, totalPending: 10, thresholdDays: 7 },
    };
    expect(isValidObservationWording(obs, '6 of 10 pending requests have waited over 7 days.')).toBe(true);
    expect(isValidObservationWording(obs, '6 of 10 requests (60%) have waited over 7 days.')).toBe(false); // invented 60%
    expect(isValidObservationWording(obs, '6 of 10 requests for ada@acme.com waited 7 days.')).toBe(false); // email
    expect(isValidObservationWording(obs, 'You should approve 6 of 10 requests over 7 days.')).toBe(false); // recommendation
  });
});
