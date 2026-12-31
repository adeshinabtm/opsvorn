// Pure helpers for the trace view: the span tree as parent indexes, collapsing, axis ticks and
// attribute nesting. Kept free of React so they are cheap to run on 10k-span traces.
import type { TraceResponse, TraceSpan } from '@shared/apm';
import type { LogEntry } from '@shared/logs';

/** The trace's log drawer shows reserved fields and the API's object-shaped tags together. */
export function traceLogTags(log: Pick<LogEntry, 'host' | 'source' | 'env' | 'tags'>): string[] {
  return [
    ...(log.host ? [`host:${log.host}`] : []),
    ...(log.source ? [`source:${log.source}`] : []),
    ...(log.env ? [`env:${log.env}`] : []),
    ...Object.entries(log.tags ?? {}).map(([key, value]) => `${key}:${value}`),
  ];
}

export interface TraceModel {
  spans: TraceSpan[];
  /** Index of each span's parent in `spans` (-1 for the root). */
  parent: number[];
  /** Tree depth derived from the depth-first order (consistent with `parent`). */
  depth: number[];
  hasChildren: boolean[];
  /** Number of descendants; in depth-first order they are the next `subtree[i]` spans. */
  subtree: number[];
  index: Map<string, number>;
  /** Trace duration in ms (never 0, so it can divide). */
  duration: number;
}

/** Rebuilds parent links from the server's depth-first order (orphans already hang off the root). */
export function buildTraceModel(trace: Pick<TraceResponse, 'spans' | 'durationMs'>): TraceModel {
  const spans = trace.spans;
  const parent = new Array<number>(spans.length).fill(-1);
  const depth = new Array<number>(spans.length).fill(0);
  const hasChildren = new Array<boolean>(spans.length).fill(false);
  const index = new Map<string, number>();
  const stack: number[] = [];
  let end = 0;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]!;
    const d = Math.min(Math.max(0, s.depth), stack.length);
    parent[i] = d > 0 ? stack[d - 1]! : -1;
    if (d > 0) hasChildren[stack[d - 1]!] = true;
    depth[i] = d;
    stack.length = d;
    stack.push(i);
    index.set(s.spanId, i);
    end = Math.max(end, s.offsetMs + s.durationMs);
  }
  const subtree = new Array<number>(spans.length).fill(0);
  for (let i = spans.length - 1; i > 0; i--) if (parent[i]! >= 0) subtree[parent[i]!] += subtree[i]! + 1;
  return { spans, parent, depth, hasChildren, subtree, index, duration: Math.max(trace.durationMs, end, 0.001) };
}

/** Indexes of the rows to show, skipping the descendants of collapsed spans. */
export function visibleRows(model: TraceModel, collapsed: ReadonlySet<number>): number[] {
  const out: number[] = [];
  for (let i = 0; i < model.spans.length; i++) {
    out.push(i);
    if (collapsed.has(i)) i += model.subtree[i]!;
  }
  return out;
}

/** Flame-graph rows: each span goes below its parent, on the first row where it overlaps nothing. */
export function packRows(model: TraceModel): { row: number[]; rows: number } {
  const row = new Array<number>(model.spans.length).fill(0);
  // Per row, non-overlapping [start, end) intervals sorted by start (hence by end too).
  const starts: number[][] = [];
  const ends: number[][] = [];
  let rows = 0;
  model.spans.forEach((s, i) => {
    const a = s.offsetMs;
    const b = Math.max(s.offsetMs + s.durationMs, a + 1e-6);
    let r = model.parent[i]! >= 0 ? row[model.parent[i]!]! + 1 : 0;
    for (;;) {
      const st = (starts[r] ??= []);
      const en = (ends[r] ??= []);
      let lo = 0;
      let hi = st.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (st[mid]! < a) lo = mid + 1;
        else hi = mid;
      }
      const clashPrev = lo > 0 && en[lo - 1]! > a;
      const clashNext = lo < st.length && st[lo]! < b;
      if (!clashPrev && !clashNext) {
        st.splice(lo, 0, a);
        en.splice(lo, 0, b);
        break;
      }
      r++;
    }
    row[i] = r;
    rows = Math.max(rows, r + 1);
  });
  return { row, rows };
}

