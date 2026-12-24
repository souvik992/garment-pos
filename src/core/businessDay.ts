// The shop's business date and closing time, as in DinePOS (settings "day_end_time", "HH:mm" in India time).
// A business date runs from the closing time before it to its own closing time: with a 02:00 close, a sale at 01:00
// belongs to the day before; with a 23:00 close, a sale at 23:30 belongs to the day after. No closing time set: the
// business date is the calendar day, as before. Pure functions; the clock and the settings are passed in.
import { istDay } from './numbering.ts';

export const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;

export const CLOSING_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isClosingTime(t: unknown): t is string {
  return typeof t === 'string' && CLOSING_TIME.test(t);
}

const minutesOf = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/**
 * Milliseconds the business day starts after India midnight: +closing time for a close before noon (a shop that closes
 * after midnight), -(24h - closing time) for a close at noon or later. 0 with no closing time.
 */
export function dayOffsetMs(time: string | null): number {
  if (!time || !isClosingTime(time)) return 0;
  return time < '12:00' ? minutesOf(time) * MIN_MS : minutesOf(time) * MIN_MS - DAY_MS;
}

/** The business date (YYYY-MM-DD) that the moment `ms` belongs to, by the closing time alone (no extension). */
export function businessDateOf(ms: number, time: string | null): string {
  return istDay(ms - dayOffsetMs(time));
}

/** Start of the India day `date` (YYYY-MM-DD) in epoch ms. */
export function istMidnight(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) - IST_MS;
}

/** The moment business date `date` closes: the closing time on that date (or the next morning before noon), plus any extension. */
export function closingAt(date: string, time: string, extraMin = 0): number {
  return istMidnight(date) + (time < '12:00' ? DAY_MS : 0) + minutesOf(time) * MIN_MS + extraMin * MIN_MS;
}

export function addDays(date: string, n: number): string {
  return istDay(istMidnight(date) + n * DAY_MS + 12 * 60 * MIN_MS);
}

export interface Extension { date: string; minutes: number }

/**
 * The trading date at `ms`, which also respects an extension (more time given to one date): it stays that date until
 * its extended closing time. Without a closing time it is the calendar day.
 */
export function tradingDate(ms: number, time: string | null, ext: Extension | null = null): string {
  if (!time || !isClosingTime(time)) return istDay(ms);
  const today = istDay(ms), yesterday = addDays(today, -1);
  if (ms < closingAt(yesterday, time, ext?.date === yesterday ? ext.minutes : 0)) return yesterday;
  return ms >= closingAt(today, time, ext?.date === today ? ext.minutes : 0) ? addDays(today, 1) : today;
}
