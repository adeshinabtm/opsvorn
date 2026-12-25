// SLOs as code: import OpenSLO v1 (SLO, SLI, AlertPolicy, AlertCondition, DataSource documents) and
// Sloth specs (prometheus/v1 and the PrometheusServiceLevel CRD), export OpenSLO v1. Imports produce
// drafts in the API's create shape; PromQL is translated to Opsvorn metric queries on a best-effort
// basis, with a warning for everything that could not be carried over.
import YAML from 'yaml';
import { formatMetricExpr, tryParseMetricExpression, type MetricQueryNode, type TagFilter } from '../shared/metrics-query';
import {
  defaultAlertPolicies,
  type CalendarUnit,
  type SliceOp,
  type SliQuery,
  type SliSpec,
  type SliType,
  type SloAlertPolicy,
  type WindowType,
} from '../shared/slo';
import { currentKeys } from '../lib/former-name';
import type { SloRow } from './sources';

/** An SLO to create, in the shape POST /slos accepts (the service is matched by name). */
export interface SloDraft {
  name: string;
  description: string;
  sliType: SliType;
  sli: SliSpec;
  monitorIds: string[];
  target: number;
  warningTarget: number | null;
  windowType: WindowType;
  windowDays: number;
  calendarUnit: CalendarUnit | null;
  timezone: string;
  groupBy: string[];
  groupLimit?: number;
  tags: string[];
  team: string | null;
  serviceName: string | null;
  alertPolicies: SloAlertPolicy[];
}

export interface ImportResult {
  format: 'openslo' | 'sloth' | 'unknown';
  drafts: SloDraft[];
  warnings: string[];
  errors: string[];
}

const MAX_DOCS = 500;
const MAX_DRAFTS = 200;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined);
const num = (v: unknown): number | undefined => {
  const x = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof x === 'number' && Number.isFinite(x) ? x : undefined;
};

// ---------------------------------------------------------------- durations

/** "28d" → minutes; units s, m, h, d, w (calendar units M, Q, y are handled by the caller). */
export function durationMinutes(text: string | undefined): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/.exec(text?.trim() ?? '');
  if (!m) return null;
  const mult = { s: 1 / 60, m: 1, h: 60, d: 1440, w: 10080 }[m[2] as 's' | 'm' | 'h' | 'd' | 'w'];
  return Math.round(Number(m[1]) * mult);
}

function minutesDuration(min: number): string {
  if (min % 10080 === 0 && min >= 10080) return `${min / 10080}w`;
  if (min % 1440 === 0) return `${min / 1440}d`;
  if (min % 60 === 0) return `${min / 60}h`;
  return `${min}m`;
}

// ---------------------------------------------------------------- PromQL

export interface PromTranslation {
  query: string | null;
  warnings: string[];
  error?: string;
}

/** Splits on `sep` outside quotes, braces, brackets and parentheses. */
function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      cur += c;
      if (c === '\\' && i + 1 < text.length) cur += text[++i];
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if ('({['.includes(c)) depth++;
    else if (')}]'.includes(c)) depth--;
    if (depth === 0 && c === sep) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out;
}

/** A PromQL regex as a tag filter: literal alternations and `.`/`.*` wildcards only. */
function regexFilter(key: string, re: string): TagFilter | 'all' | null {
  let body = re.trim().replace(/^\^/, '').replace(/\$$/, '');
  if (body === '' || body === '.*') return 'all';
  if (body.startsWith('(') && body.endsWith(')') && !body.slice(1, -1).includes('(')) body = body.slice(1, -1);
  const alts = body.split('|');
  const values: string[] = [];
  let glob = false;
  for (const alt of alts) {
    let v = '';
    for (let i = 0; i < alt.length; i++) {
      const c = alt[i]!;
      const next = alt[i + 1];
      if (c === '\\' && next !== undefined && /[.\-/_:]/.test(next)) {
        v += next;
        i++;
      } else if (c === '.' && (next === '*' || next === '+')) {
        v += next === '*' ? '*' : '?*';
        glob = true;
        i++;
      } else if (c === '.') {
        v += '?';
        glob = true;
      } else if ('[](){}+*?^$|\\'.includes(c)) return null;
      else v += c;
    }
    values.push(v);
  }
  if (!glob) return values.length === 1 ? { type: 'tag', key, value: values[0]! } : { type: 'in', key, values };
  return values.length === 1 ? { type: 'tag', key, value: values[0]! } : { type: 'or', items: values.map((value) => ({ type: 'tag', key, value }) as TagFilter) };
}

