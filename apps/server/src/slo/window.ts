// SLO time windows: rolling N days, or the current calendar week, month or quarter in a timezone.
import { DateTime } from 'luxon';
import type { CalendarUnit, WindowLike } from '../shared/slo';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export interface WindowBounds {
  from: number;
  to: number;
  /** Full length of the window: the whole period for calendar windows (budget of time-slice SLIs). */
  lengthMs: number;
  label: string;
}

export function validTimezone(tz: string | null | undefined): string {
  if (!tz) return 'UTC';
  return DateTime.now().setZone(tz).isValid ? tz : 'UTC';
}

function unitOf(w: WindowLike): CalendarUnit {
  return w.calendarUnit === 'week' || w.calendarUnit === 'quarter' ? w.calendarUnit : 'month';
}

/** The calendar period containing `at` (weeks start on Monday). */
export function calendarPeriod(unit: CalendarUnit, timezone: string, at: number): { from: number; to: number; label: string } {
  const dt = DateTime.fromMillis(at, { zone: validTimezone(timezone), locale: 'en-US' });
  const start = dt.startOf(unit);
  const end = start.plus(unit === 'week' ? { weeks: 1 } : unit === 'quarter' ? { quarters: 1 } : { months: 1 });
  const label =
    unit === 'week' ? `Week of ${start.toFormat('d LLL yyyy')}` : unit === 'quarter' ? `Q${start.quarter} ${start.year}` : start.toFormat('LLLL yyyy');
  return { from: start.toMillis(), to: end.toMillis(), label };
}

/** The window an SLO is measured over at `now`; calendar windows run from the period start to now. */
export function windowBounds(w: WindowLike, now: number): WindowBounds {
  if (w.windowType === 'calendar') {
    const p = calendarPeriod(unitOf(w), w.timezone, now);
    return { from: p.from, to: now, lengthMs: p.to - p.from, label: p.label };
  }
  const days = Math.max(1, Math.min(400, Math.round(w.windowDays || 30)));
  return { from: now - days * DAY, to: now, lengthMs: days * DAY, label: `Last ${days} day${days === 1 ? '' : 's'}` };
}

/** The longest a window can be, for retention and backfill bounds. */
export function maxWindowMs(w: WindowLike): number {
  if (w.windowType === 'calendar') return unitOf(w) === 'week' ? 7 * DAY : unitOf(w) === 'quarter' ? 92 * DAY : 31 * DAY;
  return Math.max(1, Math.min(400, w.windowDays || 30)) * DAY;
}

/** The previous complete calendar period before the one containing `at`. */
export function previousPeriod(unit: CalendarUnit, timezone: string, at: number): { from: number; to: number; label: string } {
  const cur = calendarPeriod(unit, timezone, at);
  return calendarPeriod(unit, timezone, cur.from - 1);
}

export const floorTo = (ms: number, step: number) => Math.floor(ms / step) * step;
