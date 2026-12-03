import type { InsightGroupRow } from '@gsc/contracts';
import { SUPPRESSED, type GroupPrivacy } from '../ai/tools/group-privacy';

/**
 * Small-group suppression for cross-group comparisons shown on the insights page (attendance by department, leave
 * by type, pending leave by department, overdue onboarding by department).
 *
 * Rule (the same `partition` rule the HR data tools use, applied to the POPULATION of each group): a group of 1 to
 * k-1 people is hidden; then, if the hidden groups together have fewer than k people, the next smallest groups are
 * hidden too (secondary suppression), so a hidden group's figures can never be worked out by subtracting the
 * visible groups from the scope total. A hidden row is returned as `{ hidden: true, label }`: no count, no rate, no
 * share, so nothing can reach a chart label, tooltip, table or derived percentage in the browser.
 *
 * The scope total (company / team / self) stays exact, as on the dashboards: the caller is authorised to see it.
 */

export interface GroupInput {
  label: string;
  /** People the group describes. Suppression is decided on this. */
  people: number;
}

export function protectRows<T extends GroupInput>(rows: readonly T[], g: GroupPrivacy, visible: (row: T) => { value: number; rate: number | null }): InsightGroupRow[] {
  const totalPeople = rows.reduce((s, r) => s + r.people, 0);
  const cells = Object.fromEntries(rows.map((r, i) => [String(i), r.people]));
  const protectedCells = g.tooSmall(totalPeople) ? g.hideAll(cells) : g.partition(cells);
  return rows.map((r, i) =>
    protectedCells[String(i)] === SUPPRESSED ? { hidden: true as const, label: r.label } : { hidden: false as const, label: r.label, people: r.people, ...visible(r) },
  );
}

/** Percentage with one decimal, or null when the denominator is zero. */
export const pct = (numerator: number, denominator: number): number | null => (denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : null);

/** Difference rounded to one decimal; null if either side is null. */
export const diff = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : Math.round((a - b) * 10) / 10);

/** Percent change from b to a (one decimal); null when b is 0 or either side is null. */
export const pctChange = (a: number | null, b: number | null): number | null => (a === null || b === null || b === 0 ? null : Math.round(((a - b) / b) * 1000) / 10);

export const round2 = (n: number) => Math.round(n * 100) / 100;

/** Company-entered labels (departments, leave types): whitespace collapsed, capped. Untrusted text. */
export const cleanLabel = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, 60) : fallback);