function parseMatchers(text: string, warnings: string[]): { metric: string | null; filters: TagFilter[] } | string {
  const filters: TagFilter[] = [];
  let metric: string | null = null;
  for (const raw of splitTop(text, ',')) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*(=~|!~|!=|=)\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)$/.exec(part);
    if (!m) return `could not read the label matcher "${part}"`;
    const [, key, op, quoted] = m as unknown as [string, string, string, string];
    const value = quoted.slice(1, -1).replace(/\\(.)/g, '$1');
    if (key === '__name__') {
      if (op !== '=') return 'only __name__="…" is supported';
      metric = value;
      continue;
    }
    if (op === '=') filters.push(value === '' ? { type: 'not', item: { type: 'tag', key, value: null } } : { type: 'tag', key, value });
    else if (op === '!=') filters.push(value === '' ? { type: 'tag', key, value: null } : { type: 'not', item: { type: 'tag', key, value } });
    else {
      const f = regexFilter(key, quoted.slice(1, -1).replace(/\\\\/g, '\\'));
      if (f === null) {
        warnings.push(`The regex matcher ${key}${op}${quoted} was dropped: only alternations of literal values and . or .* wildcards translate`);
        continue;
      }
      if (f === 'all') {
        if (op === '!~') return `${key}!~${quoted} matches nothing`;
        continue;
      }
      filters.push(op === '=~' ? f : { type: 'not', item: f });
    }
  }
  return { metric, filters };
}

const PROM_AGGS = new Set(['sum', 'avg', 'min', 'max', 'count']);
const PROM_RANGE_FNS = new Set(['rate', 'irate', 'increase']);

/**
 * Translates a PromQL counter query, e.g. `sum(rate(http_requests_total{job="api",code=~"5.."}[5m]))`,
 * to an Opsvorn count query (`sum:http_requests_total{job:api, code:5??}.as_count()`). Prometheus counters
 * arrive in Opsvorn (remote write, scrapes) under the same names, as per-interval counts.
 */
export function promqlToMetric(input: string): PromTranslation {
  const warnings: string[] = [];
  let text = input.replace(/\{\{\s*\.window\s*\}\}/g, '5m').trim();
  const fail = (error: string): PromTranslation => ({ query: null, warnings, error: `${error} (in "${input.trim().slice(0, 200)}")` });
  let by: string[] = [];
  const unwrap = (t: string): string | null => {
    const m = /^([a-z_]+)\s*(?:(by|without)\s*\(([^)]*)\)\s*)?\(([\s\S]*)\)\s*(?:(by|without)\s*\(([^)]*)\))?$/.exec(t);
    if (!m) return null;
    const [, fn, by1, labels1, inner, by2, labels2] = m;
    if (!PROM_AGGS.has(fn!) && !PROM_RANGE_FNS.has(fn!)) return null;
    const mode = by1 ?? by2;
    if (mode) {
      if (mode === 'without') warnings.push('"without (…)" grouping was dropped');
      else by = (labels1 ?? labels2 ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    }
    if (fn !== 'sum' && PROM_AGGS.has(fn!)) warnings.push(`${fn}(…) was read as sum(…): SLI queries count events`);
    return inner!.trim();
  };
  let sawRange = false;
  for (let guard = 0; guard < 4; guard++) {
    const inner = unwrap(text);
    if (inner === null) break;
    if (/^(rate|irate|increase)\s*\(/.test(text)) sawRange = true;
    text = inner;
  }
  const sel = /^([a-zA-Z_:][a-zA-Z0-9_:]*)?\s*(?:\{([\s\S]*)\})?\s*(?:\[\s*[0-9a-z]+\s*\])?$/.exec(text);
  if (!sel || (!sel[1] && sel[2] === undefined)) return fail('Only counter queries such as sum(rate(metric{label="value"}[5m])) translate');
  const parsed = parseMatchers(sel[2] ?? '', warnings);
  if (typeof parsed === 'string') return fail(parsed);
  const metric = sel[1] ?? parsed.metric;
  if (!metric) return fail('The query has no metric name');
  if (!sawRange) warnings.push(`${metric} is read as a counter (count per interval)`);
  if (by.length) warnings.push(`"by (${by.join(', ')})" was dropped: set the SLO's group-by instead`);
  const filter: TagFilter | null = parsed.filters.length === 0 ? null : parsed.filters.length === 1 ? parsed.filters[0]! : { type: 'and', items: parsed.filters };
  const node: MetricQueryNode = { type: 'query', aggregator: 'sum', metric, filter, by: [], rollup: null, as: 'count', fill: null, start: 0, end: 0 };
  const query = formatMetricExpr(node);
  const check = tryParseMetricExpression(query);
  if (!check.ok) return fail(`The translated query is invalid: ${check.error}`);
  return { query, warnings };
}

