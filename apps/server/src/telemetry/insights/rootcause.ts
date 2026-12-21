// Root cause analysis for insights: what distinguishes the anomalous requests (or logs) from normal
// ones (a BubbleUp-style comparison of dimension values), which downstream dependency failed inside
// the anomalous traces, how insights chain into stories along the service graph, and which changes
// happened shortly before a story started.
import { sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { apmDeps, apmStats as statsTable, errorIssues, logs, spans } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { formatSearchTerm, searchFields, tryParseSearch } from '../../shared/search';
import type { ChangeEvent, DimensionDiff, DimensionValue, InsightCauses, InsightChange, InsightKind } from '../../shared/insights';
import { logTemplate } from '../logs/fingerprint';
import { spanWhere } from '../traces/spans';
import { SERVICE_ROLLUP } from '../traces/store';
import { round } from './baseline';
import type { LogSet, RcaSpec, SpanSet } from './detectors';
import { eventsInRange } from './events';

const MINUTE = 60_000;

/** Spans or logs analyzed per side (the newest when more match). */
export const RCA_SAMPLE = 3000;
/** A dimension value is reported when it is at least this share of either side… */
export const MIN_SHARE = 20;
/** …and its share differs by at least this many percentage points. */
export const MIN_DIFF = 10;
/** Discovered attributes with more distinct values than this are skipped. */
const MAX_CARDINALITY = 25;
/** Discovered attributes must be present on at least this share of the records. */
const MIN_PRESENCE = 0.3;
/** How much later than its caller's a callee's anomaly may start and still explain it (noisy starts). */
const CALLEE_LAG = 10 * MINUTE;
const MAX_VALUE_LENGTH = 120;
const NOISY_KEY = /(stack|statement|query|sql|message|url\.full|\btoken|secret|password|uuid|trace|span_?id|(^|[._])id$|_ids?$)/i;

type Rec = Record<string, string>;

export interface FieldSpec {
  label: string;
  /** Search field selecting a value (formatSearchTerm(query, value)); none when not searchable. */
  query?: string;
  /** Found in attributes: skipped unless low-cardinality and common. */
  discovered?: boolean;
}

const clip = (v: string) => (v.length > MAX_VALUE_LENGTH ? `${v.slice(0, MAX_VALUE_LENGTH - 1)}…` : v);

function scalar(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v === '' ? null : clip(v);
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return null;
}

function parseJson(text: string | null): Record<string, unknown> {
  if (!text) return {};
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Flat "a.b" keys for nested attribute objects (one level of nesting is common in OTel payloads). */
function flatten(obj: Record<string, unknown>, prefix = '', out: Record<string, unknown> = {}, depth = 0): Record<string, unknown> {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v) && depth < 2) flatten(v as Record<string, unknown>, key, out, depth + 1);
    else out[key] = v;
  }
  return out;
}

function addAttributes(rec: Rec, specs: Map<string, FieldSpec>, attrs: Record<string, unknown>, prefix = '@') {
  for (const [key, raw] of Object.entries(flatten(attrs))) {
    if (NOISY_KEY.test(key)) continue;
    const v = scalar(raw);
    if (v === null) continue;
    const field = `${prefix}${key}`;
    if (rec[field] !== undefined) continue;
    rec[field] = v;
    if (!specs.has(field)) specs.set(field, { label: key, query: field, discovered: true });
  }
}

/**
 * Compares how often each dimension value occurs in the selection and in the baseline. Returns the
 * dimensions with an over-represented value (share ≥ MIN_SHARE on one side and ≥ MIN_DIFF points
 * more in the selection), most distinctive first. Without a baseline, the selection's common values.
 */