export function ancestors(model: TraceModel, i: number): number[] {
  const out: number[] = [];
  for (let p = model.parent[i]!; p >= 0; p = model.parent[p]!) out.push(p);
  return out;
}

/** Spans collapsed by default: everything below depth 2 in very large traces. */
export function defaultCollapsed(model: TraceModel): Set<number> {
  const out = new Set<number>();
  if (model.spans.length <= 1500) return out;
  model.depth.forEach((d, i) => {
    if (d === 2 && model.hasChildren[i]) out.add(i);
  });
  return out;
}

/** A 1/2/5 × 10^k step giving about `target` ticks over `range`. */
export function niceStep(range: number, target: number): number {
  const raw = Math.max(range, 1e-6) / Math.max(1, target);
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
}

export function axisTicks(start: number, end: number, target = 6): { ticks: number[]; step: number } {
  const step = niceStep(end - start, target);
  const ticks: number[] = [];
  for (let t = Math.ceil(start / step - 1e-9) * step; t <= end + step * 1e-6 && ticks.length < 50; t += step) ticks.push(Number(t.toPrecision(12)));
  return { ticks, step };
}

/** Compact tick label for an offset in ms, with as many decimals as the step needs. */
export function formatTick(ms: number, step: number): string {
  if (ms === 0) return '0';
  if (step < 1) return `${Number((ms * 1000).toPrecision(6))}µs`;
  if (step < 1000) return `${Number(ms.toPrecision(8))}ms`;
  return `${Number((ms / 1000).toPrecision(6))}s`;
}

const GROUPS = new WeakSet<object>();

/**
 * Turns flat dotted keys ("http.method") into a nested tree for display. Keys that would clash with
 * an existing value (e.g. "a" and "a.b") stay flat at the top level.
 */
export function nestAttributes(attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  GROUPS.add(out);
  for (const key of Object.keys(attrs).sort()) {
    const parts = key.split('.');
    const leaf = parts.pop()!;
    if (!leaf || parts.some((p) => !p)) {
      out[key] = attrs[key];
      continue;
    }
    let node: Record<string, unknown> | null = out;
    for (const p of parts) {
      const cur: unknown = node[p];
      if (cur === undefined) {
        const group: Record<string, unknown> = {};
        GROUPS.add(group);
        node[p] = group;
        node = group;
      } else if (cur && typeof cur === 'object' && GROUPS.has(cur)) {
        node = cur as Record<string, unknown>;
      } else {
        node = null;
        break;
      }
    }
    if (node && !(leaf in node)) node[leaf] = attrs[key];
    else out[key] = attrs[key];
  }
  return out;
}

export interface ExceptionInfo {
  type: string | null;
  message: string | null;
  stack: string | null;
  escaped: boolean;
}

/** OpenTelemetry exception events (`exception.type`, `exception.message`, `exception.stacktrace`). */
export function exceptionOf(event: { name: string; attributes: Record<string, unknown> }): ExceptionInfo | null {
  if (event.name !== 'exception') return null;
  const a = event.attributes;
  const str = (v: unknown) => (v === undefined || v === null || v === '' ? null : String(v));
  return {
    type: str(a['exception.type']),
    message: str(a['exception.message']),
    stack: str(a['exception.stacktrace']),
    escaped: a['exception.escaped'] === true || a['exception.escaped'] === 'true',
  };
}

/** Case-insensitive match of a span against the in-trace filter. */
export function spanMatches(s: TraceSpan, needle: string): boolean {
  if (!needle) return true;
  const n = needle.toLowerCase();
  return (
    s.service.toLowerCase().includes(n) ||
    s.resource.toLowerCase().includes(n) ||
    s.name.toLowerCase().includes(n) ||
    s.spanId === n ||
    (s.statusMessage?.toLowerCase().includes(n) ?? false) ||
    (n === 'error' && s.status === 'error')
  );
}