// ---------------------------------------------------------------- shared helpers

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63) || 'slo';

function labelTags(labels: unknown): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj(labels))) {
    const values = Array.isArray(v) ? v : [v];
    for (const x of values) {
      const s = str(x);
      out.push(s ? `${k}:${s}` : k);
    }
  }
  return out.slice(0, 20);
}

function burnPoliciesFor(page: boolean, ticket: boolean): SloAlertPolicy[] {
  return defaultAlertPolicies().filter((p) => p.kind === 'burn' && ((p.action === 'page' && page) || (p.action === 'ticket' && ticket)));
}

const clampTarget = (t: number) => Math.min(99.999, Math.max(50, Math.round(t * 1000) / 1000));

// ---------------------------------------------------------------- OpenSLO import

interface Docs {
  slos: Obj[];
  slis: Map<string, Obj>;
  policies: Map<string, Obj>;
  conditions: Map<string, Obj>;
  sources: Map<string, Obj>;
}

const docName = (d: Obj) => str(obj(d.metadata).name);

/** A metricSource (inline type/spec, or metricSourceRef to a DataSource) as an SLI query. */
function metricSourceQuery(ms: Obj, docs: Docs, ctx: string, warnings: string[]): SliQuery | { monitors: string[]; mode?: string } | string {
  let type = str(ms.type);
  const spec = obj(ms.spec);
  const ref = str(ms.metricSourceRef);
  if (!type && ref) type = str(obj(docs.sources.get(ref)?.spec).type);
  if (!type) return `${ctx}: the metric source has no type`;
  switch (type.toLowerCase()) {
    // The name before the product was called Opsvorn.
    case 'vigil':
    case 'opsvorn': {
      const source = str(spec.source) ?? 'metrics';
      if (source === 'monitors') return { monitors: arr(spec.monitorIds).map(String), mode: str(spec.mode) };
      if (source !== 'metrics' && source !== 'spans' && source !== 'logs' && source !== 'rum') return `${ctx}: unknown Opsvorn source "${source}"`;
      const q: SliQuery = { source, query: str(spec.query) ?? '' };
      if (spec.entryOnly === true) q.entryOnly = true;
      if (isObj(spec.measure) && str(spec.measure.agg)) q.measure = { agg: str(spec.measure.agg)!, ...(str(spec.measure.field) ? { field: str(spec.measure.field) } : {}) } as SliQuery['measure'];
      return q;
    }
    case 'prometheus':
    case 'thanos':
    case 'cortex':
    case 'mimir':
    case 'victoriametrics': {
      const promql = str(spec.query) ?? str(spec.promql);
      if (!promql) return `${ctx}: the Prometheus source has no query`;
      const t = promqlToMetric(promql);
      warnings.push(...t.warnings.map((w) => `${ctx}: ${w}`));
      if (!t.query) return `${ctx}: ${t.error}`;
      return { source: 'metrics', query: t.query };
    }
    case 'datadog': {
      const q = str(spec.query);
      if (!q) return `${ctx}: the Datadog source has no query`;
      if (!tryParseMetricExpression(q).ok) return `${ctx}: the Datadog query "${q.slice(0, 120)}" is not a metric query Opsvorn can read`;
      return { source: 'metrics', query: q };
    }
    default:
      return `${ctx}: metric sources of type "${type}" are not supported (Opsvorn, Prometheus and Datadog are)`;
  }
}

function sliceMinutes(window: string | undefined, ctx: string, warnings: string[]): 1 | 5 {
  if (!window) return 1;
  const min = durationMinutes(window);
  if (min === 1 || min === 5) return min;
  const pick = min !== null && min >= 3 ? 5 : 1;
  warnings.push(`${ctx}: time slices of ${window} became ${pick} minute${pick === 1 ? '' : 's'}`);
  return pick;
}

const OPS: Record<string, SliceOp> = { lt: '<', lte: '<=', gt: '>', gte: '>=', '<': '<', '<=': '<=', '>': '>', '>=': '>=' };

