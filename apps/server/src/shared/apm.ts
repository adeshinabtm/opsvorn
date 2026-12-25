// APM API types shared by the server (api/apm.ts) and the web UI (@shared/apm), plus the service
// map's graph layout (a small layered "Sugiyama-lite" layout that both sides can run and test).
//
// Conventions: times are epoch milliseconds (span start times keep microseconds as fractions),
// durations are milliseconds, error rates are percentages (0–100) and apdex is 0–1.

export type Point = [number, number | null];

/** Service name of the spans recorded for Opsvorn's own synthetic HTTP/API checks. */
export const SYNTHETICS_SERVICE = 'opsvorn-synthetics';

/** Service name of the telemetry Opsvorn records about itself (audit log, self-profiling). */
export const SELF_SERVICE = 'opsvorn';

export type PlatformServiceKind = 'synthetics' | 'ci' | 'rpa' | 'self';

/**
 * Services whose telemetry Opsvorn writes itself: synthetic checks, CI pipeline runs, robot runs and
 * its own audit log. They are not the customer's applications, so catalogs and totals leave them out.
 */
export function platformService(service: string | null | undefined): { kind: PlatformServiceKind; label: string } | null {
  if (!service) return null;
  if (service === SYNTHETICS_SERVICE) return { kind: 'synthetics', label: 'Synthetic checks' };
  if (service === SELF_SERVICE) return { kind: 'self', label: 'Opsvorn' };
  if (service.startsWith('ci:')) return { kind: 'ci', label: `CI · ${service.slice(3)}` };
  if (service.startsWith('rpa:')) return { kind: 'rpa', label: `Robot · ${service.slice(4)}` };
  return null;
}

/** What to call a service on screen; the stored name for everything the customer sends. */
export const serviceLabel = (service: string): string => platformService(service)?.label ?? service;

/** web | rpc | queue (workers) | custom for instrumented services; db | cache | queue | http | rpc for inferred peers. */
export type ApmServiceType = 'web' | 'rpc' | 'queue' | 'custom' | 'db' | 'cache' | 'http' | 'service';

export interface RedTotals {
  requests: number;
  /** Requests per second over the range. */
  rps: number;
  errors: number;
  /** Percentage (0–100). */
  errorRate: number;
  avgMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  p50: number | null;
  p75: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  /** Apdex (0–1) for the requested threshold. */
  apdex: number | null;
  /** Total time spent (sum of durations), ms. */
  totalMs: number;
}

export interface RedSeries {
  /** Bucket size in milliseconds. */
  step: number;
  requests: Point[];
  errors: Point[];
  /** Percentage per bucket. */
  errorRate: Point[];
  avg: Point[];
  p50: Point[];
  p75: Point[];
  p90: Point[];
  p95: Point[];
  p99: Point[];
  max: Point[];
  /** Requests by HTTP status class ("other" = no HTTP status). */
  status: { '2xx': Point[]; '3xx': Point[]; '4xx': Point[]; '5xx': Point[]; other: Point[] };
}

export interface ApmServiceSummary extends RedTotals {
  service: string;
  type: ApmServiceType;
  /** Inferred from client spans (a database, cache, queue or external API) rather than instrumented. */
  inferred: boolean;
  language: string | null;
  envs: string[];
  /** Requests per bucket. */
  sparkline: Point[];
  lastSeen: number | null;
}

export interface ApmServicesResponse {
  from: number;
  to: number;
  step: number;
  apdexT: number;
  services: ApmServiceSummary[];
}

export interface ApmVersion {
  version: string;
  firstSeen: number;
  lastSeen: number;
  requests: number;
  errorRate: number;
  p95: number | null;
}

export interface ApmResourceRow extends RedTotals {
  resource: string;
  /** Share of the service's total time (0–100). */
  timeShare: number;
  sparkline: Point[];
}

export interface ApmDependency {
  /** Service or inferred peer name. */
  name: string;
  type: ApmServiceType;
  inferred: boolean;
  calls: number;
  rps: number;
  errors: number;
  errorRate: number;
  avgMs: number | null;
  /** "sync" request/response calls or "async" messaging. */
  mode: 'sync' | 'async';
}

