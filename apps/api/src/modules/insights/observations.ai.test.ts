import { describe, expect, it } from 'vitest';
import type { InsightsObservations } from '@gsc/contracts';
import { applyAiObservationWording, isValidObservationWording } from './observations.ai';

const base: InsightsObservations = {
  meta: {
    scope: 'company',
    period: { from: '2026-11-01', to: '2026-11-30', days: 30 },
    previousPeriod: { from: '2026-10-01', to: '2026-10-31', days: 31 },
    generatedAt: '2026-12-03T00:00:00.000Z',
    minGroupSize: 5,
  },
  observations: [
    {
      id: 'c1',
      kind: 'attendance_rate_change',
      area: 'attendance',
      text: 'Attendance rate decreased by 4.6 percentage points, from 95.5% to 90.9%.',
      wording: 'server',
      facts: { currentRate: 90.9, previousRate: 95.5, changePoints: -4.6, peopleCovered: 20 },
    },
    {
      id: 'c2',
      kind: 'pending_leave_waiting',
      area: 'leave',
      text: '6 of 10 pending leave requests have been waiting more than 7 days.',
      wording: 'server',
      facts: { olderThan7Days: 6, totalPending: 10, thresholdDays: 7 },
    },
  ],
  insufficient: [],
  ai: { status: 'not_requested', rejected: 0 },
};

describe('observations AI wording validation', () => {
  it('accepts valid wording that uses only facts numbers and neutral phrasing', () => {
    const json = JSON.stringify({
      sentences: [
        { id: 'c1', text: 'Across 20 employees, attendance moved from 95.5% to 90.9% (-4.6 points).' },
        { id: 'c2', text: 'Out of 10 pending leave requests, 6 have waited over 7 days.' },
      ],
    });
    const res = applyAiObservationWording(base, json);
    expect(res.ai).toEqual({ status: 'ok', rejected: 0 });
    expect(res.observations.every((o) => o.wording === 'ai')).toBe(true);
  });

  it('rejects invented numbers, causal/prescriptive words, and unknown ids', () => {
    expect(isValidObservationWording(base.observations[0]!, 'Attendance fell to 88% overall.')).toBe(false);
    expect(isValidObservationWording(base.observations[0]!, 'Attendance fell because of holidays.')).toBe(false);
    expect(isValidObservationWording(base.observations[1]!, 'You should approve the 6 requests.')).toBe(false);

    const json = JSON.stringify({
      sentences: [
        { id: 'c1', text: 'Attendance fell to 90.9% from 95.5%.' },
        { id: 'c2', text: 'You should review the 6 pending requests.' }, // rejected: "should"
        { id: 'c99', text: 'Unknown id' }, // rejected: unknown id
      ],
    });
    const res = applyAiObservationWording(base, json);
    expect(res.ai).toEqual({ status: 'partial', rejected: 2 });
    expect(res.observations[0]!.wording).toBe('ai');
    expect(res.observations[1]!.wording).toBe('server');
    expect(res.observations[1]!.text).toBe(base.observations[1]!.text);
  });

  it('falls back to server wording when model returns invalid JSON', () => {
    const res = applyAiObservationWording(base, 'not json');
    expect(res.ai).toEqual({ status: 'unavailable', rejected: 2 });
    expect(res.observations).toEqual(base.observations);
  });
});
