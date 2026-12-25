// Prop evaluation and value formatting shared by the component renderers.
import { renderDeep, renderTemplate, stringify, truthy, type Scope } from '@shared/appbuilder-expr';
import { componentSpec, type AppComponent } from '@shared/appbuilder';
import type { BadgeTone } from '../../../components/ui';
import { formatBytes, formatDateTime, formatDuration, formatLatency, formatNumber, formatPct, relativeTime } from '../../../lib/format';

export interface EvaluatedProps {
  props: Record<string, unknown>;
  /** Template errors by prop key (shown in the editor). */
  errors: Record<string, string>;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Props rendered once per row or item (with `item`/`row` and `index` in scope), not up front. */
export const PER_ITEM_PROPS: Record<string, ReadonlySet<string>> = { list: new Set(['title', 'subtitle', 'badge']) };

/** A component's props with templates rendered. `columns` stay raw: they render per row. */
export function evalProps(c: AppComponent, scope: Scope): EvaluatedProps {
  const props: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  const perItem = PER_ITEM_PROPS[c.type];
  const spec = componentSpec(c.type);
  if (!spec) {
    // Plugin components: string props are templates, everything else passes through.
    for (const [key, raw] of Object.entries(c.props)) {
      try {
        props[key] = typeof raw === 'string' ? renderTemplate(raw, scope) : raw;
      } catch (err) {
        errors[key] = errText(err);
      }
    }
    return { props, errors };
  }
  for (const p of spec.props) {
    if (p.key === 'defaultValue') continue;
    const raw = Object.hasOwn(c.props, p.key) ? c.props[p.key] : p.default;
    if (perItem?.has(p.key)) {
      props[p.key] = raw;
      continue;
    }
    try {
      if (p.type === 'template') props[p.key] = typeof raw === 'string' ? renderTemplate(raw, scope) : raw;
      else if (p.type === 'json' || p.type === 'options') props[p.key] = renderDeep(raw, scope);
      else props[p.key] = raw;
    } catch (err) {
      errors[p.key] = errText(err);
      props[p.key] = undefined;
    }
  }
  return { props, errors };
}

/** Truthiness for flags written as text: "false", "0", "no" and "off" are false. */
export function flag(v: unknown): boolean {
  if (typeof v === 'string') return !/^\s*(false|0|no|off|null|undefined)?\s*$/i.test(v);
  return truthy(v);
}

export function isHidden(c: AppComponent, scope: Scope): boolean {
  if (!c.hidden) return false;
  try {
    return flag(renderTemplate(c.hidden, scope));
  } catch {
    return false;
  }
}

export const asText = (v: unknown): string => stringify(v);
export const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const asNumber = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return null;
};

/** Reads `a.b.c` from a row. */
export function pathGet(obj: unknown, path: string): unknown {
  let cur = obj;
  for (const k of path.split('.')) {
    if (!k) continue;
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (!Object.hasOwn(cur, k)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** Durations are milliseconds, like Opsvorn's latencies: 420µs … 1.24s, then 2m 5s, 3h 10m. */
const formatMsDuration = (ms: number) => (Math.abs(ms) < 60_000 ? formatLatency(ms) : formatDuration(ms / 1000));

/** Stat, chart and column number formats. */
export function formatValue(v: unknown, format: string | undefined, decimals?: number, unit?: string): string {
  const n = asNumber(v);
  const suffix = unit ? ` ${unit}` : '';
  if (n === null) return v === null || v === undefined || v === '' ? '—' : `${asText(v)}${suffix}`;
  switch (format) {
    case 'percent':
      return `${formatPct(n, decimals ?? 1)}${suffix}`;
    case 'bytes':
      return formatBytes(n);
    case 'duration':
      return formatMsDuration(n);
    case 'currency':
      return `$${n.toLocaleString(undefined, { minimumFractionDigits: decimals ?? 2, maximumFractionDigits: decimals ?? 2 })}`;
    case 'raw':
      return `${n}${suffix}`;
    default:
      return `${decimals === undefined ? formatNumber(n) : n.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}${suffix}`;
  }
}

/** Short tick labels for chart axes. */
export function formatAxis(v: unknown, format: string | undefined): string {
  const n = asNumber(v);
  if (n === null) return asText(v);
  if (format === 'percent') return formatPct(n, 0);
  if (format === 'bytes') return formatBytes(n);
  if (format === 'duration') return formatMsDuration(n);
  if (format === 'currency') return `$${Math.abs(n) >= 1000 ? `${(n / 1000).toFixed(1)}k` : n.toFixed(0)}`;
  return Math.abs(n) >= 10_000 ? `${(n / 1000).toFixed(0)}k` : formatNumber(n);
}

/** A date-ish value (ISO text, ms or seconds) as a Date, or null. */
export function asDate(v: unknown): Date | null {
  if (v instanceof Date) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v < 1e12 ? v * 1000 : v);
  if (typeof v === 'string' && v.trim()) {
    const d = new Date(/^\d+(\.\d+)?$/.test(v) ? Number(v) * (Number(v) < 1e12 ? 1000 : 1) : v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export function formatDateValue(v: unknown, relative = false): string {
  const d = asDate(v);
  if (!d) return asText(v) || '—';
  return relative ? relativeTime(d) : formatDateTime(d);
}

/** Badge tones for common statuses (up, down, critical, firing…). */
const TONE_WORDS: Array<[RegExp, Tone]> = [
  [/^(up|ok|healthy|resolved|success|succeeded|passed|pass|green|active|running|approved|done|completed|true|enabled|online|available)$/i, 'success'],
  [/^(down|critical|error|failed|failure|fail|firing|triggered|red|outage|rejected|denied|offline|unhealthy|major|sev1|p1|high)$/i, 'danger'],
  [/^(warn|warning|degraded|pending|paused|acknowledged|acked|yellow|minor|maintenance|pending_approval|medium|sev2|p2|in_progress|investigating)$/i, 'warning'],
  [/^(info|open|new|unknown|low|sev3|p3|queued|scheduled|monitoring|identified)$/i, 'info'],
];

export type Tone = 'default' | 'muted' | 'success' | 'warning' | 'danger' | 'info';

export function toneOf(v: unknown, mapping?: unknown): Tone {
  const key = asText(v).trim();
  if (mapping && typeof mapping === 'object' && !Array.isArray(mapping) && Object.hasOwn(mapping, key)) {
    const t = (mapping as Record<string, unknown>)[key];
    if (typeof t === 'string' && ['default', 'muted', 'success', 'warning', 'danger', 'info'].includes(t)) return t as Tone;
  }
  for (const [re, tone] of TONE_WORDS) if (re.test(key)) return tone;
  return 'default';
}

const BADGE: Record<Tone, BadgeTone> = { default: 'neutral', muted: 'slate', success: 'emerald', warning: 'amber', danger: 'rose', info: 'sky' };
export const badgeTone = (t: Tone): BadgeTone => BADGE[t];

export const TEXT_TONES: Record<Tone, string> = {
  default: 'text-zinc-200',
  muted: 'text-zinc-500',
  success: 'text-emerald-300',
  warning: 'text-amber-300',
  danger: 'text-red-300',
  info: 'text-sky-300',
};