export interface ApmServiceDetail {
  service: string;
  type: ApmServiceType;
  inferred: boolean;
  language: string | null;
  env: string | null;
  envs: string[];
  version: string | null;
  from: number;
  to: number;
  apdexT: number;
  totals: RedTotals;
  series: RedSeries;
  versions: ApmVersion[];
  resources: ApmResourceRow[];
  downstream: ApmDependency[];
  upstream: ApmDependency[];
  errors: ApmErrorIssue[];
  lastSeen: number | null;
}

export interface ApmHostRow {
  host: string;
  requests: number;
  errors: number;
  errorRate: number;
  avgMs: number | null;
  p95: number | null;
  lastSeen: number | null;
}

export interface LatencyBucket {
  fromMs: number;
  toMs: number;
  count: number;
}

export interface SpanSummaryRow {
  service: string;
  /** Resource of the spans (their name when they have no resource). */
  name: string;
  /** Average number of these spans per sampled request. */
  avgSpans: number;
  /** Percentage of sampled requests containing this span. */
  presence: number;
  avgMs: number;
  /** Share of execution (self) time, 0–100. */
  execShare: number;
  errors: number;
}

export interface ApmResourceDetail {
  service: string;
  resource: string;
  env: string | null;
  from: number;
  to: number;
  apdexT: number;
  totals: RedTotals;
  series: RedSeries;
  latency: LatencyBucket[];
  spanSummary: SpanSummaryRow[];
  sampledRequests: number;
  slowest: ApmSpan[];
  errors: ApmSpan[];
}

/** A span as listed in search results (no attributes). */
export interface ApmSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  service: string;
  name: string;
  resource: string;
  kind: string;
  /** Epoch milliseconds with microsecond fractions. */
  start: number;
  durationMs: number;
  status: 'unset' | 'ok' | 'error';
  statusMessage: string | null;
  env: string | null;
  host: string | null;
  version: string | null;
  httpStatus: number | null;
  peerService: string | null;
  isEntry: boolean;
  errorFingerprint: string | null;
}

export type SpanSort = 'time' | 'duration';

export interface SpanSearchRequest {
  query?: string;
  from: number;
  to: number;
  limit?: number;
  cursor?: string | null;
  sort?: SpanSort;
  entryOnly?: boolean;
}

export interface SpanSearchResponse {
  spans: ApmSpan[];
  nextCursor: string | null;
}

export interface FacetValue {
  value: string;
  count: number;
}

export interface SpanFacetsResponse {
  facets: Record<string, FacetValue[]>;
  duration: { min: number | null; max: number | null; p50: number | null; p95: number | null };
  /** Spans the facets were computed over. */
  total: number;
  /** True when the facets cover only the most recent matches (the sample limit). */
  sampled: boolean;
}

export const SPAN_FACETS = ['service', 'resource', 'status', 'env', 'http.status_code', 'version', 'host', 'kind'] as const;

export type AggregateFn = 'count' | 'error_rate' | 'avg' | 'min' | 'max' | 'p50' | 'p75' | 'p90' | 'p95' | 'p99';
export const AGGREGATE_FNS: AggregateFn[] = ['count', 'error_rate', 'avg', 'min', 'max', 'p50', 'p75', 'p90', 'p95', 'p99'];

/**
 * Where aggregate values come from: span rows (exact, within span retention) or the trace metrics
 * (every entry span, cheap over long ranges, kept longer; percentiles within ±3.125 %).
 */
export type AggregateSource = 'spans' | 'metrics';

export interface SpanAggregateRequest {
  query?: string;
  from: number;
  to: number;
  /** Bucket size in ms; omitted → one value per group (top list / query value). */
  step?: number;
  groupBy?: string[];
  measure?: { agg: AggregateFn; field?: string };
  entryOnly?: boolean;
  limit?: number;
  /** Default 'auto': trace metrics for long entry-span ranges that only use service/env/version/resource. */
  source?: 'auto' | AggregateSource;
}