function openSloWindow(spec: Obj, ctx: string, warnings: string[]): Pick<SloDraft, 'windowType' | 'windowDays' | 'calendarUnit' | 'timezone'> {
  const tw = obj(arr(spec.timeWindow)[0]);
  const duration = str(tw.duration) ?? '30d';
  const rolling = tw.isRolling !== false && !isObj(tw.calendar);
  if (!rolling) {
    const unit: CalendarUnit | null = /^1w$/i.test(duration) ? 'week' : duration === '1M' ? 'month' : /^(1Q|3M)$/.test(duration) ? 'quarter' : null;
    const timezone = str(obj(tw.calendar).timeZone) ?? 'UTC';
    if (unit) return { windowType: 'calendar', windowDays: 30, calendarUnit: unit, timezone };
    warnings.push(`${ctx}: calendar window ${duration} is not supported, using the calendar month`);
    return { windowType: 'calendar', windowDays: 30, calendarUnit: 'month', timezone };
  }
  let min = durationMinutes(duration);
  if (min === null && /^\d+M$/.test(duration)) min = Number(duration.slice(0, -1)) * 30 * 1440;
  const days = min === null ? 30 : Math.ceil(min / 1440);
  if (min === null || days < 1 || days > 90) warnings.push(`${ctx}: rolling window ${duration} became ${Math.min(90, Math.max(1, days))} days (1 to 90 are supported)`);
  return { windowType: 'rolling', windowDays: Math.min(90, Math.max(1, days)), calendarUnit: null, timezone: 'UTC' };
}

function openSloPolicies(spec: Obj, docs: Docs, ctx: string, warnings: string[]): SloAlertPolicy[] {
  const out: SloAlertPolicy[] = [];
  for (const [i, raw] of arr(spec.alertPolicies).entries()) {
    const entry = obj(raw);
    const ref = str(entry.alertPolicyRef);
    const policy = ref ? docs.policies.get(ref) : entry;
    if (!policy) {
      warnings.push(`${ctx}: alert policy "${ref}" was not found`);
      continue;
    }
    const pname = str(obj(policy.metadata).displayName) ?? docName(policy) ?? `policy-${i + 1}`;
    const pspec = obj(policy.spec);
    for (const [j, rawCond] of arr(pspec.conditions).entries()) {
      const c = obj(rawCond);
      const cref = str(c.conditionRef);
      const cond = cref ? docs.conditions.get(cref) : c;
      if (!cond) {
        warnings.push(`${ctx}: alert condition "${cref}" was not found`);
        continue;
      }
      const cspec = obj(cond.spec);
      const condition = obj(cspec.condition);
      if ((str(condition.kind) ?? 'burnrate').toLowerCase() !== 'burnrate') {
        warnings.push(`${ctx}: alert condition kind "${str(condition.kind)}" is not supported`);
        continue;
      }
      const threshold = num(condition.threshold);
      const long = durationMinutes(str(condition.lookbackWindow));
      if (threshold === undefined || !long) {
        warnings.push(`${ctx}: alert condition of ${pname} needs a threshold and a lookbackWindow`);
        continue;
      }
      const after = durationMinutes(str(condition.alertAfter));
      const short = after && after < long ? after : Math.max(1, Math.round(long / 12));
      const severity = (str(cspec.severity) ?? '').toLowerCase();
      const action = /page|crit|high|sev-?1|p1|urgent/.test(severity) ? 'page' : /notif|info/.test(severity) ? 'notify' : 'ticket';
      out.push({
        id: slug(`${pname}${j ? `-${j + 1}` : ''}`).slice(0, 60),
        name: `${pname}: ${threshold}x over ${minutesDuration(long)} and ${minutesDuration(short)}`,
        kind: 'burn',
        longWindowMinutes: Math.min(43_200, long),
        shortWindowMinutes: Math.min(long, short),
        burnRate: threshold,
        action,
        enabled: true,
      });
    }
  }
  const seen = new Set<string>();
  return out
    .map((p) => {
      let id = p.id;
      for (let k = 2; seen.has(id); k++) id = `${p.id}-${k}`;
      seen.add(id);
      return { ...p, id };
    })
    .slice(0, 20);
}