export function bubbleUp(
  selection: Rec[],
  baseline: Rec[],
  specs: Map<string, FieldSpec>,
  opts: { skip?: Set<string>; maxFields?: number; maxValues?: number } = {},
): DimensionDiff[] {
  const out: DimensionDiff[] = [];
  if (!selection.length) return out;
  for (const [field, spec] of specs) {
    if (opts.skip?.has(field)) continue;
    const sc = new Map<string, number>();
    const bc = new Map<string, number>();
    let sPresent = 0;
    let bPresent = 0;
    for (const r of selection) {
      const v = r[field];
      if (v === undefined) continue;
      sPresent++;
      sc.set(v, (sc.get(v) ?? 0) + 1);
    }
    for (const r of baseline) {
      const v = r[field];
      if (v === undefined) continue;
      bPresent++;
      bc.set(v, (bc.get(v) ?? 0) + 1);
    }
    if (!sPresent && !bPresent) continue;
    if (spec.discovered) {
      const distinct = new Set([...sc.keys(), ...bc.keys()]).size;
      if (distinct > MAX_CARDINALITY) continue;
      if (sPresent / selection.length < MIN_PRESENCE && (!baseline.length || bPresent / baseline.length < MIN_PRESENCE)) continue;
    }
    const values: DimensionValue[] = [];
    for (const value of new Set([...sc.keys(), ...bc.keys()])) {
      const s = sc.get(value) ?? 0;
      const b = bc.get(value) ?? 0;
      const sp = (s / selection.length) * 100;
      const bp = baseline.length ? (b / baseline.length) * 100 : 0;
      const diff = sp - bp;
      if (Math.max(sp, bp) < MIN_SHARE || Math.abs(diff) < MIN_DIFF) continue;
      values.push({
        value,
        selection: s,
        selectionPct: round(sp, 1),
        baseline: b,
        baselinePct: round(bp, 1),
        diff: round(diff, 1),
        ...(spec.query ? { query: formatSearchTerm(spec.query, value) } : {}),
      });
    }
    const score = values.reduce((m, v) => Math.max(m, v.diff), 0);
    if (score < MIN_DIFF) continue;
    values.sort((a, b) => b.diff - a.diff);
    out.push({ field, label: spec.label, score, values: values.slice(0, opts.maxValues ?? 5) });
  }
  // Known dimensions win ties over discovered attributes.
  out.sort((a, b) => b.score - a.score || Number(!!specs.get(a.field)?.discovered) - Number(!!specs.get(b.field)?.discovered) || a.field.localeCompare(b.field));
  // A discovered attribute that splits the records exactly like a dimension listed before it (http.route
  // and url.path next to Endpoint) says nothing new: it is folded into that dimension as an alias.
  // Built-in dimensions are never folded, so a canary host still shows next to its version.
  const kept: DimensionDiff[] = [];
  for (const d of out) {
    const same = specs.get(d.field)?.discovered ? kept.find((k) => sameSplit(k.field, d.field, [selection, baseline])) : undefined;
    if (same) same.aliases = [...(same.aliases ?? []), d.label];
    else kept.push(d);
  }
  return kept.slice(0, opts.maxFields ?? 10);
}

/** True when two fields split the records identically: a one-to-one mapping between their values (absence included). */
function sameSplit(a: string, b: string, sets: Rec[][]): boolean {
  const ab = new Map<string | undefined, string | undefined>();
  const ba = new Map<string | undefined, string | undefined>();
  let both = 0;
  for (const recs of sets)
    for (const r of recs) {
      const va = r[a];
      const vb = r[b];
      if ((ab.has(va) && ab.get(va) !== vb) || (ba.has(vb) && ba.get(vb) !== va)) return false;
      ab.set(va, vb);
      ba.set(vb, va);
      if (va !== undefined && vb !== undefined) both++;
    }
  return both > 0;
}

// ------------------------------------------------------------------------------------------ spans

const SPAN_FIELDS: Array<[string, FieldSpec]> = [
  ['version', { label: 'Version', query: 'version' }],
  ['host', { label: 'Host', query: 'host' }],
  ['resource_name', { label: 'Endpoint', query: 'resource_name' }],
  ['http.status_code', { label: 'HTTP status', query: 'http.status_code' }],
  ['error.type', { label: 'Error type' }],
  ['status', { label: 'Status', query: 'status' }],
];

/** Search fields of a query, mapped to the dimension keys they constrain. */
export function constrainedFields(query: string): Set<string> {
  const parsed = tryParseSearch(query || '*');
  const out = new Set<string>();
  if (parsed.error) return out;
  for (const raw of searchFields(parsed.node)) {
    const f = raw.toLowerCase();
    if (f === 'resource' || f === 'resource_name') out.add('resource_name');
    else if (f === 'http.status_code' || f === '@http.status_code' || f === '@http.response.status_code') {
      out.add('http.status_code');
      out.add('@http.response.status_code');
    } else if (['version', 'host', 'status', 'service', 'env'].includes(f)) out.add(f);
    else if (f === 'error_fingerprint' || f === '@error.fingerprint' || f === 'error.fingerprint') out.add('error.type');
    else out.add(raw.startsWith('@') ? raw : `@${raw}`);
  }
  return out;
}

