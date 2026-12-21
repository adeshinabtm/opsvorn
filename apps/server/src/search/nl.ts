// Natural-language shortcuts: "errors last 2h in checkout" becomes a log search, "slow requests in
// payments" the trace explorer, questions go to the assistant and a bare "last 4h" sets the time range
// of the current page. Only phrases with a recognizable intent produce suggestions.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../engine/context';
import { query } from './db';
import { fold } from './text';
import type { RankedHit } from './types';

export interface NlIntent {
  /** Relative range for the `t` URL parameter ("2h", "7d"). */
  range: string | null;
  rangeLabel: string | null;
  errors: boolean;
  logs: boolean;
  traces: boolean;
  slow: boolean;
  question: boolean;
  service: string | null;
  /** Words left over for a free-text log search. */
  rest: string[];
}

const UNITS: Record<string, 'm' | 'h' | 'd' | 'w'> = {
  m: 'm',
  min: 'm',
  mins: 'm',
  minute: 'm',
  minutes: 'm',
  h: 'h',
  hr: 'h',
  hrs: 'h',
  hour: 'h',
  hours: 'h',
  d: 'd',
  day: 'd',
  days: 'd',
  w: 'w',
  wk: 'w',
  wks: 'w',
  week: 'w',
  weeks: 'w',
};
const UNIT_NAMES = { m: 'minute', h: 'hour', d: 'day', w: 'week' } as const;
const RANGE_RE = /\b(?:(?:in|over|during|within)\s+the\s+)?(?:last|past|previous|within)\s+(\d{1,4})\s*(m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?)\b/i;
const SINGLE_RE = /\b(?:(?:in|over|during)\s+the\s+)?(?:last|past|previous)\s+(minute|hour|day|24\s*hours|week|month)\b/i;
const COMPACT_RE = /\b(\d{1,4})(m|h|d|w)\b/i;
const SINGLE_RANGES: Record<string, [string, string]> = {
  minute: ['5m', 'last 5 minutes'],
  hour: ['1h', 'last hour'],
  day: ['1d', 'last day'],
  '24hours': ['1d', 'last 24 hours'],
  week: ['7d', 'last week'],
  month: ['30d', 'last 30 days'],
};

const ERRORS = /\b(errors?|exceptions?|failures?|failed|failing|crash(?:es|ed)?|panics?|5\d\d|fatal)\b/i;
const LOGS = /\b(logs?|log\s+lines?)\b/i;
const TRACES = /\b(traces?|spans?|requests?|latency|slow(?:est)?|p9[059]|p50|duration)\b/i;
const SLOW = /\b(slow(?:est)?|latency|p9[059])\b/i;
const QUESTION = /^(why|how|what|when|where|who|which|is|are|was|were|can|could|does|do|did|should|explain|summari[sz]e|tell\s+me|show\s+me\s+why)\b/i;
const STOP = new Set([
  'a', 'an', 'the', 'in', 'on', 'for', 'from', 'of', 'at', 'with', 'by', 'to', 'and', 'or', 'all', 'any', 'show', 'me', 'find', 'list',
  'last', 'past', 'previous', 'within', 'over', 'during', 'since', 'today', 'recent', 'recently', 'service', 'services', 'my',
]);

