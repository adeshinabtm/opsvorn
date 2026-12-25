// "Why did they drop?": compares the people who stopped at a funnel step with those who continued,
// across their session's performance (Opsvorn RUM: page load, interaction latency, slow API calls,
// errors), browser, OS, device, country, app version, feature flags on the step event and the
// person's low-cardinality properties. Attributes whose drop rate is significantly higher than
// everyone else's (one-sided two-proportion z-test) are ranked by the drop-offs they explain.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { evaluateFunnel, eventSessions, type PersonMatch, personNames, stepLabel } from './funnels';
import { byText, jsonOf, num, numOrNull, query, textArray } from './sqlutil';
import type { DropFactor, FunnelPerson, FunnelQuery, WhyResult } from './types';

export interface WhyQuery extends FunnelQuery {
  /** The step people dropped after (0-based; must have a next step). */
  step: number;
}

const MAX_FACTORS = 8;
const MAX_EXAMPLES = 5;
const MAX_USER_VALUES = 20;
const Z_MIN = 1.96;

/** Standard normal CDF (Abramowitz & Stegun 7.1.26, |error| < 1.5e-7). */
export function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** One-sided two-proportion z statistic of rate a (da/na) above rate b (db/nb). */
export function twoProportionZ(da: number, na: number, db: number, nb: number): number {
  if (!na || !nb) return 0;
  const p = (da + db) / (na + nb);
  const se = Math.sqrt(p * (1 - p) * (1 / na + 1 / nb));
  return se === 0 ? 0 : (da / na - db / nb) / se;
}

interface Facts {
  sessionId: string | null;
  rumAppId: string | null;
  rum: boolean;
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  version: string | null;
  properties: Record<string, unknown>;
  lcp: number | null;
  inp: number | null;
  slow: Array<{ name: string; ms: number }>;
  errors: number;
  topError: string | null;
}

interface Bucket {
  n: number;
  d: number;
  label: string;
  examples: PersonMatch[];
}

/** One comparison: an attribute's value against everyone else covered by the same dimension. */
class Dimension {
  covered = 0;
  coveredDropped = 0;
  readonly values = new Map<string, Bucket>();
  constructor(readonly name: string, readonly binary = false) {}

  cover(dropped: boolean) {
    this.covered++;
    if (dropped) this.coveredDropped++;
  }

  add(value: string, label: string, p: PersonMatch, dropped: boolean) {
    let b = this.values.get(value);
    if (!b) this.values.set(value, (b = { n: 0, d: 0, label, examples: [] }));
    b.n++;
    if (dropped) {
      b.d++;
      if (b.examples.length < MAX_EXAMPLES) b.examples.push(p);
    }
  }
}

const lcpBucket = (ms: number) => (ms > 4000 ? 'poor' : ms > 2500 ? 'needs_improvement' : 'good');
const inpBucket = (ms: number) => (ms > 500 ? 'poor' : ms > 200 ? 'needs_improvement' : 'good');
const LCP_LABELS: Record<string, string> = { poor: 'Slow page load (LCP over 4 s)', needs_improvement: 'Page load 2.5–4 s (LCP)', good: 'Fast page load (LCP under 2.5 s)' };
const INP_LABELS: Record<string, string> = { poor: 'Sluggish interactions (INP over 500 ms)', needs_improvement: 'Interactions 200–500 ms (INP)', good: 'Responsive interactions (INP under 200 ms)' };
const COLUMN_LABELS: Record<string, string> = { browser: 'Browser', os: 'OS', device: 'Device', country: 'Country', version: 'App version' };
const USER_KEYS_ALLOWED = new Set(['$initial_utm_source', '$initial_utm_medium', '$initial_utm_campaign', '$initial_referring_domain']);

/** Feature flags on the step event: `$feature/<flag>`, `flag_<name>`, or a `flags` / `$flags` object. */
export function flagsOf(props: Record<string, unknown>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
  for (const [key, v] of Object.entries(props)) {
    if (key.startsWith('$feature/') && scalar(v)) out.push([key.slice(9), String(v)]);
    else if (/^flag[_.]/.test(key) && scalar(v)) out.push([key.slice(5), String(v)]);
    else if ((key === 'flags' || key === '$flags' || key === 'featureFlags') && v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [name, fv] of Object.entries(v as Record<string, unknown>)) if (scalar(fv)) out.push([name, String(fv)]);
    }
  }
  return out.slice(0, 50);
}

