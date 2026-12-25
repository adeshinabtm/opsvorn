// Trace assembly: builds the span tree of one trace with depth, self time, the critical path,
// orphan handling and a per-service time breakdown. Pure so it can be unit-tested.
import type { ApmSpan, SyntheticTraceInfo, TraceEvent, TraceLink, TraceResponse, TraceServiceBreakdown, TraceSpan } from '../../shared/apm';

export interface TraceRow extends ApmSpan {
  attributes: Record<string, unknown>;
  resourceAttributes: Record<string, unknown>;
  events: TraceEvent[];
  links: TraceLink[];
}

interface Node {
  row: TraceRow;
  start: number;
  end: number;
  children: Node[];
  orphan: boolean;
  depth: number;
  selfMs: number;
  critical: boolean;
}

/** Total length of the union of [start, end) intervals clipped to [lo, hi). */
export function coveredMs(intervals: Array<[number, number]>, lo: number, hi: number): number {
  const clipped = intervals
    .map(([a, b]): [number, number] => [Math.max(a, lo), Math.min(b, hi)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curA = -Infinity;
  let curB = -Infinity;
  for (const [a, b] of clipped) {
    if (a > curB) {
      if (curB > curA) total += curB - curA;
      curA = a;
      curB = b;
    } else if (b > curB) curB = b;
  }
  if (curB > curA) total += curB - curA;
  return total;
}

/**
 * Marks the critical path: walking backwards from the end of a span (bounded by its parent's
 * cursor), the child that finished last before the cursor is what the span was waiting for; it is
 * critical, and the walk continues from where that child started. Iterative for very deep traces.
 */
function markCritical(root: Node): void {
  const stack: Array<[Node, number]> = [[root, root.end]];
  while (stack.length) {
    const [node, until] = stack.pop()!;
    node.critical = true;
    let cursor = Math.min(node.end, until);
    const picked = new Set<Node>();
    for (;;) {
      let best: Node | null = null;
      let bestEnd = -Infinity;
      for (const c of node.children) {
        if (picked.has(c) || c.start >= cursor) continue;
        const end = Math.min(c.end, cursor);
        if (end > bestEnd || (end === bestEnd && best && c.start < best.start)) {
          best = c;
          bestEnd = end;
        }
      }
      if (!best) break;
      picked.add(best);
      stack.push([best, cursor]);
      cursor = best.start;
      if (cursor <= node.start) break;
    }
  }
}

function syntheticInfo(root: TraceRow | null): SyntheticTraceInfo | null {
  if (!root) return null;
  const a = root.attributes;
  const monitorId = a['opsvorn.monitor.id'];
  if (typeof monitorId !== 'string' || !monitorId) return null;
  const name = a['opsvorn.monitor.name'];
  const location = a['opsvorn.location'];
  return { monitorId, monitorName: typeof name === 'string' ? name : null, location: typeof location === 'string' ? location : null };
}

/**
 * Builds the response for one trace. `rows` may be in any order; `totalSpans` is the number of spans
 * stored for the trace (more than rows.length when the trace was truncated).
 */
export function buildTrace(traceId: string, rows: TraceRow[], totalSpans = rows.length): TraceResponse {
  const nodes = new Map<string, Node>();
  for (const row of rows) {
    if (nodes.has(row.spanId)) continue;
    nodes.set(row.spanId, { row, start: row.start, end: row.start + row.durationMs, children: [], orphan: false, depth: 0, selfMs: 0, critical: false });
  }
  const all = [...nodes.values()].sort((a, b) => a.start - b.start || b.end - a.end || (a.row.spanId < b.row.spanId ? -1 : 1));
  const tops: Node[] = [];
  for (const n of all) {
    const parent = n.row.parentSpanId ? nodes.get(n.row.parentSpanId) : undefined;
    if (parent && parent !== n) parent.children.push(n);
    else tops.push(n);
  }
  // The root is the earliest true root (no parent id); without one, the earliest span whose parent is missing.
  const trueRoots = tops.filter((n) => !n.row.parentSpanId);
  const root = trueRoots[0] ?? tops[0] ?? null;
  if (root) {
    for (const n of tops) {
      if (n === root) continue;
      n.orphan = true;
      root.children.push(n);
    }
    root.children.sort((a, b) => a.start - b.start || b.end - a.end);
    if (root.row.parentSpanId) root.orphan = true;
  }

  // Depth-first order, depth and self time. Iterative to survive very deep traces; cycles in
  // malformed data are cut by the visited set.
  const ordered: Node[] = [];
  const visited = new Set<Node>();
  if (root) {
    const stack: Node[] = [root];
    while (stack.length) {
      const n = stack.pop()!;
      if (visited.has(n)) continue;
      visited.add(n);
      ordered.push(n);
      const kids = n.children.filter((c) => !visited.has(c));
      n.children = kids;
      n.selfMs = Math.max(0, n.row.durationMs - coveredMs(kids.map((c) => [c.start, c.end]), n.start, n.end));
      for (let i = kids.length - 1; i >= 0; i--) {
        kids[i]!.depth = n.depth + 1;
        stack.push(kids[i]!);
      }
    }
    // Spans in a parent cycle that is unreachable from the root.
    for (const n of all) {
      if (visited.has(n)) continue;
      visited.add(n);
      n.orphan = true;
      n.depth = 1;
      n.children = [];
      n.selfMs = n.row.durationMs;
      root.children.push(n);
      ordered.push(n);
    }
    markCritical(root);
  }

  const traceStart = all.reduce((m, n) => Math.min(m, n.start), all[0]?.start ?? 0);
  const traceEnd = all.reduce((m, n) => Math.max(m, n.end), traceStart);
  const byService = new Map<string, TraceServiceBreakdown>();
  let totalSelf = 0;
  let errorCount = 0;
  let orphanCount = 0;
  for (const n of ordered) {
    const svc = byService.get(n.row.service) ?? { service: n.row.service, spans: 0, errors: 0, timeMs: 0, share: 0 };
    svc.spans++;
    svc.timeMs += n.selfMs;
    if (n.row.status === 'error') {
      svc.errors++;
      errorCount++;
    }
    if (n.orphan) orphanCount++;
    totalSelf += n.selfMs;
    byService.set(n.row.service, svc);
  }
  for (const svc of byService.values()) svc.share = totalSelf > 0 ? (svc.timeMs / totalSelf) * 100 : 0;

  const spans: TraceSpan[] = ordered.map((n) => ({
    ...n.row,
    depth: n.depth,
    offsetMs: n.start - traceStart,
    selfMs: n.selfMs,
    critical: n.critical,
    orphan: n.orphan,
    childCount: n.children.length,
  }));
  return {
    traceId,
    start: traceStart,
    durationMs: traceEnd - traceStart,
    rootSpanId: root?.row.spanId ?? null,
    spans,
    totalSpans: Math.max(totalSpans, spans.length),
    truncated: totalSpans > spans.length,
    services: [...byService.values()].sort((a, b) => b.timeMs - a.timeMs),
    errorCount,
    orphanCount,
    synthetic: syntheticInfo(root?.row ?? null),
    issues: {},
  };
}