export interface AggregateSeries {
  group: Record<string, string>;
  points: Point[];
  /** The measure over the whole range. */
  value: number | null;
}

export interface SpanAggregateResponse {
  series: AggregateSeries[];
  source: AggregateSource;
}

export interface TraceEvent {
  /** Epoch ms with microsecond fractions. */
  time: number;
  name: string;
  attributes: Record<string, unknown>;
}

export interface TraceLink {
  traceId: string;
  spanId: string;
  attributes: Record<string, unknown>;
}

export interface TraceSpan extends ApmSpan {
  depth: number;
  /** Offset from the trace start, ms. */
  offsetMs: number;
  /** Time not covered by child spans, ms. */
  selfMs: number;
  /** On the critical path (the chain of spans the root waited on). */
  critical: boolean;
  /** The parent span is missing; attached to the root. */
  orphan: boolean;
  childCount: number;
  attributes: Record<string, unknown>;
  resourceAttributes: Record<string, unknown>;
  events: TraceEvent[];
  links: TraceLink[];
}

export interface TraceServiceBreakdown {
  service: string;
  spans: number;
  errors: number;
  /** Sum of self time, ms. */
  timeMs: number;
  /** Share of the trace's execution time (0–100). */
  share: number;
}

export interface SyntheticTraceInfo {
  monitorId: string;
  monitorName: string | null;
  location: string | null;
}

/** The error-tracking issue an error span was grouped into. */
export interface TraceIssueRef {
  id: string;
  status: ErrorIssueStatus;
  errorType: string | null;
  message: string | null;
}

export interface TraceResponse {
  traceId: string;
  /** Epoch ms with microsecond fractions. */
  start: number;
  durationMs: number;
  rootSpanId: string | null;
  /** Depth-first order (parents before children, siblings by start time). */
  spans: TraceSpan[];
  totalSpans: number;
  truncated: boolean;
  services: TraceServiceBreakdown[];
  errorCount: number;
  orphanCount: number;
  synthetic: SyntheticTraceInfo | null;
  /** Error issues of the trace's error spans, keyed by `errorFingerprint`. */
  issues: Record<string, TraceIssueRef>;
}

export interface ServiceMapNode extends Omit<RedTotals, 'p50' | 'p75' | 'p90' | 'p99' | 'apdex' | 'minMs' | 'maxMs' | 'totalMs'> {
  id: string;
  type: ApmServiceType;
  inferred: boolean;
}

export interface ServiceMapEdge {
  source: string;
  target: string;
  calls: number;
  rps: number;
  errors: number;
  errorRate: number;
  avgMs: number | null;
  mode: 'sync' | 'async';
}

export interface ServiceMapResponse {
  from: number;
  to: number;
  nodes: ServiceMapNode[];
  edges: ServiceMapEdge[];
}

export type ErrorIssueStatus = 'open' | 'resolved' | 'ignored';
export const ERROR_ISSUE_STATUSES: ErrorIssueStatus[] = ['open', 'resolved', 'ignored'];

export interface ApmErrorIssue {
  id: string;
  fingerprint: string;
  service: string | null;
  env: string | null;
  errorType: string | null;
  message: string | null;
  culprit: string | null;
  resource: string | null;
  status: ErrorIssueStatus;
  /** All-time occurrences. */
  count: number;
  /** Occurrences in the requested range. */
  countInRange: number;
  firstSeen: number;
  lastSeen: number;
  lastTraceId: string | null;
  regressedAt: number | null;
  resolvedAt: number | null;
  assignee: { id: string; name: string } | null;
  sparkline: Point[];
}

export interface ErrorIssuesResponse {
  from: number;
  to: number;
  issues: ApmErrorIssue[];
  counts: Record<ErrorIssueStatus, number>;
}

export interface ErrorFrame {
  raw: string;
  fn: string | null;
  file: string | null;
  line: number | null;
  inApp: boolean;
}

