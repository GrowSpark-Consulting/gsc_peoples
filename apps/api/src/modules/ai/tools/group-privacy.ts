/**
 * Small-group suppression for what HR tools send to the external AI provider (`forModel`). Cards shown to the user are
 * NOT affected: the user is authorised to see exact figures and names; the provider is not.
 *
 * Threat: a count such as "1 absent in Finance" or "2 on leave in a team of 3" can point to a person, especially next
 * to what the user typed ("Is Ada off today?"). Rules, applied by the server before anything reaches the provider:
 *
 *   1. Standalone people counts in a sensitive state (absent, on leave, leavers, overdue onboarding, pending
 *      requests ...): a value from 1 to k-1 is replaced by SUPPRESSED. Zero is shown (it identifies nobody).
 *   2. Partitions (cells that add up to a known total, e.g. present / absent / on leave): small cells are hidden, and
 *      if the hidden cells add up to less than k, the next smallest cells are hidden too (secondary suppression), so a
 *      hidden value can never be worked out by subtraction from the total.
 *   3. Named breakdowns (by department, leave type): small groups are not named; they are merged into one
 *      "Other groups" entry, with the same secondary rule; the merged value is shown only when it is at least k.
 *   4. Small populations: when the group a result describes has fewer than k people, every sensitive measure of it
 *      is suppressed.
 *
 * k is `AI_MIN_GROUP_SIZE` (server configuration, default 5). It is not a tool argument, so the model cannot change
 * it. Results about the caller only (scope `self`) are not suppressed: they describe nobody but the person asking.
 */

export const SUPPRESSED = 'suppressed' as const;
export const OTHER_GROUPS = 'Other groups';
export const DEFAULT_MIN_GROUP_SIZE = 5;

export type Protected = number | typeof SUPPRESSED;

export interface GroupPrivacy {
  readonly k: number;
  /** Rule 1. */
  count(n: number): Protected;
  /** Rule 2. Keys keep their order; hidden cells become SUPPRESSED. */
  partition<K extends string>(cells: Record<K, number>): Record<K, Protected>;
  /** Rule 3. Small named groups are merged into OTHER_GROUPS. */
  groups(tally: Record<string, number>): Record<string, Protected>;
  /** Rule 4: every cell hidden, zeros included ("nobody absent" in a team of 3 describes each of them). */
  hideAll<K extends string>(cells: Record<K, number>): Record<K, Protected>;
  /** Rule 4: true when a population of `n` people (n > 0) is too small to describe. */
  tooSmall(n: number): boolean;
  /** Whether anything was suppressed since this object was created (one per tool call). */
  readonly used: boolean;
  /** The note added to the tool result when something was suppressed. */
  note(): Record<string, unknown> | null;
}

/** Which cells to hide: small non-zero cells, then the smallest remaining non-zero cells until the hidden sum >= k. */
function hiddenKeys(cells: [string, number][], k: number): Set<string> {
  const hide = new Set(cells.filter(([, n]) => n > 0 && n < k).map(([key]) => key));
  if (hide.size === 0) return hide;
  const sum = () => cells.reduce((s, [key, n]) => (hide.has(key) ? s + n : s), 0);
  const rest = cells.filter(([key, n]) => n > 0 && !hide.has(key)).sort((a, b) => a[1] - b[1]);
  while (sum() < k && rest.length) hide.add(rest.shift()![0]);
  return hide;
}

export function createGroupPrivacy(k: number = DEFAULT_MIN_GROUP_SIZE): GroupPrivacy {
  if (!Number.isInteger(k) || k < 2) throw new Error('minimum group size must be an integer of at least 2');
  let used = false;
  const mark = () => {
    used = true;
    return SUPPRESSED;
  };
  return {
    k,
    get used() {
      return used;
    },
    count: (n) => (n > 0 && n < k ? mark() : n),
    partition<K extends string>(cells: Record<K, number>) {
      const entries = Object.entries(cells) as [K, number][];
      const hide = hiddenKeys(entries, k);
      return Object.fromEntries(entries.map(([key, n]) => [key, hide.has(key) ? mark() : n])) as Record<K, Protected>;
    },
    groups(tally) {
      const entries = Object.entries(tally);
      const hide = hiddenKeys(entries, k);
      if (hide.size === 0) return { ...tally };
      used = true;
      const out: Record<string, Protected> = {};
      let other = 0;
      for (const [key, n] of entries) {
        if (hide.has(key)) other += n;
        else out[key] = n;
      }
      out[OTHER_GROUPS] = other >= k ? other : SUPPRESSED;
      return out;
    },
    hideAll<K extends string>(cells: Record<K, number>) {
      used = true;
      return Object.fromEntries(Object.keys(cells).map((key) => [key, SUPPRESSED])) as Record<K, Protected>;
    },
    tooSmall: (n) => n > 0 && n < k,
    note: () =>
      used
        ? {
            minGroupSize: k,
            note: `Values shown as "${SUPPRESSED}" and the "${OTHER_GROUPS}" entry hide groups smaller than ${k} people to protect individuals. Do not estimate, derive or guess them. Tell the user the exact figures and lists are shown below the answer.`,
          }
        : null,
  };
}
