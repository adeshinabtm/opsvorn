import { and, asc, eq, gte, lte } from 'drizzle-orm';
import { DateTime } from 'luxon';
import type { DB } from '../db/client';
import { oncallHolidays } from '../db/schema';

// Public holiday calendars for on-call burden (holiday hours) and timeline shading. National
// holidays are computed from rules (fixed dates with weekend substitutes, nth weekdays, Easter
// offsets); custom dates live in oncall_holidays and are merged in.

export interface Holiday {
  /** YYYY-MM-DD */
  date: string;
  name: string;
  calendar: string;
  custom?: boolean;
}

export interface CalendarInfo {
  id: string;
  name: string;
  builtin: boolean;
}

type Rule = (year: number) => Array<[string, string]>;

const iso = (y: number, m: number, d: number) => DateTime.utc(y, m, d).toISODate()!;
const plusDays = (date: string, n: number) => DateTime.fromISO(date, { zone: 'utc' }).plus({ days: n }).toISODate()!;
const weekday = (date: string) => DateTime.fromISO(date, { zone: 'utc' }).weekday;

/** Gregorian Easter Sunday (anonymous Gregorian algorithm). */
export function easter(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return iso(year, month, day);
}

/** The nth (1-based) ISO weekday of a month; n = -1 for the last one. */
export function nthWeekday(year: number, month: number, isoWeekday: number, n: number): string {
  if (n > 0) {
    const first = DateTime.utc(year, month, 1);
    const offset = (isoWeekday - first.weekday + 7) % 7;
    return first.plus({ days: offset + (n - 1) * 7 }).toISODate()!;
  }
  const last = DateTime.utc(year, month, 1).endOf('month').startOf('day');
  const back = (last.weekday - isoWeekday + 7) % 7;
  return last.minus({ days: back }).toISODate()!;
}

/** US federal rule: Saturday holidays are observed on Friday, Sunday ones on Monday. */
const usObserved = (date: string) => {
  const wd = weekday(date);
  return wd === 6 ? plusDays(date, -1) : wd === 7 ? plusDays(date, 1) : date;
};

/**
 * Substitute days (UK, Canada, Australia): weekend holidays move to the next working day that is
 * not already a holiday, so Christmas on Saturday and Boxing Day on Sunday land on Mon and Tue.
 */
function withSubstitutes(list: Array<[string, string]>, substitutable: Set<string>): Array<[string, string]> {
  const taken = new Set(list.map(([d]) => d));
  const out: Array<[string, string]> = [];
  for (const [date, name] of [...list].sort((a, b) => a[0].localeCompare(b[0]))) {
    const wd = weekday(date);
    if (!substitutable.has(name) || wd < 6) {
      out.push([date, name]);
      continue;
    }
    out.push([date, name]);
    let sub = plusDays(date, wd === 6 ? 2 : 1);
    while (taken.has(sub) || weekday(sub) >= 6) sub = plusDays(sub, 1);
    taken.add(sub);
    out.push([sub, `${name} (substitute day)`]);
  }
  return out;
}