export interface ErrorIssueDetail extends ApmErrorIssue {
  sample: {
    traceId?: string;
    spanId?: string;
    service?: string;
    resource?: string;
    name?: string;
    env?: string | null;
    host?: string | null;
    version?: string | null;
    timestamp?: number;
    durationMs?: number;
    httpStatus?: number | null;
    type?: string | null;
    message?: string | null;
    stack?: string | null;
    attributes?: Record<string, unknown>;
  };
  frames: ErrorFrame[];
  occurrences: Point[];
  tags: Record<'version' | 'host' | 'env' | 'resource', FacetValue[]>;
  traces: ApmSpan[];
}

// ------------------------------------------------------------------------------------------ layout

export interface LayoutOptions {
  nodeWidth?: number;
  nodeHeight?: number;
  /** Horizontal gap between layers. */
  layerGap?: number;
  /** Vertical gap between nodes in a layer. */
  nodeGap?: number;
  /** Barycenter sweeps for crossing reduction. */
  iterations?: number;
}

export interface LayoutNode {
  id: string;
  /** Top-left corner. */
  x: number;
  y: number;
  width: number;
  height: number;
  layer: number;
  order: number;
}

export interface LayoutEdge {
  source: string;
  target: string;
  /** Polyline from the source's right side to the target's left side (through bend points). */
  points: Array<[number, number]>;
  /** Drawn against the layer direction because it closes a cycle. */
  reversed: boolean;
}

export interface GraphLayout {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  width: number;
  height: number;
}

/**
 * Layered left-to-right layout: (1) cycles are broken by reversing DFS back edges, (2) nodes get the
 * longest-path layer from the sources, (3) long edges are split with virtual nodes, (4) barycenter
 * sweeps order each layer to reduce crossings, (5) nodes are placed top-to-bottom in order and then
 * nudged towards their neighbours without ever overlapping.
 */