export interface SpanSample {
  /** Matching spans (capped at 100 000). */
  count: number;
  records: Rec[];
  /** trace id, span id of the analyzed spans. */
  ids: Array<[string, string]>;
}

/** The newest spans matching a set, flattened into dimension records. */
export async function sampleSpans(ctx: Ctx, set: Pick<SpanSet, 'query' | 'from' | 'to' | 'entryOnly'>, specs: Map<string, FieldSpec>, limit = RCA_SAMPLE): Promise<SpanSample> {
  const where = spanWhere({ query: set.query, from: set.from, to: set.to, entryOnly: set.entryOnly });
  const [list, counted] = await Promise.all([
    ctx.db.execute(sql`
      select ${spans.traceId} as trace_id, ${spans.spanId} as span_id, ${spans.version} as version, ${spans.host} as host, ${spans.resource} as resource,
        ${spans.httpStatus} as http_status, ${spans.status} as status, ${spans.attributes}::text as attributes, ${spans.resourceAttributes}::text as resource_attributes,
        ${errorIssues.errorType} as error_type
      from ${spans} left join ${errorIssues} on ${errorIssues.fingerprint} = ${spans.errorFingerprint}
      where ${where}
      order by ${spans.startTime} desc limit ${limit}`),
    ctx.db.execute(sql`select count(*)::int as n from (select 1 from ${spans} where ${where} limit 100000) x`),
  ]);
  const raw = rows<{
    trace_id: string;
    span_id: string;
    version: string | null;
    host: string | null;
    resource: string;
    http_status: number | null;
    status: string;
    attributes: string | null;
    resource_attributes: string | null;
    error_type: string | null;
  }>(list);
  const records: Rec[] = [];
  const ids: Array<[string, string]> = [];
  for (const r of raw) {
    const rec: Rec = {};
    if (r.version) rec.version = clip(r.version);
    if (r.host) rec.host = clip(r.host);
    if (r.resource) rec.resource_name = clip(r.resource);
    if (r.http_status !== null && r.http_status !== undefined) rec['http.status_code'] = String(r.http_status);
    rec.status = r.status;
    const attrs = parseJson(r.attributes);
    const errorType = r.error_type ?? scalar(attrs['error.type']) ?? scalar(attrs['exception.type']);
    if (errorType) rec['error.type'] = clip(errorType);
    addAttributes(rec, specs, attrs);
    addAttributes(rec, specs, parseJson(r.resource_attributes));
    records.push(rec);
    ids.push([r.trace_id, r.span_id]);
  }
  return { count: Number(rows<{ n: number }>(counted)[0]?.n ?? 0), records, ids };
}

export function spanSpecs(): Map<string, FieldSpec> {
  return new Map(SPAN_FIELDS.map(([k, v]) => [k, { ...v }]));
}

// The attribute duplicates of first-class fields.
const DUPLICATE_ATTRS = ['@http.response.status_code', '@http.status_code', '@service.name', '@service.version', '@deployment.environment', '@host.name', '@error.type', '@exception.type'];

export interface SpanAnalysis {
  dimensions: DimensionDiff[];
  selection: SpanSample;
  baseline: SpanSample;
  baselineSet: SpanSet | null;
}

/** Dimension analysis of a span selection against the first baseline with enough spans. */
export async function analyzeSpanSets(ctx: Ctx, selection: SpanSet, baselines: SpanSet[], opts: { minBaseline?: number } = {}): Promise<SpanAnalysis> {
  const specs = spanSpecs();
  const sel = await sampleSpans(ctx, selection, specs);
  let base: SpanSample = { count: 0, records: [], ids: [] };
  let baselineSet: SpanSet | null = null;
  for (const [i, b] of baselines.entries()) {
    if (b.to <= b.from) continue;
    const sample = await sampleSpans(ctx, b, specs);
    const last = i === baselines.length - 1;
    if (sample.records.length >= (opts.minBaseline ?? 30) || (last && sample.records.length > 0)) {
      base = sample;
      baselineSet = b;
      break;
    }
  }
  // Fields the selection query constrains differ by construction.
  const skip = constrainedFields(selection.query);
  for (const f of DUPLICATE_ATTRS) skip.add(f);
  return { dimensions: bubbleUp(sel.records, base.records, specs, { skip }), selection: sel, baseline: base, baselineSet };
}

