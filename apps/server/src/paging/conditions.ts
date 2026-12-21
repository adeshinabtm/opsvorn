// Pure helpers for routing rules: field lookup, condition evaluation, templates and weekly time windows.
import { DateTime } from 'luxon';
import type { RuleCondition, TimeWindow } from '../shared/paging';

/** The alert-shaped view rules are evaluated against. */
export interface EvalAlert {
  summary: string;
  details: string;
  severity: string;
  source: string;
  serviceId: string;
  dedupKey: string | null;
  monitor: { type: string; name: string; tags: string[] } | null;
  meta: Record<string, unknown>;
}

const PATH_RE = /[^.[\]]+|\[(\d+)\]/g;

/** Reads `a.b[0].c` style paths. */
export function getPath(root: unknown, path: string): unknown {
  if (!path) return root;
  let cur: unknown = root;
  for (const m of path.matchAll(PATH_RE)) {
    if (cur === null || cur === undefined) return undefined;
    const key = m[1] !== undefined ? Number(m[1]) : m[0];
    if (typeof cur !== 'object') return undefined;
    cur = (cur as Record<string | number, unknown>)[key];
  }
  return cur;
}

/** Writes `a.b.c`, creating intermediate objects. */
export function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.').filter(Boolean);
  if (!parts.length) return;
  let cur = root;
  for (const p of parts.slice(0, -1)) {
    const next = cur[p];
    if (!next || typeof next !== 'object' || Array.isArray(next)) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts.at(-1)!] = value;
}

export function fieldValue(a: EvalAlert, field: string): unknown {
  switch (field) {
    case 'summary':
    case 'details':
    case 'severity':
    case 'source':
    case 'dedupKey':
      return a[field];
    case 'service':
      return a.serviceId;
    case 'monitor.type':
      return a.monitor?.type;
    case 'monitor.name':
      return a.monitor?.name;
    case 'monitor.tags':
      return a.monitor?.tags ?? [];
    default:
      return field.startsWith('meta.') ? getPath(a.meta, field.slice(5)) : undefined;
  }
}

export const asText = (v: unknown): string =>
  v === undefined || v === null ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);

const regexCache = new Map<string, RegExp | null>();

/** Compiles user regexes once; invalid patterns never match. */
export function compileRegex(source: string, caseSensitive = false): RegExp | null {
  const key = `${caseSensitive ? 's' : 'i'}:${source}`;
  if (regexCache.has(key)) return regexCache.get(key)!;
  let re: RegExp | null = null;
  try {
    re = new RegExp(source, caseSensitive ? '' : 'i');
  } catch {
    re = null;
  }
  if (regexCache.size > 2000) regexCache.clear();
  regexCache.set(key, re);
  return re;
}

const toList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(asText) : typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : v === undefined ? [] : [asText(v)];

function hhmm(v: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m) return 0;
  return Math.min(23, Number(m[1])) * 60 + Math.min(59, Number(m[2]));
}

function zoned(at: Date, timezone: string): DateTime {
  const dt = DateTime.fromJSDate(at, { zone: timezone || 'UTC' });
  return dt.isValid ? dt : DateTime.fromJSDate(at, { zone: 'UTC' });
}

/** A moment as responders read it, e.g. "Mon 14 Dec 08:00 Europe/London". */
export function formatInZone(at: Date, timezone: string): string {
  const dt = zoned(at, timezone);
  return `${dt.toFormat('ccc d LLL HH:mm')} ${dt.zoneName}`;
}

/** Whether `at` falls inside a weekly window. Windows whose end is before their start run overnight. */
export function inWindow(at: Date, w: TimeWindow): boolean {
  const dt = zoned(at, w.timezone);
  const days = w.days?.length ? w.days : [1, 2, 3, 4, 5, 6, 7];
  const start = hhmm(w.start);
  const end = hhmm(w.end);
  const minute = dt.hour * 60 + dt.minute;
  if (start === end) return days.includes(dt.weekday);
  if (start < end) return days.includes(dt.weekday) && minute >= start && minute < end;
  const prev = dt.weekday === 1 ? 7 : dt.weekday - 1;
  return (days.includes(dt.weekday) && minute >= start) || (days.includes(prev) && minute < end);
}

/** Next time a window opens strictly after `at`, or null when the window never opens. */
export function nextWindowStart(at: Date, w: TimeWindow): Date | null {
  const days = w.days?.length ? w.days : [1, 2, 3, 4, 5, 6, 7];
  const start = hhmm(w.start);
  const base = zoned(at, w.timezone).startOf('day');
  for (let i = 0; i <= 8; i++) {
    const candidate = base.plus({ days: i }).set({ hour: Math.floor(start / 60), minute: start % 60 });
    if (candidate.toMillis() > at.getTime() && days.includes(candidate.weekday)) return candidate.toJSDate();
  }
  return null;
}