export function layoutGraph(nodeIds: string[], edgeList: Array<{ source: string; target: string }>, opts: LayoutOptions = {}): GraphLayout {
  const W = opts.nodeWidth ?? 180;
  const H = opts.nodeHeight ?? 56;
  const layerGap = opts.layerGap ?? 110;
  const nodeGap = opts.nodeGap ?? 28;
  const iterations = opts.iterations ?? 12;

  const ids = [...new Set(nodeIds)].sort();
  const known = new Set(ids);
  const seenEdges = new Set<string>();
  const edges: Array<{ source: string; target: string }> = [];
  for (const e of edgeList) {
    if (!known.has(e.source) || !known.has(e.target) || e.source === e.target) continue;
    const key = `${e.source}\u0000${e.target}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    edges.push({ source: e.source, target: e.target });
  }

  // 1. Cycle breaking: iterative DFS from sources first (then any unvisited node), reversing back edges.
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  const indeg = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const e of edges) {
    out.get(e.source)!.push(e.target);
    indeg.set(e.target, indeg.get(e.target)! + 1);
  }
  for (const list of out.values()) list.sort();
  const state = new Map<string, 0 | 1 | 2>(); // 0 new, 1 on stack, 2 done
  const reversedKeys = new Set<string>();
  const starts = [...ids.filter((id) => indeg.get(id) === 0), ...ids.filter((id) => indeg.get(id)! > 0)];
  for (const startId of starts) {
    if (state.get(startId)) continue;
    const stack: Array<{ id: string; i: number }> = [{ id: startId, i: 0 }];
    state.set(startId, 1);
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const next = out.get(top.id)![top.i++];
      if (next === undefined) {
        state.set(top.id, 2);
        stack.pop();
        continue;
      }
      const st = state.get(next) ?? 0;
      if (st === 1) reversedKeys.add(`${top.id}\u0000${next}`);
      else if (st === 0) {
        state.set(next, 1);
        stack.push({ id: next, i: 0 });
      }
    }
  }
  const dag = edges.map((e) => {
    const reversed = reversedKeys.has(`${e.source}\u0000${e.target}`);
    return { from: reversed ? e.target : e.source, to: reversed ? e.source : e.target, edge: e, reversed };
  });

  // 2. Longest-path layering (Kahn's topological order).
  const layer = new Map<string, number>(ids.map((id) => [id, 0]));
  const dagOut = new Map<string, string[]>(ids.map((id) => [id, []]));
  const dagIn = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const d of dag) {
    dagOut.get(d.from)!.push(d.to);
    dagIn.set(d.to, dagIn.get(d.to)! + 1);
  }
  const queue = ids.filter((id) => dagIn.get(id) === 0);
  while (queue.length) {
    const id = queue.shift()!;
    for (const t of dagOut.get(id)!) {
      layer.set(t, Math.max(layer.get(t)!, layer.get(id)! + 1));
      dagIn.set(t, dagIn.get(t)! - 1);
      if (dagIn.get(t) === 0) queue.push(t);
    }
  }

  // 3. Virtual nodes for edges spanning several layers.
  interface VNode {
    id: string;
    layer: number;
    virtual: boolean;
  }
  const vnodes = new Map<string, VNode>(ids.map((id) => [id, { id, layer: layer.get(id)!, virtual: false }]));
  const chains: Array<{ chain: string[]; edge: { source: string; target: string }; reversed: boolean }> = [];
  const up = new Map<string, string[]>();
  const down = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    (down.get(a) ?? down.set(a, []).get(a)!).push(b);
    (up.get(b) ?? up.set(b, []).get(b)!).push(a);
  };
  dag.forEach((d, i) => {
    const l0 = layer.get(d.from)!;
    const l1 = layer.get(d.to)!;
    const chain = [d.from];
    for (let l = l0 + 1; l < l1; l++) {
      const vid = `\u0000v${i}:${l}`;
      vnodes.set(vid, { id: vid, layer: l, virtual: true });
      chain.push(vid);
    }
    chain.push(d.to);
    for (let k = 0; k + 1 < chain.length; k++) link(chain[k]!, chain[k + 1]!);
    chains.push({ chain, edge: d.edge, reversed: d.reversed });
  });

  const layerCount = Math.max(0, ...[...vnodes.values()].map((v) => v.layer + 1));
  let layers: string[][] = Array.from({ length: layerCount }, () => []);
  // Initial order: DFS discovery from sources keeps related nodes together.
  const placed = new Set<string>();
  const visit = (id: string) => {
    if (placed.has(id)) return;
    placed.add(id);
    layers[vnodes.get(id)!.layer]!.push(id);
    for (const c of down.get(id) ?? []) visit(c);
  };
  for (const id of ids.filter((x) => (up.get(x) ?? []).length === 0)) visit(id);
  for (const id of vnodes.keys()) visit(id);

  // 4. Barycenter sweeps, keeping the ordering with the fewest crossings.
  const position = (ls: string[][]) => {
    const pos = new Map<string, number>();
    for (const l of ls) l.forEach((id, i) => pos.set(id, i));
    return pos;
  };
  const crossings = (ls: string[][]) => {
    const pos = position(ls);
    let total = 0;
    for (let l = 0; l + 1 < ls.length; l++) {
      const segs: Array<[number, number]> = [];
      for (const id of ls[l]!) for (const t of down.get(id) ?? []) segs.push([pos.get(id)!, pos.get(t)!]);
      for (let a = 0; a < segs.length; a++)
        for (let b = a + 1; b < segs.length; b++) {
          const [a0, a1] = segs[a]!;
          const [b0, b1] = segs[b]!;
          if ((a0 - b0) * (a1 - b1) < 0) total++;
        }
    }
    return total;
  };
  let best = layers.map((l) => [...l]);
  let bestCrossings = crossings(best);
  for (let it = 0; it < iterations && bestCrossings > 0; it++) {
    const downward = it % 2 === 0;
    const pos = position(layers);
    const order = downward ? layers.map((_, i) => i) : layers.map((_, i) => layers.length - 1 - i);
    for (const l of order.slice(1)) {
      const neighbours = downward ? up : down;
      const current = layers[l]!;
      const bary = new Map<string, number>();
      current.forEach((id, i) => {
        const ns = neighbours.get(id) ?? [];
        bary.set(id, ns.length ? ns.reduce((s, n) => s + pos.get(n)!, 0) / ns.length : i);
      });
      layers[l] = [...current].sort((a, b) => bary.get(a)! - bary.get(b)! || current.indexOf(a) - current.indexOf(b));
      layers[l]!.forEach((id, i) => pos.set(id, i));
    }
    const c = crossings(layers);
    if (c < bestCrossings) {
      bestCrossings = c;
      best = layers.map((x) => [...x]);
    }
  }
  layers = best;

  // 5. Coordinates: stack each layer, then relax towards neighbours' centers keeping the gaps.
  const VH = 8; // virtual nodes are thin so edges can pass between real nodes
  const heightOf = (id: string) => (vnodes.get(id)!.virtual ? VH : H);
  const y = new Map<string, number>();
  const tallest = Math.max(0, ...layers.map((l) => l.reduce((s, id) => s + heightOf(id) + nodeGap, -nodeGap)));
  for (const l of layers) {
    const total = l.reduce((s, id) => s + heightOf(id) + nodeGap, -nodeGap);
    let cursor = (tallest - total) / 2;
    for (const id of l) {
      y.set(id, cursor);
      cursor += heightOf(id) + nodeGap;
    }
  }
  const center = (id: string) => y.get(id)! + heightOf(id) / 2;
  for (let pass = 0; pass < 8; pass++) {
    for (const l of pass % 2 === 0 ? layers : [...layers].reverse()) {
      const desired = l.map((id) => {
        const ns = [...(up.get(id) ?? []), ...(down.get(id) ?? [])];
        if (!ns.length) return y.get(id)!;
        return ns.reduce((s, n) => s + center(n), 0) / ns.length - heightOf(id) / 2;
      });
      // Place in order, never overlapping the previous node, then shift back up if we drifted down.
      const next: number[] = [];
      for (let i = 0; i < l.length; i++) {
        const min = i === 0 ? -Infinity : next[i - 1]! + heightOf(l[i - 1]!) + nodeGap;
        next.push(Math.max(desired[i]!, min));
      }
      for (let i = l.length - 2; i >= 0; i--) {
        const max = next[i + 1]! - heightOf(l[i]!) - nodeGap;
        if (next[i]! > max) next[i] = max;
      }
      // The backward pass may undo the forward constraint only if desired positions conflict; re-check.
      for (let i = 1; i < l.length; i++) {
        const min = next[i - 1]! + heightOf(l[i - 1]!) + nodeGap;
        if (next[i]! < min) next[i] = min;
      }
      l.forEach((id, i) => y.set(id, next[i]!));
    }
  }
  // Relaxation can push everything down (or up); normalise so the top-most node sits at y = 0.
  const minY = y.size ? Math.min(...y.values()) : 0;
  for (const [id, v] of y) y.set(id, v - minY);

  const xOf = (l: number) => l * (W + layerGap);
  const nodes: LayoutNode[] = [];
  layers.forEach((l, li) =>
    l.forEach((id, order) => {
      if (!vnodes.get(id)!.virtual) nodes.push({ id, x: xOf(li), y: y.get(id)!, width: W, height: H, layer: li, order });
    }),
  );
  const outEdges: LayoutEdge[] = chains.map(({ chain, edge, reversed }) => {
    const pts: Array<[number, number]> = chain.map((id, k) => {
      const v = vnodes.get(id)!;
      const cy = y.get(id)! + heightOf(id) / 2;
      if (v.virtual) return [xOf(v.layer) + W / 2, cy];
      return [k === 0 ? xOf(v.layer) + W : xOf(v.layer), cy];
    });
    return { source: edge.source, target: edge.target, points: reversed ? pts.reverse() : pts, reversed };
  });
  const width = layerCount ? xOf(layerCount - 1) + W : 0;
  const height = Math.max(0, ...nodes.map((n) => n.y + n.height), ...[...vnodes.values()].filter((v) => v.virtual).map((v) => y.get(v.id)! + VH));
  return { nodes, edges: outEdges, width, height };
}