const RULES: Record<string, { name: string; rule: Rule }> = {
  us: {
    name: 'United States (federal)',
    rule: (y) => {
      const list: Array<[string, string]> = [
        [usObserved(iso(y, 1, 1)), "New Year's Day"],
        [nthWeekday(y, 1, 1, 3), 'Martin Luther King Jr. Day'],
        [nthWeekday(y, 2, 1, 3), "Washington's Birthday"],
        [nthWeekday(y, 5, 1, -1), 'Memorial Day'],
        [usObserved(iso(y, 7, 4)), 'Independence Day'],
        [nthWeekday(y, 9, 1, 1), 'Labor Day'],
        [nthWeekday(y, 10, 1, 2), 'Columbus Day'],
        [usObserved(iso(y, 11, 11)), 'Veterans Day'],
        [nthWeekday(y, 11, 4, 4), 'Thanksgiving Day'],
        [usObserved(iso(y, 12, 25)), 'Christmas Day'],
      ];
      if (y >= 2021) list.push([usObserved(iso(y, 6, 19)), 'Juneteenth']);
      return list;
    },
  },
  uk: {
    name: 'United Kingdom (England & Wales)',
    rule: (y) => {
      const e = easter(y);
      return withSubstitutes(
        [
          [iso(y, 1, 1), "New Year's Day"],
          [plusDays(e, -2), 'Good Friday'],
          [plusDays(e, 1), 'Easter Monday'],
          [nthWeekday(y, 5, 1, 1), 'Early May bank holiday'],
          [nthWeekday(y, 5, 1, -1), 'Spring bank holiday'],
          [nthWeekday(y, 8, 1, -1), 'Summer bank holiday'],
          [iso(y, 12, 25), 'Christmas Day'],
          [iso(y, 12, 26), 'Boxing Day'],
        ],
        new Set(["New Year's Day", 'Christmas Day', 'Boxing Day']),
      );
    },
  },
  de: {
    name: 'Germany (nationwide)',
    rule: (y) => {
      const e = easter(y);
      return [
        [iso(y, 1, 1), 'Neujahr'],
        [plusDays(e, -2), 'Karfreitag'],
        [plusDays(e, 1), 'Ostermontag'],
        [iso(y, 5, 1), 'Tag der Arbeit'],
        [plusDays(e, 39), 'Christi Himmelfahrt'],
        [plusDays(e, 50), 'Pfingstmontag'],
        [iso(y, 10, 3), 'Tag der Deutschen Einheit'],
        [iso(y, 12, 25), '1. Weihnachtstag'],
        [iso(y, 12, 26), '2. Weihnachtstag'],
      ];
    },
  },
  fr: {
    name: 'France',
    rule: (y) => {
      const e = easter(y);
      return [
        [iso(y, 1, 1), "Jour de l'an"],
        [plusDays(e, 1), 'Lundi de Pâques'],
        [iso(y, 5, 1), 'Fête du Travail'],
        [iso(y, 5, 8), 'Victoire 1945'],
        [plusDays(e, 39), 'Ascension'],
        [plusDays(e, 50), 'Lundi de Pentecôte'],
        [iso(y, 7, 14), 'Fête nationale'],
        [iso(y, 8, 15), 'Assomption'],
        [iso(y, 11, 1), 'Toussaint'],
        [iso(y, 11, 11), 'Armistice 1918'],
        [iso(y, 12, 25), 'Noël'],
      ];
    },
  },
  ca: {
    name: 'Canada (federal)',
    rule: (y) => {
      const e = easter(y);
      // Victoria Day: the Monday before May 25.
      const victoria = DateTime.utc(y, 5, 24);
      const list: Array<[string, string]> = [
        [iso(y, 1, 1), "New Year's Day"],
        [plusDays(e, -2), 'Good Friday'],
        [victoria.minus({ days: (victoria.weekday - 1 + 7) % 7 }).toISODate()!, 'Victoria Day'],
        [iso(y, 7, 1), 'Canada Day'],
        [nthWeekday(y, 9, 1, 1), 'Labour Day'],
        [nthWeekday(y, 10, 1, 2), 'Thanksgiving'],
        [iso(y, 11, 11), 'Remembrance Day'],
        [iso(y, 12, 25), 'Christmas Day'],
        [iso(y, 12, 26), 'Boxing Day'],
      ];
      if (y >= 2021) list.push([iso(y, 9, 30), 'National Day for Truth and Reconciliation']);
      return withSubstitutes(list, new Set(["New Year's Day", 'Canada Day', 'Remembrance Day', 'Christmas Day', 'Boxing Day', 'National Day for Truth and Reconciliation']));
    },
  },
  au: {
    name: 'Australia (national)',
    rule: (y) => {
      const e = easter(y);
      return withSubstitutes(
        [
          [iso(y, 1, 1), "New Year's Day"],
          [iso(y, 1, 26), 'Australia Day'],
          [plusDays(e, -2), 'Good Friday'],
          [plusDays(e, 1), 'Easter Monday'],
          [iso(y, 4, 25), 'Anzac Day'],
          [nthWeekday(y, 6, 1, 2), "King's Birthday"],
          [iso(y, 12, 25), 'Christmas Day'],
          [iso(y, 12, 26), 'Boxing Day'],
        ],
        new Set(["New Year's Day", 'Australia Day', 'Christmas Day', 'Boxing Day']),
      );
    },
  },
};

export const BUILTIN_CALENDARS: CalendarInfo[] = Object.entries(RULES).map(([id, r]) => ({ id, name: r.name, builtin: true }));

export function builtinHolidays(calendar: string, year: number): Holiday[] {
  const r = RULES[calendar];
  if (!r) return [];
  const seen = new Set<string>();
  // Next year's rules too: a Saturday New Year's Day is observed on December 31st.
  return [...r.rule(year), ...r.rule(year + 1)]
    .filter(([date]) => date.startsWith(String(year)))
    .sort((a, b) => a[0].localeCompare(b[0]))
    .filter(([date, name]) => {
      const key = `${date}|${name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(([date, name]) => ({ date, name, calendar }));
}

/** Built-in plus custom holidays of one calendar between two dates (inclusive, YYYY-MM-DD). */
export async function holidaysBetween(db: DB, calendar: string | null | undefined, from: string, to: string): Promise<Holiday[]> {
  if (!calendar) return [];
  const out: Holiday[] = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) {
    for (const h of builtinHolidays(calendar, y)) if (h.date >= from && h.date <= to) out.push(h);
  }
  const custom = await db
    .select()
    .from(oncallHolidays)
    .where(and(eq(oncallHolidays.calendar, calendar), gte(oncallHolidays.date, from), lte(oncallHolidays.date, to)))
    .orderBy(asc(oncallHolidays.date));
  for (const c of custom) out.push({ date: c.date, name: c.name, calendar, custom: true });
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** Calendars in use: built-ins plus custom calendar names that have dates. */
export async function listCalendars(db: DB): Promise<CalendarInfo[]> {
  const custom = await db.selectDistinct({ calendar: oncallHolidays.calendar }).from(oncallHolidays);
  const extra = custom.map((c) => c.calendar).filter((c) => !RULES[c]);
  return [...BUILTIN_CALENDARS, ...extra.sort().map((id) => ({ id, name: id, builtin: false }))];
}