/** Failing dependencies inside the selected spans' traces (descendants of the selected spans). */
export async function downstreamFailures(
  ctx: Ctx,
  service: string,
  ids: Array<[string, string]>,
  window: { from: number; to: number },
): Promise<{ downstream: InsightCauses['downstream']; paths: Map<string, string[]> }> {
  const byTrace = new Map<string, Set<string>>();
  for (const [t, s] of ids) {
    if (byTrace.size >= 300 && !byTrace.has(t)) continue;
    const set = byTrace.get(t) ?? new Set<string>();
    set.add(s);
    byTrace.set(t, set);
  }
  if (!byTrace.size) return { downstream: [], paths: new Map() };
  const traceIds = [...byTrace.keys()];
  const all = rows<{ trace_id: string; span_id: string; parent_span_id: string | null; service: string; peer_service: string | null; status: string; kind: string }>(
    await ctx.db.execute(sql`
      select ${spans.traceId} as trace_id, ${spans.spanId} as span_id, ${spans.parentSpanId} as parent_span_id, ${spans.service} as service,
        ${spans.peerService} as peer_service, ${spans.status} as status, ${spans.kind} as kind
      from ${spans}
      where ${spans.traceId} in (${sql.join(traceIds.map((t) => sql`${t}`), sql`, `)})
        and ${spans.startTime} >= ${new Date(window.from - 5 * MINUTE).toISOString()}::timestamptz and ${spans.startTime} < ${new Date(window.to + 5 * MINUTE).toISOString()}::timestamptz
      limit 50000`),
  );
  const children = new Map<string, typeof all>();
  for (const s of all) {
    if (!s.parent_span_id) continue;
    const k = `${s.trace_id}:${s.parent_span_id}`;
    const list = children.get(k) ?? [];
    list.push(s);
    children.set(k, list);
  }
  const perPeer = new Map<string, { traces: Set<string>; depth: number; path: string[] }>();
  for (const [traceId, roots] of byTrace) {
    const queue: Array<{ id: string; depth: number; path: string[] }> = [...roots].map((id) => ({ id, depth: 0, path: [service] }));
    const seen = new Set<string>();
    while (queue.length) {
      const cur = queue.shift()!;
      if (seen.has(cur.id) || cur.depth > 30) continue;
      seen.add(cur.id);
      for (const c of children.get(`${traceId}:${cur.id}`) ?? []) {
        const path = c.service !== cur.path[cur.path.length - 1] ? [...cur.path, c.service] : cur.path;
        if (c.status === 'error') {
          // A failed outgoing call is named after the instrumented service that served it (its child
          // span), so "payments" is not reported again as the client's peer "payments.v1.Payments".
          const outgoing = c.kind === 'client' || c.kind === 'producer';
          const callee = outgoing ? (children.get(`${traceId}:${c.span_id}`) ?? []).find((x) => x.service !== c.service)?.service : undefined;
          const peer = outgoing && (callee || c.peer_service) ? (callee ?? c.peer_service) : c.service !== service ? c.service : null;
          if (peer && peer !== service) {
            const p = perPeer.get(peer) ?? { traces: new Set<string>(), depth: 0, path: [] };
            p.traces.add(traceId);
            if (cur.depth + 1 >= p.depth) {
              p.depth = cur.depth + 1;
              p.path = peer === path[path.length - 1] ? path : [...path, peer];
            }
            perPeer.set(peer, p);
          }
        }
        queue.push({ id: c.span_id, depth: cur.depth + 1, path });
      }
    }
  }
  const total = byTrace.size;
  const list = [...perPeer.entries()]
    .map(([peer, p]) => ({ peer, count: p.traces.size, pct: round((p.traces.size / total) * 100, 1), depth: p.depth }))
    .sort((a, b) => b.pct - a.pct || b.depth - a.depth)
    .slice(0, 8);
  const paths = new Map([...perPeer.entries()].map(([peer, p]) => [peer, p.path]));
  // Deepest first among the common ones (the dependency that actually failed).
  list.sort((a, b) => (a.pct >= 50 && b.pct >= 50 ? b.depth - a.depth : 0) || b.pct - a.pct);
  return { downstream: list.map(({ peer, count, pct }) => ({ peer, count, pct })), paths };
}