function openSloDrafts(slo: Obj, docs: Docs, warnings: string[], errors: string[]): SloDraft[] {
  const meta = obj(slo.metadata);
  const spec = obj(slo.spec);
  const baseName = str(meta.displayName) ?? str(meta.name) ?? 'Imported SLO';
  const ctx = `SLO "${baseName}"`;
  const annotations = currentKeys(obj(meta.annotations));
  let indicator: Obj | undefined = isObj(spec.indicator) ? spec.indicator : undefined;
  const ref = str(spec.indicatorRef);
  if (!indicator && ref) indicator = docs.slis.get(ref);
  if (!indicator) {
    errors.push(`${ctx}: no indicator (inline or indicatorRef${ref ? ` "${ref}" not found` : ''})`);
    return [];
  }
  const ispec = obj(indicator.spec);
  const method = (str(spec.budgetingMethod) ?? 'Occurrences').toLowerCase();
  const slices = method === 'timeslices' || method === 'ratiotimeslices';
  const window = openSloWindow(spec, ctx, warnings);
  const groupBy = (str(annotations['opsvorn.com/group-by']) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 3);
  const groupLimit = num(annotations['opsvorn.com/group-limit']);
  const tags = labelTags(meta.labels);
  const service = str(spec.service) ?? null;
  if (service && !tags.includes(`service:${service}`)) tags.push(`service:${service}`);
  const team = str(obj(meta.labels).team) ?? null;
  const alertPolicies = openSloPolicies(spec, docs, ctx, warnings);
  const objectives = arr(spec.objectives).map(obj);
  if (!objectives.length) {
    errors.push(`${ctx}: no objectives`);
    return [];
  }
  if (method === 'ratiotimeslices') warnings.push(`${ctx}: RatioTimeslices is evaluated as Occurrences (good / valid events)`);

  const out: SloDraft[] = [];
  for (const [i, o] of objectives.entries()) {
    const octx = objectives.length > 1 ? `${ctx} objective ${i + 1}` : ctx;
    const targetFraction = num(o.target) ?? (num(o.targetPercent) !== undefined ? num(o.targetPercent)! / 100 : undefined);
    if (targetFraction === undefined || targetFraction <= 0 || targetFraction > 1) {
      errors.push(`${octx}: the objective needs a target between 0 and 1 (or targetPercent)`);
      continue;
    }
    const target = clampTarget(targetFraction * 100);
    if (target !== Math.round(targetFraction * 100_000) / 1000) warnings.push(`${octx}: target ${targetFraction * 100}% became ${target}% (50 to 99.999 are supported)`);
    const name = objectives.length > 1 ? `${baseName} — ${str(o.displayName) ?? `objective ${i + 1}`}` : baseName;
    const base: Omit<SloDraft, 'sliType' | 'sli' | 'monitorIds'> = {
      name: name.slice(0, 200),
      description: (str(spec.description) ?? '').slice(0, 2000),
      target,
      warningTarget: num(annotations['opsvorn.com/warning-target']) ?? null,
      ...window,
      groupBy,
      ...(groupLimit ? { groupLimit } : {}),
      tags,
      team,
      serviceName: service,
      alertPolicies,
    };
    if (isObj(ispec.ratioMetric)) {
      const rm = ispec.ratioMetric;
      if (isObj(rm.raw) || str(rm.rawType)) {
        errors.push(`${octx}: precomputed (raw) ratio metrics are not supported; use good or bad with total`);
        continue;
      }
      const goodSrc = isObj(rm.good) ? obj(rm.good.metricSource) : null;
      const badSrc = isObj(rm.bad) ? obj(rm.bad.metricSource) : null;
      const totalSrc = isObj(rm.total) ? obj(rm.total.metricSource) : null;
      if (!totalSrc || (!goodSrc && !badSrc)) {
        errors.push(`${octx}: a ratio metric needs total and good (or bad)`);
        continue;
      }
      const total = metricSourceQuery(totalSrc, docs, octx, warnings);
      const numerator = metricSourceQuery((goodSrc ?? badSrc)!, docs, octx, warnings);
      if (typeof total === 'string' || typeof numerator === 'string') {
        errors.push(typeof total === 'string' ? total : (numerator as string));
        continue;
      }
      if ('monitors' in total) {
        const ids = total.monitors;
        if (!ids.length) {
          errors.push(`${octx}: the monitor source lists no monitors`);
          continue;
        }
        if (slices)
          out.push({
            ...base,
            sliType: 'monitor_slice',
            monitorIds: ids,
            sli: { monitorSlice: { sliceMinutes: sliceMinutes(str(o.timeSliceWindow), octx, warnings), mode: total.mode === 'all' ? 'all' : 'any' } },
          });
        else out.push({ ...base, sliType: 'monitor', monitorIds: ids, sli: {} });
        continue;
      }
      if ('monitors' in numerator) {
        errors.push(`${octx}: good and total must both be queries or both be monitors`);
        continue;
      }
      if (slices && method === 'timeslices') warnings.push(`${octx}: a ratio metric with Timeslices budgeting is evaluated as Occurrences (good / valid events)`);
      out.push({ ...base, sliType: 'ratio', monitorIds: [], sli: { ratio: { mode: goodSrc ? 'good' : 'bad', numerator, total } } });
      continue;
    }
    if (isObj(ispec.thresholdMetric)) {
      const q = metricSourceQuery(obj(ispec.thresholdMetric.metricSource), docs, octx, warnings);
      if (typeof q === 'string') {
        errors.push(q);
        continue;
      }
      if ('monitors' in q) {
        errors.push(`${octx}: monitors cannot be a threshold metric`);
        continue;
      }
      const op = OPS[str(o.op)?.toLowerCase() ?? ''];
      const threshold = num(o.value);
      if (!op || threshold === undefined) {
        errors.push(`${octx}: a threshold metric needs the objective's op (lt, lte, gt, gte) and value`);
        continue;
      }
      if (!slices) warnings.push(`${octx}: a threshold metric with Occurrences budgeting is evaluated per one-minute slice`);
      const tst = num(o.timeSliceTarget);
      if (tst !== undefined && tst < 1) warnings.push(`${octx}: timeSliceTarget ${tst} is ignored: a slice is good when its value meets the threshold`);
      const noData = str(annotations['opsvorn.com/no-data']);
      out.push({
        ...base,
        sliType: 'time_slice',
        monitorIds: [],
        sli: {
          timeSlice: {
            query: q,
            op,
            threshold,
            sliceMinutes: sliceMinutes(str(o.timeSliceWindow), octx, warnings),
            noData: noData === 'good' || noData === 'bad' ? noData : 'skip',
          },
        },
      });
      continue;
    }
    errors.push(`${octx}: the indicator needs a ratioMetric or a thresholdMetric`);
  }
  return out;
}

