import { describe, expect, it } from 'vitest';
import { OTHER_GROUPS, SUPPRESSED, createGroupPrivacy } from './group-privacy';

/** Small-group suppression: what the provider may learn about groups of fewer than k people. */

/** Every value an observer could work out: visible cells, and total minus visible cells when a total is known. */
function derivable(cells: Record<string, number>, out: Record<string, number | string>) {
  const hidden = Object.keys(cells).filter((k) => out[k] === SUPPRESSED);
  const total = Object.values(cells).reduce((a, b) => a + b, 0);
  const visible = Object.keys(cells).filter((k) => out[k] !== SUPPRESSED).reduce((a, k) => a + cells[k]!, 0);
  return { hidden, hiddenSum: total - visible };
}

describe('group privacy (k = 5)', () => {
  const g = () => createGroupPrivacy(5);

  it('standalone counts: 1-4 suppressed, 0 and 5+ shown', () => {
    const p = g();
    expect([0, 1, 4, 5, 37].map((n) => p.count(n))).toEqual([0, SUPPRESSED, SUPPRESSED, 5, 37]);
    expect(p.used).toBe(true);
    const q = g();
    expect(q.count(0)).toBe(0);
    expect(q.used).toBe(false);
    expect(q.note()).toBeNull();
  });

  it('partition: a single small cell takes a second cell with it, so it cannot be found by subtraction', () => {
    const cells = { present: 38, absent: 2, notCheckedInYet: 0, onLeave: 9 };
    const out = g().partition(cells);
    expect(out).toEqual({ present: 38, absent: SUPPRESSED, notCheckedInYet: 0, onLeave: SUPPRESSED });
    expect(derivable(cells, out).hiddenSum).toBeGreaterThanOrEqual(5);
  });

  it('partition: small cells adding up to less than k hide further cells, smallest first', () => {
    const cells = { a: 1, b: 2, c: 30, d: 6 };
    const out = g().partition(cells);
    expect(out).toEqual({ a: SUPPRESSED, b: SUPPRESSED, c: 30, d: SUPPRESSED });
  });

  it('partition: when everything is small, everything is hidden', () => {
    expect(g().partition({ a: 1, b: 2 })).toEqual({ a: SUPPRESSED, b: SUPPRESSED });
  });

  it('partition: nothing small, nothing hidden', () => {
    const p = g();
    expect(p.partition({ a: 5, b: 0, c: 12 })).toEqual({ a: 5, b: 0, c: 12 });
    expect(p.used).toBe(false);
  });

  it('property: for any cells, every hidden set adds up to at least k or hides every non-zero cell', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed / 2 ** 31);
    for (let i = 0; i < 500; i++) {
      const cells = Object.fromEntries(Array.from({ length: 1 + Math.floor(rnd() * 6) }, (_, j) => [`c${j}`, Math.floor(rnd() * 12)]));
      const out = g().partition(cells);
      for (const [key, n] of Object.entries(cells)) if (n > 0 && n < 5) expect(out[key], JSON.stringify(cells)).toBe(SUPPRESSED);
      const { hidden, hiddenSum } = derivable(cells, out);
      const allNonZeroHidden = Object.entries(cells).every(([key, n]) => n === 0 || hidden.includes(key));
      if (hidden.length) expect(hiddenSum >= 5 || allNonZeroHidden, JSON.stringify({ cells, out })).toBe(true);
    }
  });

  it('named groups: small groups are not named and are merged; the merged value is shown only when >= k', () => {
    const p = g();
    expect(p.groups({ Engineering: 12, Finance: 1, Legal: 2, Sales: 7 })).toEqual({ Engineering: 12, [OTHER_GROUPS]: 10 });
    expect(p.groups({ Finance: 1 })).toEqual({ [OTHER_GROUPS]: SUPPRESSED });
    expect(p.groups({ Engineering: 12, Ops: 0 })).toEqual({ Engineering: 12, Ops: 0 });
  });

  it('named groups: names of small groups never appear in the output', () => {
    const out = g().groups({ 'Board office': 1, Engineering: 40, Support: 9 });
    expect(JSON.stringify(out)).not.toContain('Board office');
  });

  it('small populations hide every cell, zeros included', () => {
    const p = g();
    expect(p.tooSmall(0)).toBe(false);
    expect(p.tooSmall(4)).toBe(true);
    expect(p.tooSmall(5)).toBe(false);
    expect(p.hideAll({ present: 3, absent: 0 })).toEqual({ present: SUPPRESSED, absent: SUPPRESSED });
  });

  it('the note tells the model not to derive suppressed values', () => {
    const p = g();
    p.count(1);
    expect(p.note()).toMatchObject({ minGroupSize: 5, note: expect.stringMatching(/Do not estimate, derive or guess/) });
  });

  it('refuses a threshold below 2 or not an integer', () => {
    expect(() => createGroupPrivacy(1)).toThrow();
    expect(() => createGroupPrivacy(2.5)).toThrow();
    expect(createGroupPrivacy(2).count(1)).toBe(SUPPRESSED);
  });
});