// ------------------------------------------------------------------------------------------ logs

const LOG_FIELDS: Array<[string, FieldSpec]> = [
  ['host', { label: 'Host', query: 'host' }],
  ['source', { label: 'Source', query: 'source' }],
  ['status', { label: 'Status', query: 'status' }],
  ['pattern', { label: 'Pattern' }],
];

async function sampleLogs(ctx: Ctx, set: LogSet, specs: Map<string, FieldSpec>): Promise<{ count: number; records: Rec[] }> {
  const where = sql`${logs.service} = ${set.service} and ${logs.ts} >= ${new Date(set.from).toISOString()}::timestamptz and ${logs.ts} < ${new Date(set.to).toISOString()}::timestamptz
    ${set.env ? sql`and ${logs.env} = ${set.env}` : sql``}
    ${set.statuses?.length ? sql`and ${logs.status} in (${sql.join(set.statuses.map((s) => sql`${s}`), sql`, `)})` : sql``}
    ${set.fingerprint ? sql`and ${logs.fingerprint} = ${set.fingerprint}` : sql``}`;
  const [list, counted] = await Promise.all([
    ctx.db.execute(sql`
      select ${logs.host} as host, ${logs.source} as source, ${logs.status} as status, left(${logs.message}, 1000) as message,
        ${logs.attributes}::text as attributes, ${logs.tags}::text as tags
      from ${logs} where ${where} order by ${logs.ts} desc limit ${RCA_SAMPLE}`),
    ctx.db.execute(sql`select count(*)::int as n from (select 1 from ${logs} where ${where} limit 100000) x`),
  ]);
  const records: Rec[] = [];
  for (const r of rows<{ host: string | null; source: string | null; status: string; message: string; attributes: string | null; tags: string | null }>(list)) {
    const rec: Rec = { status: r.status, pattern: clip(logTemplate(r.message)) };
    if (r.host) rec.host = clip(r.host);
    if (r.source) rec.source = clip(r.source);
    addAttributes(rec, specs, parseJson(r.attributes));
    for (const [k, v] of Object.entries(parseJson(r.tags))) {
      const value = scalar(v);
      if (value === null || NOISY_KEY.test(k) || k === 'service' || k === 'env' || k === 'host' || k === 'source') continue;
      rec[k] = value;
      if (!specs.has(k)) specs.set(k, { label: k, query: k, discovered: true });
    }
    records.push(rec);
  }
  return { count: Number(rows<{ n: number }>(counted)[0]?.n ?? 0), records };
}

export async function analyzeLogSets(ctx: Ctx, selection: LogSet, baselines: LogSet[]): Promise<{ dimensions: DimensionDiff[]; count: number; baseline: LogSet | null; baselineCount: number }> {
  const specs = new Map(LOG_FIELDS.map(([k, v]) => [k, { ...v }]));
  const sel = await sampleLogs(ctx, selection, specs);
  let base: { count: number; records: Rec[] } = { count: 0, records: [] };
  let chosen: LogSet | null = null;
  for (const [i, b] of baselines.entries()) {
    if (b.to <= b.from) continue;
    const sample = await sampleLogs(ctx, b, specs);
    if (sample.records.length >= 30 || (i === baselines.length - 1 && sample.records.length)) {
      base = sample;
      chosen = b;
      break;
    }
  }
  const skip = new Set<string>();
  if (selection.statuses?.length === 1 || (selection.statuses && chosen?.statuses && selection.statuses.join() === chosen.statuses.join())) skip.add('status');
  if (selection.fingerprint) skip.add('pattern');
  return { dimensions: bubbleUp(sel.records, base.records, specs, { skip }), count: sel.count, baseline: chosen, baselineCount: base.count };
}

// ------------------------------------------------------------------------------------------ stats (throughput)