// ---------------------------------------------------------------- Sloth import

function slothDrafts(spec: Obj, warnings: string[], errors: string[]): SloDraft[] {
  const service = str(spec.service) ?? null;
  const serviceTags = labelTags(spec.labels);
  const out: SloDraft[] = [];
  for (const raw of arr(spec.slos)) {
    const s = obj(raw);
    const sname = str(s.name) ?? 'slo';
    const name = service ? `${service} ${sname}` : sname;
    const ctx = `SLO "${name}"`;
    const objective = num(s.objective);
    if (objective === undefined || objective <= 0 || objective >= 100) {
      errors.push(`${ctx}: objective must be a percentage such as 99.9`);
      continue;
    }
    const sli = obj(s.sli);
    if (isObj(sli.raw)) {
      errors.push(`${ctx}: raw error-ratio queries cannot be translated; use events (error_query and total_query)`);
      continue;
    }
    if (isObj(sli.plugin)) {
      errors.push(`${ctx}: SLI plugins (${str(obj(sli.plugin).id) ?? 'unknown'}) are not supported`);
      continue;
    }
    const events = obj(sli.events);
    const errQ = str(events.error_query ?? events.errorQuery);
    const totQ = str(events.total_query ?? events.totalQuery);
    if (!errQ || !totQ) {
      errors.push(`${ctx}: sli.events needs error_query and total_query`);
      continue;
    }
    const e = promqlToMetric(errQ);
    const t = promqlToMetric(totQ);
    warnings.push(...[...e.warnings, ...t.warnings].map((w) => `${ctx}: ${w}`));
    if (!e.query || !t.query) {
      errors.push(`${ctx}: ${e.error ?? t.error}`);
      continue;
    }
    const target = clampTarget(objective);
    if (target !== objective) warnings.push(`${ctx}: objective ${objective}% became ${target}%`);
    const alerting = obj(s.alerting);
    const page = obj(alerting.page_alert ?? alerting.pageAlert).disable !== true;
    const ticket = obj(alerting.ticket_alert ?? alerting.ticketAlert).disable !== true;
    const tags = [...serviceTags, ...labelTags(s.labels)];
    if (service && !tags.includes(`service:${service}`)) tags.push(`service:${service}`);
    out.push({
      name: name.slice(0, 200),
      description: (str(s.description) ?? '').slice(0, 2000),
      sliType: 'ratio',
      sli: { ratio: { mode: 'bad', numerator: { source: 'metrics', query: e.query }, total: { source: 'metrics', query: t.query } } },
      monitorIds: [],
      target,
      warningTarget: null,
      windowType: 'rolling',
      windowDays: 30,
      calendarUnit: null,
      timezone: 'UTC',
      groupBy: [],
      tags: [...new Set(tags)].slice(0, 20),
      team: str(obj(spec.labels).owner) ?? str(obj(spec.labels).team) ?? null,
      serviceName: service,
      alertPolicies: burnPoliciesFor(page, ticket),
    });
  }
  return out;
}