export function describeWindow(w: TimeWindow): string {
  const names = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const days = w.days?.length ? w.days : [1, 2, 3, 4, 5, 6, 7];
  const sorted = [...days].sort((a, b) => a - b);
  const contiguous = sorted.every((d, i) => i === 0 || d === sorted[i - 1]! + 1);
  const label = sorted.length === 7 ? 'Every day' : contiguous && sorted.length > 2 ? `${names[sorted[0]!]}–${names[sorted.at(-1)!]}` : sorted.map((d) => names[d]).join(', ');
  return `${label} ${w.start}–${w.end} ${w.timezone || 'UTC'}`;
}

/** Evaluates one condition. `now` is the moment the alert is evaluated (time-of-day conditions). */
export function evalCondition(c: RuleCondition, a: EvalAlert, now: Date): { ok: boolean; actual: unknown } {
  if (c.field === 'time') {
    const w = c.value as TimeWindow | undefined;
    if (!w || typeof w !== 'object' || Array.isArray(w)) return { ok: false, actual: now.toISOString() };
    const inside = inWindow(now, w);
    return { ok: c.op === 'outside' ? !inside : inside, actual: zoned(now, w.timezone).toFormat('ccc HH:mm') };
  }
  const actual = fieldValue(a, c.field);
  const values = Array.isArray(actual) ? actual.map(asText) : [asText(actual)];
  const cs = Boolean(c.caseSensitive);
  const norm = (s: string) => (cs ? s : s.toLowerCase());
  const target = typeof c.value === 'object' && !Array.isArray(c.value) ? '' : asText(Array.isArray(c.value) ? c.value.join(',') : c.value);
  const t = norm(target);
  const any = (fn: (v: string) => boolean) => values.some((v) => fn(norm(v)));
  const present = actual !== undefined && actual !== null && actual !== '' && !(Array.isArray(actual) && !actual.length);
  let ok: boolean;
  switch (c.op) {
    case 'equals':
      ok = any((v) => v === t);
      break;
    case 'not_equals':
      ok = !any((v) => v === t);
      break;
    case 'contains':
      ok = any((v) => v.includes(t));
      break;
    case 'not_contains':
      ok = !any((v) => v.includes(t));
      break;
    case 'starts_with':
      ok = any((v) => v.startsWith(t));
      break;
    case 'ends_with':
      ok = any((v) => v.endsWith(t));
      break;
    case 'matches':
    case 'not_matches': {
      const re = compileRegex(target, cs);
      const hit = re ? values.some((v) => re.test(v.slice(0, 20_000))) : false;
      ok = c.op === 'matches' ? hit : re ? !hit : false;
      break;
    }
    case 'in':
    case 'not_in': {
      const list = toList(c.value).map(norm);
      const hit = any((v) => list.includes(v));
      ok = c.op === 'in' ? hit : !hit;
      break;
    }
    case 'exists':
      ok = present;
      break;
    case 'not_exists':
      ok = !present;
      break;
    case 'gt':
    case 'lt': {
      const n = Number(values[0]);
      const limit = Number(c.value);
      ok = present && Number.isFinite(n) && Number.isFinite(limit) && (c.op === 'gt' ? n > limit : n < limit);
      break;
    }
    default:
      ok = false;
  }
  return { ok, actual: Array.isArray(actual) ? actual : actual === undefined ? null : actual };
}

export function matchRule(rule: { matchMode: string; conditions: RuleCondition[] }, a: EvalAlert, now: Date): boolean {
  if (!rule.conditions.length) return true;
  return rule.matchMode === 'any'
    ? rule.conditions.some((c) => evalCondition(c, a, now).ok)
    : rule.conditions.every((c) => evalCondition(c, a, now).ok);
}

const TEMPLATE_RE = /\{\{\s*(.+?)\s*\}\}/g;

/**
 * Renders `{{path}}` placeholders. Alternatives separated by `||` fall through to the first non-empty value;
 * quoted alternatives are literals: `{{labels.team || 'unknown'}}`.
 */
export function renderTemplate(template: string, resolve: (path: string) => unknown, max = 10_000): string {
  if (!template.includes('{{')) return template.slice(0, max);
  return template
    .replace(TEMPLATE_RE, (_, expr: string) => {
      for (const alt of expr.split('||').map((x) => x.trim())) {
        const literal = /^(['"])(.*)\1$/.exec(alt);
        if (literal) return literal[2]!;
        const raw = resolve(alt);
        // Lists of plain values read better as "a, b" than as JSON.
        const v = Array.isArray(raw) && raw.every((x) => x === null || typeof x !== 'object') ? raw.map(asText).filter(Boolean).join(', ') : asText(raw);
        if (v !== '') return v;
      }
      return '';
    })
    .slice(0, max);
}

export function alertTemplate(template: string, a: EvalAlert, max = 500): string {
  return renderTemplate(template, (p) => fieldValue(a, p), max);
}

/** Lower-cased word tokens with numbers and ids normalized, used for similarity grouping. */
export function summaryTokens(summary: string): Set<string> {
  const normalized = summary
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/g, ' id ')
    .replace(/\b[0-9a-f]{12,}\b/g, ' id ')
    .replace(/\d+(\.\d+)?/g, ' n ');
  return new Set(normalized.split(/[^a-z_]+/).filter((t) => t.length > 1 || t === 'n'));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}
