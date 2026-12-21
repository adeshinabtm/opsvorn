// Insights: event trends over time. Each series counts an event (total, unique people, per person,
// or a numeric property's sum / average / min / max / percentiles), optionally broken down by an
// event or user property, compared with the previous period, or combined with a formula.
// Buckets are UTC calendar hours, days, ISO weeks (Monday) or months.
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { breakdownSql, commonWhere, matcherSql, numExpr, propExpr, rangeOf } from './filters';
import { andAll, DAY_MS, HOUR_MS, num, numOrNull, orAny, query, textArray, tsParam } from './sqlutil';
import type { ChartMarker, InsightQuery, InsightResult, InsightSeries, InsightSeriesResult, Interval } from './types';

export const OTHER = '$other';
const INTERVALS: Interval[] = ['hour', 'day', 'week', 'month'];

export function truncMs(ms: number, interval: Interval): number {
  if (interval === 'hour') return Math.floor(ms / HOUR_MS) * HOUR_MS;
  const day = Math.floor(ms / DAY_MS) * DAY_MS;
  if (interval === 'day') return day;
  if (interval === 'week') return day - ((new Date(day).getUTCDay() + 6) % 7) * DAY_MS;
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export function nextBucket(ms: number, interval: Interval): number {
  if (interval === 'hour') return ms + HOUR_MS;
  if (interval === 'day') return ms + DAY_MS;
  if (interval === 'week') return ms + 7 * DAY_MS;
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

export function bucketsOf(from: number, to: number, interval: Interval): number[] {
  const out: number[] = [];
  for (let b = truncMs(from, interval); b < to && out.length < 5000; b = nextBucket(b, interval)) out.push(b);
  return out;
}

/** The requested interval, or one suited to the range; hourly buckets are limited to 31 days. */
export function intervalFor(from: number, to: number, requested?: Interval | null): Interval {
  const span = to - from;
  if (requested && INTERVALS.includes(requested)) return requested === 'hour' && span > 31 * DAY_MS ? 'day' : requested;
  if (span <= 2 * DAY_MS) return 'hour';
  if (span <= 120 * DAY_MS) return 'day';
  return 'week';
}

/** SQL bucket start (epoch ms) of the event alias; the interval comes from the fixed list. */
export function bucketSql(a: string, interval: Interval): SQL {
  if (!INTERVALS.includes(interval)) throw badRequest('Unknown interval');
  return sql`(extract(epoch from date_trunc(${sql.raw(`'${interval}'`)}, ${sql.raw(a)}.ts at time zone 'UTC')) * 1000)::float8`;
}

const NEEDS_PROPERTY = new Set(['sum', 'avg', 'min', 'max', 'p50', 'p90']);

export function mathSql(a: string, s: InsightSeries): SQL {
  const math = s.math ?? 'total';
  if (math === 'total') return sql`count(*)::float8`;
  if (math === 'uniques') return sql`count(distinct ${sql.raw(a)}.person_id)::float8`;
  if (math === 'per_user') return sql`count(*)::float8 / nullif(count(distinct ${sql.raw(a)}.person_id), 0)`;
  if (!s.property) throw badRequest(`"${math}" needs a numeric property`);
  const v = numExpr(propExpr(a, s.property));
  switch (math) {
    case 'sum':
      return sql`sum(${v})`;
    case 'avg':
      return sql`avg(${v})`;
    case 'min':
      return sql`min(${v})`;
    case 'max':
      return sql`max(${v})`;
    case 'p50':
      return sql`percentile_cont(0.5) within group (order by ${v})`;
    case 'p90':
      return sql`percentile_cont(0.9) within group (order by ${v})`;
    default:
      throw badRequest(`Unknown math ${String(math)}`);
  }
}

// ---------------------------------------------------------------- formulas

type FNode = { t: 'n'; v: number } | { t: 'v'; i: number } | { t: 'neg'; x: FNode } | { t: 'b'; op: '+' | '-' | '*' | '/'; l: FNode; r: FNode };

/** Parses arithmetic over series letters (`A`, `B`…), numbers, + - * / and parentheses. */
export function parseFormula(src: string, seriesCount: number): FNode {
  const tokens = src.match(/\d+(?:\.\d+)?|[A-Za-z]|[-+*/()]|\S/g) ?? [];
  let pos = 0;
  const peek = () => tokens[pos];
  const fail = (msg: string): never => {
    throw badRequest(`Invalid formula: ${msg}`);
  };
  const primary = (): FNode => {
    const t = tokens[pos++];
    if (t === undefined) return fail('unexpected end');
    if (t === '(') {
      const e = expr();
      if (tokens[pos++] !== ')') fail('missing )');
      return e;
    }
    if (t === '-') return { t: 'neg', x: primary() };
    if (/^\d/.test(t)) return { t: 'n', v: Number(t) };
    if (/^[A-Za-z]$/.test(t)) {
      const i = t.toUpperCase().charCodeAt(0) - 65;
      if (i >= seriesCount) fail(`there is no series ${t.toUpperCase()}`);
      return { t: 'v', i };
    }
    return fail(`unexpected "${t}"`);
  };
  const term = (): FNode => {
    let l = primary();
    while (peek() === '*' || peek() === '/') {
      const op = tokens[pos++] as '*' | '/';
      l = { t: 'b', op, l, r: primary() };
    }
    return l;
  };
  const expr = (): FNode => {
    let l = term();
    while (peek() === '+' || peek() === '-') {
      const op = tokens[pos++] as '+' | '-';
      l = { t: 'b', op, l, r: term() };
    }
    return l;
  };
  if (!tokens.length) fail('empty');
  const node = expr();
  if (pos < tokens.length) fail(`unexpected "${tokens[pos]}"`);
  return node;
}

export function evalFormula(n: FNode, get: (i: number) => number): number {
  switch (n.t) {
    case 'n':
      return n.v;
    case 'v':
      return get(n.i);
    case 'neg':
      return -evalFormula(n.x, get);
    case 'b': {
      const l = evalFormula(n.l, get);
      const r = evalFormula(n.r, get);
      if (n.op === '+') return l + r;
      if (n.op === '-') return l - r;
      if (n.op === '*') return l * r;
      return r === 0 ? 0 : l / r;
    }
  }
}

// ---------------------------------------------------------------- markers

/** Deployments, flag and config changes and incidents in a range, for chart annotations. */
export async function markersFor(ctx: Pick<Ctx, 'db'>, from: number, to: number): Promise<ChartMarker[]> {
  const out: ChartMarker[] = [];
  // Deploys and flag changes get their own budget so a burst of recent config or infrastructure
  // changes cannot push them off a long range.
  const changes = await query<{ ts: unknown; kind: string; title: string; url: string | null }>(
    ctx,
    sql`(select (extract(epoch from ts) * 1000)::float8 as ts, kind, title, url from change_events
          where ts >= ${tsParam(from)} and ts < ${tsParam(to)} and kind in ('deployment', 'feature_flag') order by ts desc limit 100)
        union all
        (select (extract(epoch from ts) * 1000)::float8 as ts, kind, title, url from change_events
          where ts >= ${tsParam(from)} and ts < ${tsParam(to)} and kind not in ('deployment', 'feature_flag', 'alert') order by ts desc limit 25)`,
  );
  for (const c of changes) {
    out.push({
      ts: num(c.ts),
      kind: c.kind === 'deployment' ? 'deploy' : c.kind === 'feature_flag' ? 'flag' : 'change',
      title: c.title,
      url: c.url && /^https?:\/\//.test(c.url) ? c.url : '/events',
    });
  }
  const incidents = await query<{ ts: unknown; title: string; id: string; number: unknown }>(
    ctx,
    sql`select (extract(epoch from created_at) * 1000)::float8 as ts, title, id, number from incidents
        where created_at >= ${tsParam(from)} and created_at < ${tsParam(to)} order by created_at desc limit 50`,
  );
  for (const i of incidents) out.push({ ts: num(i.ts), kind: 'incident', title: `INC-${num(i.number)} ${i.title}`, url: `/incidents/${i.id}` });
  return out.sort((a, b) => a.ts - b.ts);
}

// ---------------------------------------------------------------- query

interface SeriesData {
  /** breakdown value (null without breakdown) -> bucket -> value */
  byKey: Map<string | null, Map<number, number>>;
  overall: Map<string | null, number>;
}

const ADDITIVE = new Set(['total', 'sum']);

async function seriesData(
  ctx: Pick<Ctx, 'db'>,
  q: InsightQuery,
  s: InsightSeries,
  from: number,
  to: number,
  interval: Interval,
  top: string[] | null,
): Promise<SeriesData> {
  const bd = breakdownSql('e', q.breakdown);
  const where = andAll([...(await commonWhere(ctx, 'e', q, from, to)), matcherSql('e', s)]);
  const keyExpr = bd && top ? sql`case when ${bd.expr} = any(${textArray(top)}) then ${bd.expr} else ${OTHER} end` : sql`null::text`;
  const join = bd ? bd.join : sql``;
  const math = mathSql('e', s);
  const res = await query<{ b: unknown; k: string | null; v: unknown }>(
    ctx,
    sql`select ${bucketSql('e', interval)} as b, ${keyExpr} as k, ${math} as v from analytics_events e ${join} where ${where} group by 1, 2`,
  );
  const byKey = new Map<string | null, Map<number, number>>();
  for (const r of res) {
    const k = r.k ?? null;
    let m = byKey.get(k);
    if (!m) byKey.set(k, (m = new Map()));
    m.set(num(r.b), num(r.v));
  }
  const overall = new Map<string | null, number>();
  const mathName = s.math ?? 'total';
  if (ADDITIVE.has(mathName)) {
    for (const [k, m] of byKey) overall.set(k, [...m.values()].reduce((a, b) => a + b, 0));
  } else if (mathName === 'min' || mathName === 'max') {
    for (const [k, m] of byKey) overall.set(k, mathName === 'min' ? Math.min(...m.values()) : Math.max(...m.values()));
  } else {
    const all = await query<{ k: string | null; v: unknown }>(
      ctx,
      sql`select ${keyExpr} as k, ${math} as v from analytics_events e ${join} where ${where} group by 1`,
    );
    for (const r of all) overall.set(r.k ?? null, numOrNull(r.v) ?? 0);
  }
  return { byKey, overall };
}

/** Top breakdown values over all series of the query (by event count). */
async function topValues(ctx: Pick<Ctx, 'db'>, q: InsightQuery, from: number, to: number, limit: number): Promise<string[] | null> {
  const bd = breakdownSql('e', q.breakdown);
  if (!bd) return null;
  const where = andAll([...(await commonWhere(ctx, 'e', q, from, to)), orAny(q.series.map((s) => matcherSql('e', s)))]);
  const res = await query<{ v: string }>(
    ctx,
    sql`select ${bd.expr} as v, count(*) as c from analytics_events e ${bd.join} where ${where} group by 1 order by 2 desc, 1 limit ${limit}`,
  );
  return res.map((r) => String(r.v));
}

export function seriesLabel(s: InsightSeries): string {
  if (s.label) return s.label;
  const math = s.math ?? 'total';
  const name = s.event === '$any' ? 'All events' : s.event === '$pageview' ? 'Pageview' : s.event;
  if (math === 'total') return name;
  if (math === 'uniques') return `${name} (unique people)`;
  if (math === 'per_user') return `${name} per person`;
  return `${name} · ${math}(${s.property ?? '?'})`;
}

export async function runInsight(ctx: Pick<Ctx, 'db'>, q: InsightQuery, now = Date.now()): Promise<InsightResult> {
  const started = Date.now();
  if (!q.series?.length) throw badRequest('Add at least one series');
  for (const s of q.series) if (NEEDS_PROPERTY.has(s.math ?? 'total') && !s.property) throw badRequest(`"${s.math}" needs a numeric property`);
  const { from, to } = rangeOf(q, now);
  const interval = intervalFor(from, to, q.interval);
  const buckets = bucketsOf(from, to, interval);
  const limit = Math.min(Math.max(q.breakdownLimit ?? 10, 1), 50);
  const top = await topValues(ctx, q, from, to, limit);
  const span = to - from;
  const compareBuckets = q.compare ? bucketsOf(from - span, to - span, interval) : [];
  const formula = q.formula?.trim() ? parseFormula(q.formula, q.series.length) : null;

  const data: SeriesData[] = [];
  const prev: SeriesData[] = [];
  for (const s of q.series) {
    data.push(await seriesData(ctx, q, s, from, to, interval, top));
    if (q.compare) prev.push(await seriesData(ctx, q, s, from - span, to - span, interval, top));
  }

  const keysOf = (d: SeriesData[]): Array<string | null> => {
    if (!q.breakdown?.key) return [null];
    const present = new Set<string | null>();
    for (const sd of d) for (const k of sd.byKey.keys()) present.add(k);
    const ordered: Array<string | null> = (top ?? []).filter((k) => present.has(k));
    if (present.has(OTHER)) ordered.push(OTHER);
    return ordered;
  };
  const keys = keysOf(data);
  const valuesOf = (sd: SeriesData | undefined, k: string | null, bs: number[]) => bs.map((b) => sd?.byKey.get(k)?.get(b) ?? 0);

  const series: InsightSeriesResult[] = [];
  q.series.forEach((s, i) => {
    const label = seriesLabel(s);
    for (const k of keys) {
      const values = valuesOf(data[i], k, buckets);
      const r: InsightSeriesResult = {
        key: `${i}:${k ?? ''}`,
        label: k === null ? label : `${label} · ${k === OTHER ? 'Other' : k}`,
        seriesIndex: i,
        breakdown: k,
        values,
        total: data[i]!.overall.get(k) ?? 0,
      };
      if (q.compare) {
        const cv = valuesOf(prev[i], k, compareBuckets);
        r.compare = buckets.map((_, j) => cv[j] ?? 0);
        r.compareTotal = prev[i]!.overall.get(k) ?? 0;
      }
      series.push(r);
    }
  });

  if (formula) {
    for (const k of keys) {
      const per = (sd: SeriesData[], bs: number[]) => bs.map((b) => evalFormula(formula, (i) => sd[i]?.byKey.get(k)?.get(b) ?? 0));
      const values = per(data, buckets).map((v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : 0));
      const total = evalFormula(formula, (i) => data[i]?.overall.get(k) ?? 0);
      const r: InsightSeriesResult = {
        key: `f:${k ?? ''}`,
        label: k === null ? `Formula ${q.formula}` : `Formula · ${k === OTHER ? 'Other' : k}`,
        seriesIndex: -1,
        breakdown: k,
        values,
        total: Number.isFinite(total) ? Math.round(total * 1e6) / 1e6 : 0,
      };
      if (q.compare) {
        const cv = per(prev, compareBuckets);
        r.compare = buckets.map((_, j) => (Number.isFinite(cv[j] ?? 0) ? (cv[j] ?? 0) : 0));
        const ct = evalFormula(formula, (i) => prev[i]?.overall.get(k) ?? 0);
        r.compareTotal = Number.isFinite(ct) ? ct : 0;
      }
      series.push(r);
    }
  }

  return { interval, buckets, series, markers: await markersFor(ctx, from, to), tookMs: Date.now() - started };
}