async function loadFacts(ctx: Pick<Ctx, 'db'>, ids: number[]): Promise<Map<number, Facts>> {
  const out = new Map<number, Facts>();
  for (let i = 0; i < ids.length; i += 5000) {
    const part = ids.slice(i, i + 5000);
    const res = await query<Record<string, unknown>>(
      ctx,
      sql`select e.id, e.session_id, e.browser, e.os, e.device, e.country, e.version, e.properties,
            s.lcp_ms, s.inp_ms, s.slow_requests, s.error_count, s.top_error, s.rum, s.rum_app_id
          from analytics_events e left join analytics_sessions s on s.session_id = e.session_id
          where e.id = any(string_to_array(${part.map((x) => Math.trunc(x)).join(',')}, ',')::bigint[])`,
    );
    for (const r of res) {
      out.set(num(r.id), {
        sessionId: (r.session_id as string | null) ?? null,
        rumAppId: (r.rum_app_id as string | null) ?? null,
        rum: Boolean(r.rum),
        browser: (r.browser as string | null) ?? null,
        os: (r.os as string | null) ?? null,
        device: (r.device as string | null) ?? null,
        country: (r.country as string | null) ?? null,
        version: (r.version as string | null) ?? null,
        properties: jsonOf<Record<string, unknown>>(r.properties, {}),
        lcp: numOrNull(r.lcp_ms),
        inp: numOrNull(r.inp_ms),
        slow: jsonOf<Array<{ name: string; ms: number }>>(r.slow_requests, []),
        errors: num(r.error_count),
        topError: (r.top_error as string | null) ?? null,
      });
    }
  }
  return out;
}

async function loadUserProps(ctx: Pick<Ctx, 'db'>, personIds: string[]): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < personIds.length; i += 5000) {
    const res = await query<{ person_id: string; properties: unknown }>(
      ctx,
      sql`select person_id, properties from analytics_users where person_id = any(${textArray(personIds.slice(i, i + 5000))})`,
    );
    for (const r of res) out.set(r.person_id, jsonOf<Record<string, unknown>>(r.properties, {}));
  }
  return out;
}

const pct = (v: number) => `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`;