/** Share of requests per endpoint and version, selection window vs baseline window. */
export async function analyzeStats(ctx: Ctx, spec: Extract<RcaSpec, { type: 'stats' }>): Promise<DimensionDiff[]> {
  const out: DimensionDiff[] = [];
  for (const [column, field, label] of [
    [statsTable.resource, 'resource_name', 'Endpoint'],
    [statsTable.version, 'version', 'Version'],
  ] as const) {
    const list = rows<{ v: string; sel: number; base: number }>(
      await ctx.db.execute(sql`
        select ${column} as v,
          sum(case when ${statsTable.ts} >= ${new Date(spec.from).toISOString()}::timestamptz then ${statsTable.hits} else 0 end)::float8 as sel,
          sum(case when ${statsTable.ts} < ${new Date(spec.baselineTo).toISOString()}::timestamptz then ${statsTable.hits} else 0 end)::float8 as base
        from ${statsTable}
        where ${statsTable.res} = 60 and ${statsTable.service} = ${spec.service} and ${statsTable.env} = ${spec.env}
          and ${field === 'resource_name' ? sql`${statsTable.resource} <> ${SERVICE_ROLLUP}` : sql`${statsTable.resource} = ${SERVICE_ROLLUP}`}
          and ((${statsTable.ts} >= ${new Date(spec.from).toISOString()}::timestamptz and ${statsTable.ts} < ${new Date(spec.to).toISOString()}::timestamptz)
            or (${statsTable.ts} >= ${new Date(spec.baselineFrom).toISOString()}::timestamptz and ${statsTable.ts} < ${new Date(spec.baselineTo).toISOString()}::timestamptz))
        group by 1`),
    );
    const selTotal = list.reduce((a, r) => a + Number(r.sel), 0);
    const baseTotal = list.reduce((a, r) => a + Number(r.base), 0);
    if (!selTotal && !baseTotal) continue;
    const selMin = Math.max(1, (spec.to - spec.from) / MINUTE);
    const baseMin = Math.max(1, (spec.baselineTo - spec.baselineFrom) / MINUTE);
    const values: DimensionValue[] = list
      .map((r) => {
        const sp = selTotal ? (Number(r.sel) / selTotal) * 100 : 0;
        const bp = baseTotal ? (Number(r.base) / baseTotal) * 100 : 0;
        return {
          value: r.v || '(none)',
          // Per-minute rates, so the two windows compare despite different lengths.
          selection: round(Number(r.sel) / selMin, 2),
          selectionPct: round(sp, 1),
          baseline: round(Number(r.base) / baseMin, 2),
          baselinePct: round(bp, 1),
          diff: round(sp - bp, 1),
          ...(r.v ? { query: formatSearchTerm(field, r.v) } : {}),
        };
      })
      .filter((v) => Math.max(v.selectionPct, v.baselinePct) >= MIN_SHARE / 2 && Math.abs(v.diff) >= MIN_DIFF / 2)
      .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))
      .slice(0, 5);
    if (values.length) out.push({ field, label, score: Math.abs(values[0]!.diff), values });
  }
  return out.sort((a, b) => b.score - a.score);
}

// ------------------------------------------------------------------------------------------ RCA

export interface RcaResult {
  dimensions: DimensionDiff[];
  baselineLabel: string | null;
  downstream: InsightCauses['downstream'];
  /** One-line explanation from the analysis (before changes are considered). */
  headline: string | null;
  selectionCount: number;
}

const pct = (v: number) => `${v >= 99.5 && v < 100 ? '99' : Math.round(v)}%`;

/** "92% of failed requests have Error type PaymentTimeout (vs 3% of errors before)". */
export function dimensionHeadline(d: DimensionDiff, selectionLabel: string, baselineLabel: string | null): string {
  const v = d.values[0]!;
  const base = baselineLabel ? ` (vs ${pct(v.baselinePct)} of ${baselineLabel})` : '';
  return `${pct(v.selectionPct)} of ${selectionLabel} have ${d.label} ${v.value}${base}`;
}