// ---------------------------------------------------------------- entry point

/** Parses OpenSLO and Sloth YAML or JSON (several documents allowed) into SLO drafts. */
export function parseSloImport(text: string): ImportResult {
  const result: ImportResult = { format: 'unknown', drafts: [], warnings: [], errors: [] };
  let parsed: unknown[];
  try {
    const docs = YAML.parseAllDocuments(text);
    const list = Array.isArray(docs) ? docs : [docs];
    const bad = list.find((d) => d.errors.length);
    if (bad) {
      result.errors.push(`Invalid YAML: ${bad.errors[0]!.message.split('\n')[0]}`);
      return result;
    }
    parsed = list.map((d) => d.toJS({ maxAliasCount: 100 })).flatMap((d) => (Array.isArray(d) ? d : [d]));
  } catch (err) {
    result.errors.push(`Invalid YAML: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    return result;
  }
  const docs = parsed.filter(isObj).slice(0, MAX_DOCS);
  const open: Docs = { slos: [], slis: new Map(), policies: new Map(), conditions: new Map(), sources: new Map() };
  const sloth: Obj[] = [];
  for (const d of docs) {
    const api = str(d.apiVersion) ?? '';
    const kind = str(d.kind) ?? '';
    if (str(d.version) === 'prometheus/v1') sloth.push(d);
    else if (api.startsWith('sloth.slok.dev') && kind === 'PrometheusServiceLevel') sloth.push(obj(d.spec));
    else if (api.startsWith('openslo/')) {
      if (api !== 'openslo/v1') result.warnings.push(`${api} documents are read as openslo/v1`);
      const name = docName(d) ?? '';
      if (kind === 'SLO') open.slos.push(d);
      else if (kind === 'SLI') open.slis.set(name, d);
      else if (kind === 'AlertPolicy') open.policies.set(name, d);
      else if (kind === 'AlertCondition') open.conditions.set(name, d);
      else if (kind === 'DataSource') open.sources.set(name, d);
      else if (kind !== 'Service' && kind !== 'AlertNotificationTarget') result.warnings.push(`OpenSLO kind "${kind}" is ignored`);
    } else result.warnings.push(`A document that is neither OpenSLO nor Sloth was ignored${str(d.kind) ? ` (kind ${str(d.kind)})` : ''}`);
  }
  for (const s of open.slos) result.drafts.push(...openSloDrafts(s, open, result.warnings, result.errors));
  for (const s of sloth) result.drafts.push(...slothDrafts(s, result.warnings, result.errors));
  result.format = sloth.length && !open.slos.length ? 'sloth' : open.slos.length ? 'openslo' : 'unknown';
  if (!result.drafts.length && !result.errors.length) result.errors.push('No SLOs found: expected OpenSLO v1 (kind: SLO) or Sloth (version: prometheus/v1) documents');
  if (result.drafts.length > MAX_DRAFTS) {
    result.errors.push(`Too many SLOs (${result.drafts.length}); import at most ${MAX_DRAFTS} at a time`);
    result.drafts = result.drafts.slice(0, MAX_DRAFTS);
  }
  result.warnings = [...new Set(result.warnings)].slice(0, 100);
  return result;
}

// ---------------------------------------------------------------- OpenSLO export

function sourceSpec(q: SliQuery): Obj {
  return {
    type: 'Opsvorn',
    spec: {
      source: q.source,
      query: q.query,
      ...(q.entryOnly ? { entryOnly: true } : {}),
      ...(q.measure ? { measure: { agg: q.measure.agg, ...(q.measure.field ? { field: q.measure.field } : {}) } } : {}),
    },
  };
}

const OP_NAMES: Record<SliceOp, string> = { '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' };

/** One SLO as an OpenSLO v1 document (inline indicator and alert policies). */
export function openSloDocument(slo: SloRow, serviceName: string | null): Obj {
  const name = slug(slo.name);
  const labels: Record<string, string> = {};
  for (const t of slo.tags) {
    const i = t.indexOf(':');
    const k = (i > 0 ? t.slice(0, i) : t).replace(/[^a-zA-Z0-9_.-]/g, '_');
    if (k && !(k in labels)) labels[k] = i > 0 ? t.slice(i + 1) : '';
  }
  if (slo.team) labels.team = slo.team;
  const annotations: Record<string, string> = {};
  if (slo.groupBy.length) {
    annotations['opsvorn.com/group-by'] = slo.groupBy.join(',');
    annotations['opsvorn.com/group-limit'] = String(slo.groupLimit);
  }
  if (slo.warningTarget !== null) annotations['opsvorn.com/warning-target'] = String(slo.warningTarget);
  if (slo.sliType === 'time_slice' && slo.sli.timeSlice) annotations['opsvorn.com/no-data'] = slo.sli.timeSlice.noData;

  let indicatorSpec: Obj;
  const objective: Obj = { displayName: slo.name, target: Math.round(slo.target * 1000) / 100_000 };
  let method = 'Occurrences';
  if (slo.sliType === 'ratio' && slo.sli.ratio) {
    const r = slo.sli.ratio;
    indicatorSpec = { ratioMetric: { counter: true, [r.mode === 'bad' ? 'bad' : 'good']: { metricSource: sourceSpec(r.numerator) }, total: { metricSource: sourceSpec(r.total) } } };
  } else if (slo.sliType === 'time_slice' && slo.sli.timeSlice) {
    const t = slo.sli.timeSlice;
    indicatorSpec = { thresholdMetric: { metricSource: sourceSpec(t.query) } };
    method = 'Timeslices';
    Object.assign(objective, { op: OP_NAMES[t.op], value: t.threshold, timeSliceTarget: 1, timeSliceWindow: `${t.sliceMinutes}m` });
  } else {
    const monitorSlice = slo.sliType === 'monitor_slice' ? slo.sli.monitorSlice : undefined;
    const monitors = { type: 'Opsvorn', spec: { source: 'monitors', monitorIds: slo.monitorIds, ...(monitorSlice ? { mode: monitorSlice.mode } : {}) } };
    indicatorSpec = {
      ratioMetric: { counter: true, good: { metricSource: { type: 'Opsvorn', spec: { ...monitors.spec, outcome: 'up' } } }, total: { metricSource: monitors } },
    };
    if (monitorSlice) {
      method = 'Timeslices';
      Object.assign(objective, { timeSliceTarget: 1, timeSliceWindow: `${monitorSlice.sliceMinutes}m` });
    }
  }
  const timeWindow =
    slo.windowType === 'calendar'
      ? {
          duration: slo.calendarUnit === 'week' ? '1w' : slo.calendarUnit === 'quarter' ? '1Q' : '1M',
          isRolling: false,
          calendar: { startTime: '2020-01-01 00:00:00', timeZone: slo.timezone || 'UTC' },
        }
      : { duration: `${slo.windowDays}d`, isRolling: true };
  const policies = (slo.alertPolicies.length ? slo.alertPolicies : slo.burnAlert ? defaultAlertPolicies().slice(0, 1) : []).filter((p) => p.kind === 'burn' && p.enabled);
  return {
    apiVersion: 'openslo/v1',
    kind: 'SLO',
    metadata: {
      name,
      displayName: slo.name,
      ...(Object.keys(labels).length ? { labels } : {}),
      ...(Object.keys(annotations).length ? { annotations } : {}),
    },
    spec: {
      ...(slo.description ? { description: slo.description } : {}),
      service: serviceName ?? 'opsvorn',
      indicator: { metadata: { name: `${name}-sli`.slice(0, 63) }, spec: indicatorSpec },
      timeWindow: [timeWindow],
      budgetingMethod: method,
      objectives: [objective],
      ...(policies.length
        ? {
            alertPolicies: policies.map((p) => ({
              kind: 'AlertPolicy',
              metadata: { name: slug(p.id) },
              spec: {
                description: p.name,
                alertWhenBreaching: true,
                alertWhenResolved: true,
                alertWhenNoData: false,
                conditions: [
                  {
                    kind: 'AlertCondition',
                    metadata: { name: `${slug(p.id)}-condition`.slice(0, 63) },
                    spec: {
                      severity: p.action,
                      condition: {
                        kind: 'burnrate',
                        op: 'gte',
                        threshold: p.burnRate ?? 1,
                        lookbackWindow: minutesDuration(p.longWindowMinutes ?? 60),
                        alertAfter: minutesDuration(p.shortWindowMinutes ?? 5),
                      },
                    },
                  },
                ],
                notificationTargets: [],
              },
            })),
          }
        : {}),
    },
  };
}

/** SLOs as an OpenSLO v1 YAML stream. */
export function exportOpenSlo(list: { slo: SloRow; serviceName: string | null }[]): string {
  return list.map(({ slo, serviceName }) => YAML.stringify(openSloDocument(slo, serviceName), { lineWidth: 0 })).join('---\n');
}