/** Parses the time phrase and intents of a query; `service` resolves a word to a known service. */
export function parseNl(q: string, service: (candidates: string[]) => string | null): NlIntent {
  let text = q.trim();
  let range: string | null = null;
  let rangeLabel: string | null = null;
  const m = RANGE_RE.exec(text);
  if (m) {
    const n = Math.max(1, Number(m[1]));
    const unit = UNITS[m[2]!.toLowerCase()]!;
    range = `${n}${unit}`;
    rangeLabel = `last ${n} ${UNIT_NAMES[unit]}${n === 1 ? '' : 's'}`;
    text = text.replace(m[0], ' ');
  } else {
    const s = SINGLE_RE.exec(text);
    if (s) {
      [range, rangeLabel] = SINGLE_RANGES[s[1]!.toLowerCase().replace(/\s+/g, '')]!;
      text = text.replace(s[0], ' ');
    }
  }
  const errors = ERRORS.test(text);
  const logs = LOGS.test(text);
  const traces = TRACES.test(text);
  const slow = SLOW.test(text);
  if (!range && (errors || logs || traces)) {
    const c = COMPACT_RE.exec(text);
    if (c) {
      const unit = c[2]!.toLowerCase() as 'm' | 'h' | 'd' | 'w';
      range = `${Number(c[1])}${unit}`;
      rangeLabel = `last ${Number(c[1])} ${UNIT_NAMES[unit]}${Number(c[1]) === 1 ? '' : 's'}`;
      text = text.replace(c[0], ' ');
    }
  }
  const question = (QUESTION.test(q.trim()) && q.trim().split(/\s+/).length >= 3) || /\?\s*$/.test(q);
  const tokens = text
    .split(/[\s,;]+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(Boolean);
  const intentWord = (w: string) => ERRORS.test(w) || LOGS.test(w) || TRACES.test(w);
  const content = tokens.filter((w) => !STOP.has(fold(w)) && !intentWord(w));
  let svc: string | null = null;
  const rest: string[] = [];
  for (let i = 0; i < content.length; i++) {
    const w = content[i]!;
    const next = content[i + 1];
    if (!svc && next) {
      const pair: string | null = service([`${w}-${next}`, `${w}_${next}`, `${w}${next}`, `${w} ${next}`]);
      if (pair) {
        svc = pair;
        i++;
        continue;
      }
    }
    const single: string | null = svc ? null : service([w]);
    if (single) svc = single;
    else rest.push(w);
  }
  return { range, rangeLabel, errors, logs, traces, slow, question, service: svc, rest };
}

const quoteValue = (v: string) => (/^[\w.-]+$/.test(v) ? v : `"${v.replace(/"/g, '')}"`);

function suggestion(id: string, title: string, subtitle: string, url: string, icon: string, rank: number): RankedHit {
  return { id, type: 'suggestion', title, subtitle, url, score: 1, rank, icon };
}

/** Suggestions for a natural-language query (empty when the query has no recognizable intent). */
export function nlSuggestions(q: string, intent: NlIntent): RankedHit[] {
  const out: RankedHit[] = [];
  const t = intent.range ?? '1h';
  const when = intent.rangeLabel ?? 'last hour';
  const svc = intent.service;
  const svcTerm = svc ? `service:${quoteValue(svc)}` : '';
  const freeText = intent.rest.join(' ');
  const forSvc = svc ? ` in ${svc}` : '';
  if (intent.errors) {
    const logQ = ['status:error', svcTerm, freeText].filter(Boolean).join(' ');
    out.push(suggestion('nl:error-logs', `Error logs${forSvc}`, `${logQ} · ${when}`, `/logs?${new URLSearchParams({ q: logQ, t })}`, 'scroll-text', 0.9));
    const traceQ = ['status:error', svcTerm].filter(Boolean).join(' ');
    out.push(suggestion('nl:error-traces', `Failed requests${forSvc}`, `Traces with errors · ${when}`, `/apm/traces?${new URLSearchParams({ q: traceQ, t })}`, 'waypoints', 0.85));
  } else if (intent.logs) {
    const logQ = [svcTerm, freeText].filter(Boolean).join(' ');
    out.push(suggestion('nl:logs', `Logs${forSvc}`, `${logQ || 'all logs'} · ${when}`, `/logs?${new URLSearchParams(logQ ? { q: logQ, t } : { t })}`, 'scroll-text', 0.9));
  }
  if (intent.traces && !intent.errors) {
    const traceQ = [svcTerm, intent.slow ? '@duration:>1s' : ''].filter(Boolean).join(' ');
    const title = intent.slow ? `Slow requests${forSvc}` : `Traces${forSvc}`;
    const sub = `${intent.slow ? 'Slower than 1s' : 'Trace explorer'} · ${when}`;
    out.push(suggestion('nl:traces', title, sub, `/apm/traces?${new URLSearchParams(traceQ ? { q: traceQ, t } : { t })}`, 'waypoints', 0.88));
  }
  if (intent.question) {
    out.push(suggestion('nl:assistant', 'Ask the assistant', `“${q.trim().slice(0, 120)}”`, `/assistant?${new URLSearchParams({ prompt: q.trim() })}`, 'sparkles', 0.8));
  }
  if (!out.length && intent.range && !intent.rest.length && !svc) {
    out.push(suggestion('nl:time', `Show the ${intent.rangeLabel}`, 'Sets the time range of the current page', `?t=${intent.range}`, 'clock', 0.7));
  }
  return out;
}

// ------------------------------------------------------------------------------- service names

const SERVICE_TTL_MS = 30_000;
const serviceCache = new WeakMap<Ctx, { at: number; names: Map<string, string> }>();

/** Known service names (APM services first, then the catalog), keyed by their folded form. */
export async function knownServices(ctx: Ctx): Promise<Map<string, string>> {
  const hit = serviceCache.get(ctx);
  if (hit && Date.now() - hit.at < SERVICE_TTL_MS) return hit.names;
  const rows = await query<{ name: string }>(
    ctx,
    sql`(select distinct service as name from apm_services limit 1000) union all (select name from services limit 1000)`,
  ).catch(() => [] as { name: string }[]);
  const names = new Map<string, string>();
  for (const r of rows) {
    if (!r.name) continue;
    const key = fold(r.name);
    if (!names.has(key)) names.set(key, r.name);
    const dashed = key.replace(/\s+/g, '-');
    if (!names.has(dashed)) names.set(dashed, r.name);
  }
  serviceCache.set(ctx, { at: Date.now(), names });
  return names;
}

/** NL suggestions for a query, or [] when it has no intent (cheap check first, then service names). */
export async function interpret(ctx: Ctx, q: string): Promise<RankedHit[]> {
  if (q.length < 3 || q.length > 300) return [];
  const cheap = RANGE_RE.test(q) || SINGLE_RE.test(q) || ERRORS.test(q) || LOGS.test(q) || TRACES.test(q) || /\?\s*$/.test(q) || QUESTION.test(q.trim());
  if (!cheap) return [];
  const names = await knownServices(ctx);
  const intent = parseNl(q, (cands) => {
    for (const c of cands) {
      const hit = names.get(fold(c));
      if (hit) return hit;
    }
    return null;
  });
  return nlSuggestions(q, intent);
}
