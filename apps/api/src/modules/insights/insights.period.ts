import {
  INSIGHT_DAILY_SERIES_MAX_DAYS,
  INSIGHT_DEFAULT_RANGE_DAYS,
  INSIGHT_MAX_LOOKBACK_DAYS,
  INSIGHT_MAX_RANGE_DAYS,
  type InsightPeriod,
  type InsightsRangeQuery,
  type ObservationPeriod,
} from '@gsc/contracts';
import { ValidationError } from '../../shared/errors';
import { parseDateOnly, toDateOnly } from '../attendance/attendance.rules';

/**
 * Date ranges for workforce intelligence. All dates are company-local calendar dates held as UTC midnight (the
 * convention of attendance and leave). "Today" is `companyDay(now, timezone)`, never the server's or browser's date.
 */

export const DAY_MS = 86_400_000;

export interface DateRange {
  start: Date;
  end: Date;
}

export interface ResolvedRange {
  current: DateRange;
  previous: DateRange;
  granularity: 'day' | 'month';
}

export const daysIn = (r: DateRange) => Math.round((r.end.getTime() - r.start.getTime()) / DAY_MS) + 1;
export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);
export const toPeriod = (r: DateRange): InsightPeriod => ({ from: toDateOnly(r.start), to: toDateOnly(r.end), days: daysIn(r) });

/** The period of the same length that ends the day before `r` starts. */
export const previousOf = (r: DateRange): DateRange => ({ start: addDays(r.start, -daysIn(r)), end: addDays(r.start, -1) });

const invalid = (message: string, path: string) => new ValidationError(message, [{ path: [path], message }]);

/**
 * Validates a requested range against company-local today. Defaults: the last 30 days ending today.
 * Rules: from <= to <= today; at most INSIGHT_MAX_RANGE_DAYS long; from no more than INSIGHT_MAX_LOOKBACK_DAYS ago.
 */
export function resolveRange(query: InsightsRangeQuery, today: Date): ResolvedRange {
  const end = query.to ? parseDateOnly(query.to) : today;
  const start = query.from ? parseDateOnly(query.from) : addDays(end, -(INSIGHT_DEFAULT_RANGE_DAYS - 1));
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw invalid('Dates must be valid calendar dates (YYYY-MM-DD)', 'from');
  if (end > today) throw invalid('The range cannot end after today', 'to');
  if (start > end) throw invalid('The start date must be on or before the end date', 'from');
  const current = { start, end };
  if (daysIn(current) > INSIGHT_MAX_RANGE_DAYS) throw invalid(`The range can be at most ${INSIGHT_MAX_RANGE_DAYS} days`, 'from');
  if (start < addDays(today, -INSIGHT_MAX_LOOKBACK_DAYS)) throw invalid(`The range cannot start more than ${INSIGHT_MAX_LOOKBACK_DAYS} days ago`, 'from');
  return { current, previous: previousOf(current), granularity: daysIn(current) <= INSIGHT_DAILY_SERIES_MAX_DAYS ? 'day' : 'month' };
}

/**
 * Fixed observation periods. Both end before today, so the figures do not change during the day (no intraday
 * differencing) and a period is always complete.
 *  - last_month: the previous full calendar month, compared with the month before it.
 *  - last_4_weeks: the 28 days ending yesterday, compared with the 28 days before.
 */
export function observationRange(period: ObservationPeriod, today: Date): { current: DateRange; previous: DateRange } {
  if (period === 'last_4_weeks') {
    const current = { start: addDays(today, -28), end: addDays(today, -1) };
    return { current, previous: previousOf(current) };
  }
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  return {
    current: { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 0)) },
    previous: { start: new Date(Date.UTC(y, m - 2, 1)), end: new Date(Date.UTC(y, m - 1, 0)) },
  };
}

/** Buckets for a series: each day, or each calendar month (cut to the range). */
export function buckets(range: DateRange, granularity: 'day' | 'month'): DateRange[] {
  const out: DateRange[] = [];
  if (granularity === 'day') {
    for (let t = range.start.getTime(); t <= range.end.getTime(); t += DAY_MS) out.push({ start: new Date(t), end: new Date(t) });
    return out;
  }
  let cursor = range.start;
  while (cursor <= range.end) {
    const monthEnd = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0));
    const end = monthEnd < range.end ? monthEnd : range.end;
    out.push({ start: cursor, end });
    cursor = addDays(end, 1);
  }
  return out;
}

/** Index of the bucket containing an ISO date (YYYY-MM-DD), or -1. */
export function bucketIndex(list: readonly DateRange[], date: string): number {
  const t = parseDateOnly(date).getTime();
  for (let i = 0; i < list.length; i++) if (t >= list[i]!.start.getTime() && t <= list[i]!.end.getTime()) return i;
  return -1;
}