export async function runRca(ctx: Ctx, spec: RcaSpec, service: string | null): Promise<RcaResult> {
  if (spec.type === 'spans') {
    const a = await analyzeSpanSets(ctx, spec.selection, spec.baselines);
    let downstream: InsightCauses['downstream'] = [];
    let headline: string | null = null;
    if (spec.downstream && service && a.selection.ids.length) {
      const d = await downstreamFailures(ctx, service, a.selection.ids, spec.selection);
      downstream = d.downstream;
      const top = downstream.find((x) => x.pct >= 50);
      if (top) {
        const path = d.paths.get(top.peer) ?? [];
        const via = path.slice(1, -1);
        headline = `Calls to ${top.peer} failed in ${pct(top.pct)} of ${spec.selection.label}${via.length ? ` (via ${via.join(' → ')})` : ''}`;
      }
    }
    const top = a.dimensions[0];
    if (!headline && top && top.values[0] && top.values[0].diff >= 20) headline = dimensionHeadline(top, spec.selection.label, a.baselineSet?.label ?? null);
    return { dimensions: a.dimensions, baselineLabel: a.baselineSet?.label ?? null, downstream, headline, selectionCount: a.selection.count };
  }
  if (spec.type === 'logs') {
    const a = await analyzeLogSets(ctx, spec.selection, spec.baselines);
    const top = a.dimensions[0];
    const headline = top && top.values[0] && top.values[0].diff >= 20 ? dimensionHeadline(top, spec.selection.label, a.baseline?.label ?? null) : null;
    return { dimensions: a.dimensions, baselineLabel: a.baseline?.label ?? null, downstream: [], headline, selectionCount: a.count };
  }
  if (spec.type === 'stats') {
    const dimensions = await analyzeStats(ctx, spec);
    const top = dimensions[0]?.values[0];
    const headline = top
      ? `${dimensions[0]!.label} ${top.value}: ${round(top.selection, 1)} req/min now vs ${round(top.baseline, 1)} before (${pct(top.selectionPct)} of traffic vs ${pct(top.baselinePct)})`
      : null;
    return { dimensions, baselineLabel: 'requests before', downstream: [], headline, selectionCount: 0 };
  }
  return { dimensions: [], baselineLabel: null, downstream: [], headline: null, selectionCount: 0 };
}

// ------------------------------------------------------------------------------------------ stories

/** Detector order within a service: earlier kinds explain later ones. */
export const KIND_RANK: Record<InsightKind, number> = { deployment: 0, error_issue: 1, error_rate: 2, log_pattern: 3, log_errors: 3, latency: 4, throughput: 5 };

export interface StoryNode {
  id: string;
  kind: InsightKind;
  service: string | null;
  env: string | null;
  resource: string | null;
  startedAt: number;
}

export interface StoryLink {
  parent: string | null;
  root: string;
  /** Root first, this insight last. */
  chain: string[];
}

/** Service dependency edges (caller → callee) through which errors and latency propagate. */
export async function dependencyEdges(ctx: Ctx, from: number, to: number): Promise<Array<[string, string]>> {
  const list = rows<{ caller: string; callee: string }>(
    await ctx.db.execute(sql`
      select distinct ${apmDeps.caller} as caller, ${apmDeps.callee} as callee from ${apmDeps}
      where ${apmDeps.res} = 60 and ${apmDeps.ts} >= ${new Date(from).toISOString()}::timestamptz and ${apmDeps.ts} < ${new Date(to).toISOString()}::timestamptz
        and ${apmDeps.kind} <> 'async' and ${apmDeps.calleeType} <> 'queue'`),
  );
  return list.filter((e) => e.caller !== e.callee).map((e) => [e.caller, e.callee]);
}

/** Hops from `from` to `to` following caller → callee edges (null when unreachable within `max`). */
function distances(edges: Array<[string, string]>, max = 4): (from: string, to: string) => number | null {
  const adj = new Map<string, string[]>();
  for (const [a, b] of edges) {
    const list = adj.get(a) ?? [];
    list.push(b);
    adj.set(a, list);
  }
  const cache = new Map<string, Map<string, number>>();
  return (from, to) => {
    let d = cache.get(from);
    if (!d) {
      d = new Map([[from, 0]]);
      let frontier = [from];
      for (let depth = 1; depth <= max && frontier.length; depth++) {
        const next: string[] = [];
        for (const n of frontier)
          for (const m of adj.get(n) ?? [])
            if (!d.has(m)) {
              d.set(m, depth);
              next.push(m);
            }
        frontier = next;
      }
      cache.set(from, d);
    }
    return d.get(to) ?? null;
  };
}

/**
 * Groups insights into stories: an insight's parent is the most direct likely cause among the
 * insights of the same service (earlier detector kinds, or service-level for an endpoint) and of the
 * services it calls (directly or transitively), when they started around the same time.
 */