export async function explainDrop(ctx: Pick<Ctx, 'db'>, q: WhyQuery, now = Date.now()): Promise<WhyResult> {
  const started = Date.now();
  const ev = await evaluateFunnel(ctx, q, now);
  const k = Math.trunc(q.step);
  if (k < 0 || k >= ev.n - 1) throw badRequest('Pick a step that has a next step');
  const from = stepLabel(q.steps[k]!);
  const to = stepLabel(q.steps[k + 1]!);
  const population = ev.persons.filter((p) => p.level >= k + 1);
  const isDropped = (p: PersonMatch) => p.level === k + 1;
  const droppedTotal = population.filter(isDropped).length;
  const base = { step: k, from, to, reached: population.length, dropped: droppedTotal, dropRate: population.length ? droppedTotal / population.length : 0 };
  if (!population.length || !droppedTotal) {
    return {
      ...base,
      factors: [],
      summary: population.length ? `Everyone who reached "${from}" went on to "${to}".` : `Nobody reached "${from}" in this range.`,
      perfCoverage: 0,
      tookMs: Date.now() - started,
    };
  }

  const facts = await loadFacts(ctx, population.map((p) => p.ids[k]!));
  const userProps = await loadUserProps(ctx, population.map((p) => p.personId));

  const dims = new Map<string, Dimension>();
  const dim = (name: string, binary = false) => {
    let d = dims.get(name);
    if (!d) dims.set(name, (d = new Dimension(name, binary)));
    return d;
  };
  // Binary attributes are compared within the people with RUM data.
  const rumDims: Dimension[] = [];
  let rumCovered = 0;

  // Low-cardinality user properties (decided over the whole population first).
  const userValues = new Map<string, Set<string>>();
  for (const props of userProps.values()) {
    for (const [key, v] of Object.entries(props)) {
      if (key.startsWith('$') && !USER_KEYS_ALLOWED.has(key)) continue;
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') continue;
      let set = userValues.get(key);
      if (!set) userValues.set(key, (set = new Set()));
      if (set.size <= MAX_USER_VALUES) set.add(String(v));
    }
  }
  const userKeys = [...userValues].filter(([, set]) => set.size >= 2 && set.size <= MAX_USER_VALUES).map(([key]) => key);

  for (const p of population) {
    const dropped = isDropped(p);
    const f = facts.get(p.ids[k]!);
    if (f) {
      for (const col of ['browser', 'os', 'device', 'country', 'version'] as const) {
        const v = f[col];
        if (!v) continue;
        const d = dim(col);
        d.cover(dropped);
        d.add(v, `${COLUMN_LABELS[col]} ${v}`, p, dropped);
      }
      for (const [flag, value] of flagsOf(f.properties)) {
        const d = dim(`flag:${flag}`);
        d.cover(dropped);
        d.add(value, `Flag ${flag} = ${value}`, p, dropped);
      }
      if (f.lcp !== null) {
        const d = dim('lcp');
        d.cover(dropped);
        const b = lcpBucket(f.lcp);
        d.add(b, LCP_LABELS[b]!, p, dropped);
      }
      if (f.inp !== null) {
        const d = dim('inp');
        d.cover(dropped);
        const b = inpBucket(f.inp);
        d.add(b, INP_LABELS[b]!, p, dropped);
      }
      if (f.rum) {
        rumCovered++;
        const seen = new Set<string>();
        for (const s of f.slow) {
          if (!s?.name || seen.has(s.name)) continue;
          seen.add(s.name);
          const d = dim(`slow:${s.name}`, true);
          if (!rumDims.includes(d)) rumDims.push(d);
          d.add('yes', `Slow API call ${s.name} (over 1 s)`, p, dropped);
        }
        if (f.errors > 0) {
          const d = dim('error', true);
          if (!rumDims.includes(d)) rumDims.push(d);
          d.add('yes', 'Hit a JavaScript or API error', p, dropped);
        }
        if (f.topError) {
          const msg = f.topError.slice(0, 120);
          const d = dim(`error_message:${msg}`, true);
          if (!rumDims.includes(d)) rumDims.push(d);
          d.add('yes', `Error "${msg}"`, p, dropped);
        }
      }
    }
    const props = userProps.get(p.personId);
    if (props) {
      for (const key of userKeys) {
        const v = props[key];
        if (v === undefined || v === null || typeof v === 'object') continue;
        const d = dim(`user:${key}`);
        d.cover(dropped);
        d.add(String(v), `${key} = ${String(v)}`, p, dropped);
      }
    }
  }
  // Binary dimensions are covered by everyone with RUM data.
  if (rumCovered) {
    const rumDropped = population.filter((p) => {
      const f = facts.get(p.ids[k]!);
      return f?.rum && isDropped(p);
    }).length;
    for (const d of rumDims) {
      d.covered = rumCovered;
      d.coveredDropped = rumDropped;
    }
  }

  const minN = Math.max(5, Math.min(20, Math.ceil(population.length * 0.01)));
  const candidates: Array<Omit<DropFactor, 'examples'> & { exampleList: PersonMatch[] }> = [];
  for (const d of dims.values()) {
    for (const [value, b] of d.values) {
      const nr = d.covered - b.n;
      const dr = d.coveredDropped - b.d;
      if (b.n < minN || nr < minN) continue;
      const rate = b.d / b.n;
      const rest = dr / nr;
      if (rate <= rest) continue;
      const z = twoProportionZ(b.d, b.n, dr, nr);
      if (z < Z_MIN) continue;
      const excess = b.d - b.n * rest;
      if (excess < 1) continue;
      candidates.push({
        dimension: d.name.startsWith('slow:') ? 'slow_request' : d.name.startsWith('error_message:') ? 'error_message' : d.name,
        value: d.binary ? (d.name.includes(':') ? d.name.slice(d.name.indexOf(':') + 1) : 'yes') : value,
        label: b.label,
        reached: b.n,
        dropped: b.d,
        dropRate: rate,
        otherDropRate: rest,
        lift: rest > 0 ? Math.min(99, rate / rest) : 99,
        excessDrops: Math.round(excess * 10) / 10,
        share: Math.min(1, excess / droppedTotal),
        z: Math.round(z * 100) / 100,
        pValue: 1 - normalCdf(z),
        exampleList: b.examples,
      });
    }
  }
  candidates.sort((a, b) => b.excessDrops - a.excessDrops || b.z - a.z || byText(a.dimension, b.dimension) || byText(a.value, b.value));
  const top = candidates.slice(0, MAX_FACTORS);

  // Example people (with the session to replay) for the strongest factors.
  const exampleIds = [...new Set(top.flatMap((c) => c.exampleList.map((p) => p.personId)))];
  const names = await personNames(ctx, exampleIds);
  const sessions = await eventSessions(ctx, [...new Set(top.flatMap((c) => c.exampleList.map((p) => p.ids[k]!)))]);
  const toPerson = (p: PersonMatch): FunnelPerson => {
    const s = sessions.get(p.ids[k]!);
    const nm = names.get(p.personId);
    return {
      personId: p.personId,
      userId: nm?.userId ?? null,
      name: nm?.name ?? null,
      reached: p.level - 1,
      lastTs: p.times[p.level - 1]!,
      sessionId: s?.sessionId ?? null,
      rumSession: s?.sessionId && s.rumAppId ? { id: s.sessionId, appId: s.rumAppId } : null,
    };
  };
  const factors: DropFactor[] = top.map(({ exampleList, ...c }) => ({ ...c, examples: exampleList.map(toPerson) }));

  const first = factors[0];
  const summary = first
    ? `${first.label}: ${pct(first.dropRate)} of these people dropped between "${from}" and "${to}" vs ${pct(first.otherDropRate)} of everyone else ` +
      `(${first.lift.toFixed(1)}×), about ${pct(first.share)} of all ${droppedTotal} drop-offs.`
    : `No attribute stands out: the ${pct(base.dropRate)} drop-off between "${from}" and "${to}" is spread evenly across browsers, countries, versions and performance.`;

  return { ...base, factors, summary, perfCoverage: population.length ? rumCovered / population.length : 0, tookMs: Date.now() - started };
}