export function buildStories(nodes: StoryNode[], edges: Array<[string, string]>): Map<string, StoryLink> {
  const dist = distances(edges);
  const parent = new Map<string, string | null>();
  for (const i of nodes) {
    let best: { j: StoryNode; d: number } | null = null;
    for (const j of nodes) {
      if (j.id === i.id || !i.service || !j.service) continue;
      if ((i.env ?? '') !== (j.env ?? '')) continue;
      let d: number | null;
      if (j.service === i.service) {
        const rj = KIND_RANK[j.kind];
        const ri = KIND_RANK[i.kind];
        const earlierKind = rj < ri || (rj === ri && j.kind === i.kind && !j.resource && !!i.resource);
        if (!earlierKind) continue;
        const before = j.kind === 'deployment' ? 60 * MINUTE : 30 * MINUTE;
        if (j.startedAt < i.startedAt - before || j.startedAt > i.startedAt + 30 * MINUTE) continue;
        d = 0;
      } else {
        d = dist(i.service, j.service);
        if (d === null) continue;
        if (j.startedAt < i.startedAt - 30 * MINUTE || j.startedAt > i.startedAt + CALLEE_LAG) continue;
      }
      if (
        !best ||
        d < best.d ||
        (d === best.d && KIND_RANK[j.kind] < KIND_RANK[best.j.kind]) ||
        (d === best.d && KIND_RANK[j.kind] === KIND_RANK[best.j.kind] && !j.resource && !!best.j.resource) ||
        (d === best.d && KIND_RANK[j.kind] === KIND_RANK[best.j.kind] && !j.resource === !best.j.resource && j.startedAt < best.j.startedAt)
      )
        best = { j, d };
    }
    parent.set(i.id, best?.j.id ?? null);
  }
  const out = new Map<string, StoryLink>();
  for (const n of nodes) {
    const chain = [n.id];
    const seen = new Set(chain);
    let cur = parent.get(n.id) ?? null;
    while (cur && !seen.has(cur)) {
      chain.unshift(cur);
      seen.add(cur);
      cur = parent.get(cur) ?? null;
    }
    out.set(n.id, { parent: parent.get(n.id) ?? null, root: chain[0]!, chain });
  }
  return out;
}

// ------------------------------------------------------------------------------------------ changes

const agoText = (ms: number) => {
  const m = Math.round(Math.abs(ms) / MINUTE);
  if (m === 0) return 'at the start';
  return ms >= 0 ? `${m} min before` : `${m} min after the start`;
};

/**
 * Changes shortly before a story started: same-service deployments first, then by proximity. The
 * reason is worded for the insight being explained (`subject`, the root's service by default).
 */
export function rankChanges(
  events: ChangeEvent[],
  root: { service: string | null; startedAt: number; kind: InsightKind },
  storyServices: Set<string>,
  subject: string | null = root.service,
): InsightChange[] {
  const scored = events.map((e) => {
    const sameService = !!root.service && e.service === root.service;
    const inStory = !!e.service && storyServices.has(e.service);
    const tier = sameService ? (e.kind === 'deployment' ? 0 : 1) : inStory ? 2 : e.service ? 4 : 3;
    const before = root.startedAt - e.ts;
    const where = e.service && e.service === subject ? 'same service' : inStory ? `${e.service}, in this story` : e.service ? e.service : 'global change';
    return { e, tier, distance: Math.abs(before), reason: `${where}, ${agoText(before)}` };
  });
  scored.sort((a, b) => a.tier - b.tier || a.distance - b.distance);
  return scored.slice(0, 5).map(({ e, reason }) => ({ id: e.id, ts: e.ts, kind: e.kind, title: e.title, service: e.service, version: e.version, source: e.source, reason }));
}

/** Change events around a story's start for its services (and global ones). */
export async function correlateChanges(
  ctx: Ctx,
  root: { service: string | null; env: string | null; startedAt: number; kind: InsightKind },
  storyServices: Set<string>,
  subject: string | null = root.service,
): Promise<InsightChange[]> {
  const from = root.startedAt - (root.kind === 'deployment' ? 5 * MINUTE : 30 * MINUTE);
  const events = await eventsInRange(ctx, {
    from,
    to: root.startedAt + 2 * MINUTE,
    services: [...storyServices],
    includeGlobal: true,
    env: root.env,
    limit: 100,
  });
  // Events about services outside the story only matter when they are global.
  return rankChanges(
    events.filter((e) => !e.service || storyServices.has(e.service)),
    root,
    storyServices,
    subject,
  );
}
