// Profile queries: merging stored profiles into call trees (flame graphs, top functions, diffs),
// timelines, the service and upload lists, downloads and code hotspots.
import { performance } from 'node:perf_hooks';
import { sql, type SQL } from 'drizzle-orm';
import { badRequest } from '../../lib/util';
import {
  profileTypeInfo,
  type DiffRequest,
  type DiffResponse,
  type EndpointsResponse,
  type FlameGraphRequest,
  type FlameGraphResponse,
  type FlameTree,
  type FocusMode,
  type FunctionChange,
  type HotspotScope,
  type ProfiledService,
  type ProfileListResponse,
  type ProfileSelector,
  type ProfileServicesResponse,
  type ProfileTotals,
  type ProfileUpload,
  type SpanHotspotsResponse,
  type TimelineGroupBy,
  type TimelineResponse,
  type TimelineSeries,
  type TopFunction,
  type TopFunctionsRequest,
  type TopFunctionsResponse,
} from '../../shared/profiling';
import { chunk, dbState, idList, Lru, num, query, type MetricsDb } from '../metrics/db';
import { decodeInto } from './codec';
import { encodePprof, type PprofExport } from './pprof';
import type { LocalFrame } from './types';

export const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 86_400_000;
export const DEFAULT_MAX_NODES = 5000;
export const MAX_NODES = 20_000;
const HOTSPOT_MAX_NODES = 1500;
const OTHER = '[other]';
const ROOT = 'root';
const CACHE_SIZE = 100_000;
const LOAD_CHUNK = 5000;
const MAX_TIMELINE_SERIES = 10;

const at = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;
const round2 = (v: number) => Math.round(v * 100) / 100;
const round4 = (v: number) => (Math.abs(v) >= 100 ? Math.round(v * 100) / 100 : Number(v.toPrecision(4)));

/** bytea arrives as Uint8Array (PGlite), Buffer (node-postgres) or, defensively, "\x…" hex text. */
function bytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (typeof v === 'string' && v.startsWith('\\x')) return Buffer.from(v.slice(2), 'hex');
  return new Uint8Array(0);
}

function intArray(v: unknown): number[] {
  if (Array.isArray(v)) return v.map(Number);
  if (typeof v === 'string') return v.replace(/[{}]/g, '').split(',').filter(Boolean).map(Number);
  return [];
}

// ---------------------------------------------------------------- stacks and frames

interface FrameInfo {
  name: string;
  file: string;
  line: number;
}

function caches(ctx: MetricsDb) {
  // Ids are serial and never reused, so cached rows stay valid after garbage collection.
  return dbState(ctx, 'profiling.query', () => ({ stacks: new Lru<number, Int32Array>(CACHE_SIZE), frames: new Lru<number, FrameInfo>(CACHE_SIZE) }));
}

async function loadStacks(ctx: MetricsDb, ids: number[]): Promise<Map<number, Int32Array>> {
  const cache = caches(ctx).stacks;
  const out = new Map<number, Int32Array>();
  const missing: number[] = [];
  for (const id of ids) {
    const hit = cache.get(id);
    if (hit) out.set(id, hit);
    else missing.push(id);
  }
  for (const part of chunk(missing, LOAD_CHUNK)) {
    const rows = await query<{ id: unknown; frames: unknown }>(ctx, sql`select id, frames from profile_stacks where id = any(string_to_array(${idList(part)}, ',')::int[])`);
    for (const r of rows) {
      const frames = Int32Array.from(intArray(r.frames));
      cache.set(num(r.id), frames);
      out.set(num(r.id), frames);
    }
  }
  return out;
}

async function loadFrames(ctx: MetricsDb, ids: Iterable<number>): Promise<Map<number, FrameInfo>> {
  const cache = caches(ctx).frames;
  const out = new Map<number, FrameInfo>();
  const missing: number[] = [];
  for (const id of ids) {
    const hit = cache.get(id);
    if (hit) out.set(id, hit);
    else missing.push(id);
  }
  for (const part of chunk(missing, LOAD_CHUNK)) {
    const rows = await query<{ id: unknown; name: string; file: string; line: unknown }>(
      ctx,
      sql`select id, name, file, line from profile_frames where id = any(string_to_array(${idList(part)}, ',')::int[])`,
    );
    for (const r of rows) {
      const f = { name: r.name, file: r.file, line: num(r.line) };
      cache.set(num(r.id), f);
      out.set(num(r.id), f);
    }
  }
  return out;
}

/** Functions (name + file) of a response; frames of the same function at other lines merge. */
class FnTable {
  readonly names: string[] = [];
  readonly files: string[] = [];
  private readonly ids = new Map<string, number>();

  index(name: string, file: string): number {
    const key = `${name}\u0000${file}`;
    let i = this.ids.get(key);
    if (i === undefined) {
      i = this.names.length;
      this.names.push(name);
      this.files.push(file);
      this.ids.set(key, i);
    }
    return i;
  }

  get size() {
    return this.names.length;
  }
}

/** Stacks as function-index paths (root → leaf), in ascending stack id order. */
interface Paths {
  fns: FnTable;
  ids: number[];
  paths: Int32Array[];
}

async function loadPaths(ctx: MetricsDb, stackIds: Iterable<number>): Promise<Paths> {
  const ids = [...new Set(stackIds)].sort((a, b) => a - b);
  const stacks = await loadStacks(ctx, ids);
  const frameIds = new Set<number>();
  for (const s of stacks.values()) for (const f of s) frameIds.add(f);
  const frames = await loadFrames(ctx, frameIds);
  const fns = new FnTable();
  const fnOfFrame = new Map<number, number>();
  for (const [id, f] of frames) fnOfFrame.set(id, fns.index(f.name, f.file));
  const out: Paths = { fns, ids: [], paths: [] };
  for (const id of ids) {
    const s = stacks.get(id);
    if (!s) continue; // garbage collected (older than retention)
    const p = new Int32Array(s.length);
    for (let i = 0; i < s.length; i++) p[i] = fnOfFrame.get(s[i]!) ?? fns.index('[unknown]', '');
    out.ids.push(id);
    out.paths.push(p);
  }
  return out;
}

// ---------------------------------------------------------------- selection

interface Merged {
  /** stack id → summed value */
  values: Map<number, number>;
  profiles: number;
  durationMs: number;
  total: number;
  unit: string | null;
}

const col = (alias: string, name: string) => sql.raw(`${alias}.${name}`);

function dimFilters(sel: Pick<ProfileSelector, 'env' | 'version' | 'host'>, alias: string): SQL {
  const parts: SQL[] = [];
  if (sel.env) parts.push(sql` and ${col(alias, 'env')} = ${sel.env}`);
  if (sel.version) parts.push(sql` and ${col(alias, 'version')} = ${sel.version}`);
  if (sel.host) parts.push(sql` and ${col(alias, 'host')} = ${sel.host}`);
  return sql.join(parts, sql``);
}

const hasTags = (sel: Pick<ProfileSelector, 'tags'>) => !!sel.tags && Object.keys(sel.tags).length > 0;

/** Filters that only raw profile rows can answer (tags, upload id). */
function rawOnlyFilters(sel: Pick<ProfileSelector, 'tags' | 'uploadId'>, alias: string): SQL {
  const parts: SQL[] = [];
  if (hasTags(sel)) parts.push(sql` and ${col(alias, 'tags')} @> ${JSON.stringify(sel.tags)}::jsonb`);
  if (sel.uploadId) parts.push(sql` and ${col(alias, 'upload_id')} = ${sel.uploadId}::uuid`);
  return sql.join(parts, sql``);
}

const needsProfileJoin = (sel: ProfileSelector) => !!(sel.env || sel.version || sel.host || hasTags(sel) || sel.uploadId);

/**
 * Sums the selected profiles per stack. Complete hours of a range are read from the hourly rollups
 * (unless filtering by tags, upload or endpoint), the rest from raw profiles.
 */
async function mergeSelection(ctx: MetricsDb, sel: ProfileSelector): Promise<Merged> {
  const merged: Merged = { values: new Map(), profiles: 0, durationMs: 0, total: 0, unit: null };
  if (sel.endpoint) {
    const rows = await query<{ pid: unknown; data: unknown; d: unknown; unit: string }>(
      ctx,
      sql`select s.profile_id as pid, s.data, p.duration_ms as d, p.unit
        from profile_span_samples s join profiles p on p.id = s.profile_id
        where s.service = ${sel.service} and s.endpoint = ${sel.endpoint} and s.type = ${sel.type}
          and s.ts >= ${at(sel.from)} and s.ts < ${at(sel.to)}${dimFilters(sel, 'p')}${rawOnlyFilters(sel, 'p')}`,
    );
    const seen = new Set<number>();
    for (const r of rows) {
      merged.total += decodeInto(bytes(r.data), merged.values).total;
      merged.unit ??= r.unit;
      const id = num(r.pid);
      if (seen.has(id)) continue;
      seen.add(id);
      merged.profiles++;
      merged.durationMs += num(r.d);
    }
    return merged;
  }
  const c0 = Math.ceil(sel.from / HOUR) * HOUR;
  const c1 = Math.floor(sel.to / HOUR) * HOUR;
  const rollups = !hasTags(sel) && !sel.uploadId && c1 > c0;
  const raw = sql`select p.data, 1 as n, p.duration_ms as d, p.unit from profiles p
    where p.service = ${sel.service} and p.type = ${sel.type} and p.start >= ${at(sel.from)} and p.start < ${at(sel.to)}
      ${rollups ? sql`and not (p.rolled_up and p.start >= ${at(c0)} and p.start < ${at(c1)})` : sql``}${dimFilters(sel, 'p')}${rawOnlyFilters(sel, 'p')}`;
  const statement = rollups
    ? sql`${raw} union all select r.data, r.profiles as n, r.duration_ms as d, r.unit from profile_rollups r
        where r.service = ${sel.service} and r.type = ${sel.type} and r.bucket >= ${at(c0)} and r.bucket < ${at(c1)}${dimFilters(sel, 'r')}`
    : raw;
  for (const r of await query<{ data: unknown; n: unknown; d: unknown; unit: string }>(ctx, statement)) {
    merged.total += decodeInto(bytes(r.data), merged.values).total;
    merged.profiles += num(r.n);
    merged.durationMs += num(r.d);
    merged.unit ??= r.unit;
  }
  return merged;
}

function totals(m: Merged, div: number): ProfileTotals {
  return { profiles: m.profiles, durationMs: round2(m.durationMs), total: round2(m.total / div) };
}

function typeInfo(type: string, unit: string | null) {
  const info = profileTypeInfo(type, unit ?? 'count');
  return { unit: unit ?? info.unit, aggregation: info.aggregation };
}

// ---------------------------------------------------------------- call trees

/** A prefix tree of stacks with `cols` value columns (1 for flame graphs, 2 for diffs). */
class CallTree {
  readonly fn: number[] = [-1];
  readonly parent: number[] = [-1];
  readonly kids: Array<Map<number, number> | undefined> = [undefined];
  readonly self: number[][];
  readonly total: number[][];

  constructor(readonly cols: number) {
    this.self = Array.from({ length: cols }, () => [0]);
    this.total = Array.from({ length: cols }, () => [0]);
  }

  get size() {
    return this.fn.length;
  }

  add(path: ArrayLike<number>, column: number, value: number) {
    const total = this.total[column]!;
    let node = 0;
    total[0] += value;
    for (let i = 0; i < path.length; i++) {
      const f = path[i]!;
      let kids = this.kids[node];
      if (!kids) this.kids[node] = kids = new Map();
      let c = kids.get(f);
      if (c === undefined) {
        c = this.fn.length;
        this.fn.push(f);
        this.parent.push(node);
        this.kids.push(undefined);
        for (let k = 0; k < this.cols; k++) {
          this.self[k]!.push(0);
          this.total[k]!.push(0);
        }
        kids.set(f, c);
      }
      total[c] += value;
      node = c;
    }
    this.self[column]![node] += value;
  }
}

interface Emitted {
  /** Tree node per output node, or -1 for an "[other]" node. */
  src: number[];
  parent: number[];
  /** For "[other]" nodes: the tree node whose pruned children it stands for (else -1). */
  otherOf: number[];
  keep: Uint8Array;
  kids: Array<number[] | undefined>;
}

/**
 * Pre-order output of a call tree with siblings sorted by importance, pruned to about `maxNodes`:
 * the most important nodes are kept (importance never grows from a parent to its children, so the
 * kept set is a tree) and each parent's pruned children are folded into one "[other]" child.
 */
function emitTree(tree: CallTree, maxNodes: number, imp: Float64Array, fns: FnTable): Emitted {
  const n = tree.size;
  const kids: Array<number[] | undefined> = new Array(n);
  const names = fns.names;
  for (let i = 0; i < n; i++) {
    const m = tree.kids[i];
    if (!m) continue;
    kids[i] = [...m.values()].sort((a, b) => {
      const d = imp[b]! - imp[a]!;
      if (d) return d;
      const na = names[tree.fn[a]!]!;
      const nb = names[tree.fn[b]!]!;
      return na < nb ? -1 : na > nb ? 1 : a - b;
    });
  }
  const sorted = Float64Array.from(imp).sort().reverse();
  const mark = (budget: number): Uint8Array => {
    const keep = new Uint8Array(n);
    if (budget >= n) return keep.fill(1);
    const thr = sorted[budget - 1]!;
    let ties = budget - sorted.indexOf(thr);
    const st = [0];
    while (st.length) {
      const v = st.pop()!;
      let k = v === 0;
      if (imp[v]! > thr) k = true;
      else if (imp[v] === thr && ties > 0) {
        ties--;
        k = true;
      }
      if (!k) continue;
      keep[v] = 1;
      const ks = kids[v];
      if (ks) for (let j = ks.length - 1; j >= 0; j--) st.push(ks[j]!);
    }
    return keep;
  };
  const size = (keep: Uint8Array) => {
    let kept = 0;
    let others = 0;
    for (let v = 0; v < n; v++) {
      if (!keep[v]) continue;
      kept++;
      if (kids[v]?.some((k) => !keep[k])) others++;
    }
    return kept + others;
  };
  let budget = Math.max(1, Math.min(maxNodes, n));
  let keep = mark(budget);
  for (let i = 0; i < 8 && budget > 1; i++) {
    const s = size(keep);
    if (s <= maxNodes) break;
    budget = Math.max(1, budget - (s - maxNodes));
    keep = mark(budget);
  }
  const out: Emitted = { src: [], parent: [], otherOf: [], keep, kids };
  const stNode = [0];
  const stParent = [-1];
  while (stNode.length) {
    const v = stNode.pop()!;
    const p = stParent.pop()!;
    const idx = out.src.length;
    out.parent.push(p);
    if (v < 0) {
      out.src.push(-1);
      out.otherOf.push(-v - 1);
      continue;
    }
    out.src.push(v);
    out.otherOf.push(-1);
    const ks = kids[v];
    if (!ks) continue;
    if (ks.some((k) => !keep[k])) {
      stNode.push(-(v + 1));
      stParent.push(idx);
    }
    for (let j = ks.length - 1; j >= 0; j--) {
      if (!keep[ks[j]!]) continue;
      stNode.push(ks[j]!);
      stParent.push(idx);
    }
  }
  return out;
}

/** Output node values for one value column (pruned children summed into "[other]"). */
function emittedValues(tree: CallTree, e: Emitted, column: number, div: number): { self: number[]; total: number[] } {
  const selfCol = tree.self[column]!;
  const totalCol = tree.total[column]!;
  const self: number[] = [];
  const total: number[] = [];
  for (let i = 0; i < e.src.length; i++) {
    const v = e.src[i]!;
    if (v >= 0) {
      self.push(round2(selfCol[v]! / div));
      total.push(round2(totalCol[v]! / div));
      continue;
    }
    let sum = 0;
    for (const k of e.kids[e.otherOf[i]!] ?? []) if (!e.keep[k]) sum += totalCol[k]!;
    self.push(round2(sum / div));
    total.push(round2(sum / div));
  }
  return { self, total };
}

/** Names, files and function indices of the output nodes. */
function emittedFns(tree: CallTree, e: Emitted, fns: FnTable): Pick<FlameTree, 'names' | 'files' | 'fn' | 'parent'> {
  const outFns = new FnTable();
  const fn = e.src.map((v) => (v === 0 ? outFns.index(ROOT, '') : v < 0 ? outFns.index(OTHER, '') : outFns.index(fns.names[tree.fn[v]!]!, fns.files[tree.fn[v]!]!)));
  return { names: outFns.names, files: outFns.files, fn, parent: e.parent };
}

function flameTree(tree: CallTree, fns: FnTable, maxNodes: number, div: number): { tree: FlameTree; totalNodes: number } {
  const total = tree.total[0]!;
  const imp = Float64Array.from(total);
  const e = emitTree(tree, maxNodes, imp, fns);
  const values = emittedValues(tree, e, 0, div);
  return { tree: { ...emittedFns(tree, e, fns), self: values.self, total: values.total }, totalNodes: tree.size };
}

/** Self and total (recursion counted once) per function. */
function functionTotals(paths: Int32Array[], values: ArrayLike<number>, nFns: number): { self: Float64Array; total: Float64Array } {
  const self = new Float64Array(nFns);
  const total = new Float64Array(nFns);
  const stamp = new Int32Array(nFns).fill(-1);
  for (let s = 0; s < paths.length; s++) {
    const p = paths[s]!;
    const v = values[s]!;
    if (!p.length || !v) continue;
    self[p[p.length - 1]!] += v;
    for (let i = 0; i < p.length; i++) {
      const f = p[i]!;
      if (stamp[f] === s) continue;
      stamp[f] = s;
      total[f] += v;
    }
  }
  return { self, total };
}

function topList(fns: FnTable, t: { self: Float64Array; total: Float64Array }, div: number, opts: { sort?: 'self' | 'total' | 'name'; limit: number; search?: string }): TopFunction[] {
  const needle = opts.search?.trim().toLowerCase();
  const idx: number[] = [];
  for (let f = 0; f < fns.size; f++) {
    if (!t.total[f]) continue;
    if (needle && !fns.names[f]!.toLowerCase().includes(needle) && !fns.files[f]!.toLowerCase().includes(needle)) continue;
    idx.push(f);
  }
  const sort = opts.sort ?? 'self';
  idx.sort((a, b) =>
    sort === 'name' ? fns.names[a]!.localeCompare(fns.names[b]!) || t.self[b]! - t.self[a]! : sort === 'total' ? t.total[b]! - t.total[a]! || t.self[b]! - t.self[a]! : t.self[b]! - t.self[a]! || t.total[b]! - t.total[a]!,
  );
  return idx.slice(0, opts.limit).map((f) => ({ name: fns.names[f]!, file: fns.files[f]!, self: round2(t.self[f]! / div), total: round2(t.total[f]! / div) }));
}

function focusPath(path: Int32Array, focus: Set<number>, mode: FocusMode): Int32Array | null {
  for (let i = 0; i < path.length; i++) {
    if (!focus.has(path[i]!)) continue;
    return mode === 'callers' ? path.slice(0, i + 1).reverse() : path.slice(i);
  }
  return null;
}

// ---------------------------------------------------------------- flame graph, top functions, diff

export async function flameGraph(ctx: MetricsDb, req: FlameGraphRequest): Promise<FlameGraphResponse> {
  const t0 = performance.now();
  const merged = await mergeSelection(ctx, req);
  const { unit, aggregation } = typeInfo(req.type, merged.unit);
  const div = aggregation === 'avg' ? Math.max(1, merged.profiles) : 1;
  const { fns, ids, paths } = await loadPaths(ctx, merged.values.keys());
  const values = ids.map((id) => merged.values.get(id)!);
  const top = topList(fns, functionTotals(paths, values, fns.size), div, { limit: 100 });
  const tree = new CallTree(1);
  let focusTotal: number | null = null;
  const focusName = req.focus?.trim();
  if (focusName) {
    const focus = new Set<number>();
    for (let f = 0; f < fns.size; f++) if (fns.names[f] === focusName) focus.add(f);
    focusTotal = 0;
    for (let s = 0; s < paths.length; s++) {
      const p = focusPath(paths[s]!, focus, req.focusMode ?? 'callees');
      if (!p) continue;
      tree.add(p, 0, values[s]!);
      focusTotal += values[s]!;
    }
    focusTotal = round2(focusTotal / div);
  } else {
    for (let s = 0; s < paths.length; s++) tree.add(paths[s]!, 0, values[s]!);
  }
  const maxNodes = Math.min(MAX_NODES, Math.max(10, req.maxNodes ?? DEFAULT_MAX_NODES));
  const built = flameTree(tree, fns, maxNodes, div);
  return {
    ...totals(merged, div),
    type: req.type,
    unit,
    aggregation,
    from: req.from,
    to: req.to,
    tree: built.tree,
    totalNodes: built.totalNodes,
    focusTotal,
    top,
    tookMs: Math.round(performance.now() - t0),
  };
}

export async function topFunctions(ctx: MetricsDb, req: TopFunctionsRequest): Promise<TopFunctionsResponse> {
  const merged = await mergeSelection(ctx, req);
  const { unit, aggregation } = typeInfo(req.type, merged.unit);
  const div = aggregation === 'avg' ? Math.max(1, merged.profiles) : 1;
  const { fns, ids, paths } = await loadPaths(ctx, merged.values.keys());
  const values = ids.map((id) => merged.values.get(id)!);
  const functions = topList(fns, functionTotals(paths, values, fns.size), div, { sort: req.sort, limit: Math.min(1000, Math.max(1, req.limit ?? 100)), search: req.search });
  return { ...totals(merged, div), type: req.type, unit, aggregation, functions };
}

export async function diffProfiles(ctx: MetricsDb, req: DiffRequest): Promise<DiffResponse> {
  const t0 = performance.now();
  if (req.a.type !== req.b.type) throw badRequest('Both sides of a comparison must use the same profile type');
  const [a, b] = await Promise.all([mergeSelection(ctx, req.a), mergeSelection(ctx, req.b)]);
  const { unit, aggregation } = typeInfo(req.a.type, a.unit ?? b.unit);
  const divA = aggregation === 'avg' ? Math.max(1, a.profiles) : 1;
  const divB = aggregation === 'avg' ? Math.max(1, b.profiles) : 1;
  const { fns, ids, paths } = await loadPaths(ctx, [...a.values.keys(), ...b.values.keys()]);
  const va = ids.map((id) => (a.values.get(id) ?? 0) / divA);
  const vb = ids.map((id) => (b.values.get(id) ?? 0) / divB);
  const tree = new CallTree(2);
  for (let s = 0; s < paths.length; s++) {
    if (va[s]) tree.add(paths[s]!, 0, va[s]!);
    if (vb[s]) tree.add(paths[s]!, 1, vb[s]!);
  }
  const sumA = tree.total[0]![0]! || 1;
  const sumB = tree.total[1]![0]! || 1;
  const imp = new Float64Array(tree.size);
  for (let i = 0; i < tree.size; i++) imp[i] = Math.max(tree.total[0]![i]! / sumA, tree.total[1]![i]! / sumB);
  const maxNodes = Math.min(MAX_NODES, Math.max(10, req.maxNodes ?? DEFAULT_MAX_NODES));
  const e = emitTree(tree, maxNodes, imp, fns);
  const A = emittedValues(tree, e, 0, 1);
  const B = emittedValues(tree, e, 1, 1);

  const fa = functionTotals(paths, va, fns.size);
  const fb = functionTotals(paths, vb, fns.size);
  const changes: FunctionChange[] = [];
  for (let f = 0; f < fns.size; f++) {
    if (!fa.self[f] && !fb.self[f]) continue;
    const selfShareA = fa.self[f]! / sumA;
    const selfShareB = fb.self[f]! / sumB;
    changes.push({
      name: fns.names[f]!,
      file: fns.files[f]!,
      selfA: round2(fa.self[f]!),
      selfB: round2(fb.self[f]!),
      totalA: round2(fa.total[f]!),
      totalB: round2(fb.total[f]!),
      selfShareA,
      selfShareB,
      delta: selfShareB - selfShareA,
    });
  }
  const regressions = changes
    .filter((c) => c.delta > 0)
    .sort((x, y) => y.delta - x.delta)
    .slice(0, 50);
  const improvements = changes
    .filter((c) => c.delta < 0)
    .sort((x, y) => x.delta - y.delta)
    .slice(0, 50);
  return {
    type: req.a.type,
    unit,
    aggregation,
    a: totals(a, divA),
    b: totals(b, divB),
    tree: { ...emittedFns(tree, e, fns), selfA: A.self, totalA: A.total, selfB: B.self, totalB: B.total },
    totalNodes: tree.size,
    regressions,
    improvements,
    tookMs: Math.round(performance.now() - t0),
  };
}

// ---------------------------------------------------------------- timeline

const NICE_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440].map((m) => m * MINUTE);

/** A step giving about `points` buckets (never below one minute: profiles cover ~60 s each). */
export function timelineStep(rangeMs: number, points = 120): number {
  const raw = rangeMs / points;
  return NICE_STEPS.find((s) => s >= raw) ?? Math.ceil(raw / DAY) * DAY;
}

/** What timeline values mean for a type: per-second rates for `sum` types, the unit for `avg` ones. */
export function timelineValueUnit(unit: string, aggregation: 'sum' | 'avg'): string {
  if (aggregation === 'avg') return unit;
  if (unit === 'nanoseconds') return 'cores';
  if (unit === 'bytes') return 'bytes/s';
  if (unit === 'count') return '/s';
  return `${unit}/s`;
}

/**
 * Converts one bucket: `sum` types become a rate over the bucket (`span` ms; CPU nanoseconds per
 * second = cores), `avg` types the average snapshot summed across hosts.
 */
export function timelineValue(total: number, profiles: number, hosts: number, spanMs: number, unit: string, aggregation: 'sum' | 'avg'): number {
  if (aggregation === 'avg') return total / Math.max(1, profiles / Math.max(1, hosts));
  const perSecond = total / (Math.max(1, spanMs) / 1000);
  return unit === 'nanoseconds' ? perSecond / 1e9 : perSecond;
}

export async function profileTimeline(ctx: MetricsDb, req: ProfileSelector & { groupBy?: TimelineGroupBy; step?: number }): Promise<TimelineResponse> {
  const step = Math.max(MINUTE, req.step ?? timelineStep(req.to - req.from));
  const from = Math.floor(req.from / step) * step;
  const groupBy = req.groupBy ?? 'none';
  const key = groupBy === 'none' ? sql`''` : col('p', groupBy);
  const bucket = (c: SQL) => sql`floor(extract(epoch from ${c})::float8 * 1000 / ${step}::float8) * ${step}::float8`;
  const rows = req.endpoint
    ? await query<{ b: unknown; k: string; total: unknown; n: unknown; hosts: unknown; unit: string }>(
        ctx,
        sql`select ${bucket(sql`s.ts`)} as b, ${key} as k, sum(s.total)::float8 as total, count(distinct s.profile_id)::int as n,
            count(distinct p.host)::int as hosts, max(p.unit) as unit
          from profile_span_samples s join profiles p on p.id = s.profile_id
          where s.service = ${req.service} and s.type = ${req.type} and s.endpoint = ${req.endpoint} and s.ts >= ${at(from)} and s.ts < ${at(req.to)}
            ${dimFilters(req, 'p')}${rawOnlyFilters(req, 'p')}
          group by 1, 2`,
      )
    : await query<{ b: unknown; k: string; total: unknown; n: unknown; hosts: unknown; unit: string }>(
        ctx,
        sql`select ${bucket(sql`p.start`)} as b, ${key} as k, sum(p.total)::float8 as total, count(*)::int as n,
            count(distinct p.host)::int as hosts, max(p.unit) as unit
          from profiles p
          where p.service = ${req.service} and p.type = ${req.type} and p.start >= ${at(from)} and p.start < ${at(req.to)}
            ${dimFilters(req, 'p')}${rawOnlyFilters(req, 'p')}
          group by 1, 2`,
      );
  const { unit, aggregation } = typeInfo(req.type, rows[0]?.unit ?? null);
  const byKey = new Map<string, Map<number, number>>();
  const sums = new Map<string, number>();
  for (const r of rows) {
    const b = num(r.b);
    const spanMs = Math.min(step, Math.max(MINUTE, req.to - b));
    const v = timelineValue(num(r.total), num(r.n), num(r.hosts), spanMs, unit, aggregation);
    let m = byKey.get(r.k);
    if (!m) byKey.set(r.k, (m = new Map()));
    m.set(b, (m.get(b) ?? 0) + v);
    sums.set(r.k, (sums.get(r.k) ?? 0) + v);
  }
  const keys = [...sums.keys()].sort((x, y) => sums.get(y)! - sums.get(x)! || x.localeCompare(y));
  const shown = keys.slice(0, MAX_TIMELINE_SERIES);
  const rest = keys.slice(MAX_TIMELINE_SERIES);
  const toSeries = (k: string, m: Map<number, number>): TimelineSeries => {
    const points = [...m.entries()].sort((x, y) => x[0] - y[0]).map(([b, v]) => [b, round4(v)] as [number, number]);
    return { key: k, points, avg: round4(points.reduce((s, p) => s + p[1], 0) / Math.max(1, points.length)) };
  };
  const series = shown.map((k) => toSeries(k, byKey.get(k)!));
  if (rest.length) {
    const other = new Map<number, number>();
    for (const k of rest) for (const [b, v] of byKey.get(k)!) other.set(b, (other.get(b) ?? 0) + v);
    series.push(toSeries('other', other));
  }
  return { type: req.type, unit, aggregation, step, valueUnit: timelineValueUnit(unit, aggregation), series };
}

// ---------------------------------------------------------------- services and uploads

export async function profiledServices(ctx: MetricsDb, opts: { from: number; to: number }): Promise<ProfileServicesResponse> {
  const rows = await query<{ service: string; type: string; unit: string; runtime: string; env: string; version: string; host: string; n: unknown; first: unknown; last: unknown }>(
    ctx,
    sql`select service, type, unit, runtime, env, version, host, count(*)::int as n,
        (extract(epoch from min(start)) * 1000)::float8 as first, (extract(epoch from max(start)) * 1000)::float8 as last
      from profiles where start >= ${at(opts.from)} and start < ${at(opts.to)}
      group by service, type, unit, runtime, env, version, host`,
  );
  interface Acc {
    s: ProfiledService;
    types: Map<string, ProfiledService['types'][number]>;
    runtimes: Map<string, number>;
    envs: Set<string>;
    versions: Map<string, ProfiledService['versions'][number]>;
    hosts: Set<string>;
    seenTypes: Set<string>;
  }
  const acc = new Map<string, Acc>();
  for (const r of rows) {
    let a = acc.get(r.service);
    if (!a) {
      a = {
        s: { service: r.service, runtime: '', profiles: 0, lastSeen: 0, types: [], envs: [], versions: [], hosts: [] },
        types: new Map(),
        runtimes: new Map(),
        envs: new Set(),
        versions: new Map(),
        hosts: new Set(),
        seenTypes: new Set(),
      };
      acc.set(r.service, a);
    }
    const n = num(r.n);
    const first = num(r.first);
    const last = num(r.last);
    a.s.lastSeen = Math.max(a.s.lastSeen, last);
    const t = a.types.get(r.type) ?? { type: r.type, unit: r.unit, profiles: 0, lastSeen: 0 };
    t.profiles += n;
    t.lastSeen = Math.max(t.lastSeen, last);
    a.types.set(r.type, t);
    if (r.runtime) a.runtimes.set(r.runtime, (a.runtimes.get(r.runtime) ?? 0) + n);
    if (r.env) a.envs.add(r.env);
    if (r.host && a.hosts.size < 500) a.hosts.add(r.host);
    if (r.version) {
      const v = a.versions.get(r.version) ?? { version: r.version, firstSeen: first, lastSeen: last, profiles: 0 };
      v.firstSeen = Math.min(v.firstSeen, first);
      v.lastSeen = Math.max(v.lastSeen, last);
      v.profiles += n;
      a.versions.set(r.version, v);
    }
  }
  const services = [...acc.values()].map((a) => {
    const types = [...a.types.values()].sort((x, y) => typeOrder(x.type) - typeOrder(y.type) || x.type.localeCompare(y.type));
    // An upload stores one row per type: count uploads by the most common type.
    const profiles = Math.max(0, ...types.map((t) => t.profiles));
    return {
      ...a.s,
      profiles,
      runtime: [...a.runtimes.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? '',
      types,
      envs: [...a.envs].sort(),
      versions: [...a.versions.values()].sort((x, y) => x.firstSeen - y.firstSeen),
      hosts: [...a.hosts].sort(),
    };
  });
  services.sort((x, y) => x.service.localeCompare(y.service));
  return { services };
}

const TYPE_ORDER = ['cpu', 'wall', 'alloc-space', 'alloc-objects', 'inuse-space', 'inuse-objects', 'lock-time', 'lock-count', 'block-time', 'block-count', 'exceptions', 'goroutines', 'threads'];
function typeOrder(type: string): number {
  const i = TYPE_ORDER.indexOf(type);
  return i < 0 ? TYPE_ORDER.length : i;
}

export interface ProfileListRequest {
  from: number;
  to: number;
  service?: string;
  type?: string;
  env?: string;
  version?: string;
  host?: string;
  limit?: number;
  cursor?: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Uploads, newest first (each with its profile types). */
export async function listProfileUploads(ctx: MetricsDb, req: ProfileListRequest): Promise<ProfileListResponse> {
  const limit = Math.min(200, Math.max(1, req.limit ?? 50));
  const where: SQL[] = [sql`p.start >= ${at(req.from)}`, sql`p.start < ${at(req.to)}`];
  if (req.service) where.push(sql`p.service = ${req.service}`);
  if (req.type) where.push(sql`p.type = ${req.type}`);
  if (req.env) where.push(sql`p.env = ${req.env}`);
  if (req.version) where.push(sql`p.version = ${req.version}`);
  if (req.host) where.push(sql`p.host = ${req.host}`);
  if (req.cursor) {
    const m = /^(\d+):(.+)$/.exec(req.cursor);
    if (!m || !UUID_RE.test(m[2]!)) throw badRequest('Invalid cursor');
    where.push(sql`(p.start, p.upload_id) < (${at(Number(m[1]))}, ${m[2]}::uuid)`);
  }
  const heads = await query<{ id: string; start: unknown }>(
    ctx,
    sql`select p.upload_id::text as id, (extract(epoch from p.start) * 1000)::float8 as start from profiles p
      where ${sql.join(where, sql` and `)}
      group by p.upload_id, p.start order by p.start desc, p.upload_id desc limit ${limit + 1}`,
  );
  const page = heads.slice(0, limit);
  const nextCursor = heads.length > limit ? `${Math.round(num(page[page.length - 1]!.start))}:${page[page.length - 1]!.id}` : null;
  if (!page.length) return { uploads: [], nextCursor };
  const rows = await query<{
    id: unknown;
    upload_id: string;
    service: string;
    env: string;
    version: string;
    host: string;
    runtime: string;
    source: string;
    start: unknown;
    duration_ms: unknown;
    size_bytes: unknown;
    tags: Record<string, string> | string | null;
    type: string;
    unit: string;
    total: unknown;
    stacks: unknown;
    samples: unknown;
  }>(
    ctx,
    sql`select p.id, p.upload_id::text as upload_id, p.service, p.env, p.version, p.host, p.runtime, p.source,
        (extract(epoch from p.start) * 1000)::float8 as start, p.duration_ms, p.size_bytes, p.tags, p.type, p.unit, p.total, p.stacks, p.samples
      from profiles p where p.upload_id = any(string_to_array(${page.map((h) => h.id).join(',')}, ',')::uuid[])
      order by p.id`,
  );
  const byId = new Map<string, ProfileUpload>();
  for (const r of rows) {
    let u = byId.get(r.upload_id);
    if (!u) {
      u = {
        uploadId: r.upload_id,
        service: r.service,
        env: r.env,
        version: r.version,
        host: r.host,
        runtime: r.runtime,
        source: r.source,
        start: Math.round(num(r.start)),
        durationMs: num(r.duration_ms),
        sizeBytes: num(r.size_bytes),
        tags: typeof r.tags === 'string' ? (JSON.parse(r.tags) as Record<string, string>) : (r.tags ?? {}),
        profiles: [],
      };
      byId.set(r.upload_id, u);
    }
    u.profiles.push({ id: num(r.id), type: r.type, unit: r.unit, total: num(r.total), stacks: num(r.stacks), samples: num(r.samples) });
  }
  for (const u of byId.values()) u.profiles.sort((x, y) => typeOrder(x.type) - typeOrder(y.type));
  return { uploads: page.map((h) => byId.get(h.id)).filter((u): u is ProfileUpload => !!u), nextCursor };
}

// ---------------------------------------------------------------- downloads

export interface ProfileDownload {
  filename: string;
  body: Buffer;
}

const fileSafe = (s: string) => s.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'profile';
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');

async function exportSamples(ctx: MetricsDb, columns: Array<Map<number, number>>): Promise<PprofExport['samples']> {
  const ids = new Set<number>();
  for (const m of columns) for (const id of m.keys()) ids.add(id);
  const sorted = [...ids].sort((a, b) => a - b);
  const stacks = await loadStacks(ctx, sorted);
  const frameIds = new Set<number>();
  for (const s of stacks.values()) for (const f of s) frameIds.add(f);
  const frames = await loadFrames(ctx, frameIds);
  const unknown: LocalFrame = { name: '[unknown]', file: '', line: 0 };
  const samples: PprofExport['samples'] = [];
  for (const id of sorted) {
    const s = stacks.get(id);
    if (!s) continue;
    samples.push({ frames: [...s].map((f) => frames.get(f) ?? unknown), values: columns.map((m) => m.get(id) ?? 0) });
  }
  return samples;
}

/** One upload as a gzipped pprof with a sample type per stored profile type. */
export async function downloadUpload(ctx: MetricsDb, uploadId: string): Promise<ProfileDownload | null> {
  if (!UUID_RE.test(uploadId)) throw badRequest('Invalid upload id');
  const rows = await query<{ type: string; unit: string; period: unknown; data: unknown; service: string; start: unknown; duration_ms: unknown }>(
    ctx,
    sql`select type, unit, period, data, service, (extract(epoch from start) * 1000)::float8 as start, duration_ms from profiles where upload_id = ${uploadId}::uuid order by id`,
  );
  if (!rows.length) return null;
  const columns = rows.map((r) => {
    const m = new Map<number, number>();
    decodeInto(bytes(r.data), m);
    return m;
  });
  const cpu = rows.find((r) => r.type === 'cpu' && num(r.period) > 0);
  const startMs = Math.round(num(rows[0]!.start));
  const body = encodePprof({
    sampleTypes: rows.map((r) => ({ type: r.type, unit: r.unit })),
    samples: await exportSamples(ctx, columns),
    startMs,
    durationMs: num(rows[0]!.duration_ms),
    period: cpu ? { type: 'cpu', unit: 'nanoseconds', value: num(cpu.period) } : null,
    comments: [`Opsvorn upload ${uploadId}`],
  });
  return { filename: `${fileSafe(rows[0]!.service)}-${stamp(startMs)}.pb.gz`, body };
}

/** The merged selection as a single-type gzipped pprof. */
export async function downloadMerged(ctx: MetricsDb, sel: ProfileSelector): Promise<ProfileDownload> {
  const merged = await mergeSelection(ctx, sel);
  const { unit, aggregation } = typeInfo(sel.type, merged.unit);
  const div = aggregation === 'avg' ? Math.max(1, merged.profiles) : 1;
  const column = new Map<number, number>();
  for (const [id, v] of merged.values) column.set(id, v / div);
  const body = encodePprof({
    sampleTypes: [{ type: sel.type, unit }],
    samples: await exportSamples(ctx, [column]),
    startMs: sel.from,
    durationMs: sel.to - sel.from,
    comments: [`Opsvorn: ${merged.profiles} ${sel.type} profiles of ${sel.service} merged (${aggregation === 'avg' ? 'average' : 'sum'})`],
  });
  return { filename: `${fileSafe(sel.service)}-${fileSafe(sel.type)}-${stamp(sel.from)}.pb.gz`, body };
}

// ---------------------------------------------------------------- endpoints and code hotspots

export async function profileEndpoints(ctx: MetricsDb, sel: Omit<ProfileSelector, 'endpoint'> & { limit?: number }): Promise<EndpointsResponse> {
  const limit = Math.min(500, Math.max(1, sel.limit ?? 50));
  const join = needsProfileJoin(sel) ? sql`join profiles p on p.id = s.profile_id` : sql``;
  const rows = await query<{ endpoint: string; total: unknown; requests: unknown; all_total: unknown }>(
    ctx,
    sql`select s.endpoint, sum(s.total)::float8 as total, count(distinct nullif(s.root_span_id, ''))::int as requests,
        (sum(sum(s.total)) over ())::float8 as all_total
      from profile_span_samples s ${join}
      where s.service = ${sel.service} and s.type = ${sel.type} and s.ts >= ${at(sel.from)} and s.ts < ${at(sel.to)} and s.endpoint <> ''
        ${needsProfileJoin(sel) ? sql`${dimFilters(sel, 'p')}${rawOnlyFilters(sel, 'p')}` : sql``}
      group by s.endpoint order by total desc, s.endpoint limit ${limit}`,
  );
  const total = num(rows[0]?.all_total);
  return {
    type: sel.type,
    unit: profileTypeInfo(sel.type).unit,
    total: round2(total),
    endpoints: rows.map((r) => ({ endpoint: r.endpoint, total: round2(num(r.total)), share: total ? num(r.total) / total : 0, requests: num(r.requests) })),
  };
}

const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const MAX_HOTSPOT_SPANS = 2000;

/**
 * Samples attributed to a span. Entry spans (local roots) include every sample of the request in
 * that service (dd-trace "local root span id"); other spans include their own samples and those of
 * their same-service descendants. Without the trace, samples labelled with the span id (as active
 * or root span) are used.
 */
export async function spanHotspots(ctx: MetricsDb, spanIdRaw: string, opts: { traceId?: string | null; type?: string | null; maxNodes?: number } = {}): Promise<SpanHotspotsResponse> {
  const spanId = normalizeSpanHex(spanIdRaw);
  if (!spanId) throw badRequest('Invalid span id (expected 16 hex characters)');
  const traceId = opts.traceId ? opts.traceId.toLowerCase().padStart(32, '0') : null;
  if (traceId && !TRACE_ID_RE.test(traceId)) throw badRequest('Invalid trace id (expected 32 hex characters)');

  let scope: HotspotScope = 'span';
  let service: string | null = null;
  let endpoint: string | null = null;
  let where: SQL = sql`(s.span_id = ${spanId} or s.root_span_id = ${spanId})`;
  if (traceId) {
    const spans = await query<{ span_id: string; parent_span_id: string | null; service: string; resource: string; is_entry: boolean }>(
      ctx,
      sql`select span_id, parent_span_id, service, resource, is_entry from spans where trace_id = ${traceId} limit 20000`,
    );
    const span = spans.find((s) => s.span_id === spanId);
    if (span) {
      service = span.service;
      if (span.is_entry) {
        scope = 'root';
        endpoint = span.resource;
        where = sql`(s.root_span_id = ${spanId} or s.span_id = ${spanId})`;
      } else {
        const kids = new Map<string, string[]>();
        for (const s of spans) {
          if (!s.parent_span_id || s.service !== span.service) continue;
          const list = kids.get(s.parent_span_id);
          if (list) list.push(s.span_id);
          else kids.set(s.parent_span_id, [s.span_id]);
        }
        const ids = [spanId];
        for (let i = 0; i < ids.length && ids.length < MAX_HOTSPOT_SPANS; i++) for (const k of kids.get(ids[i]!) ?? []) ids.push(k);
        scope = ids.length > 1 ? 'children' : 'span';
        where = sql`s.span_id = any(string_to_array(${ids.slice(0, MAX_HOTSPOT_SPANS).join(',')}, ','))`;
      }
    }
  }
  const rows = await query<{ type: string; unit: string | null; total: unknown; data: unknown; service: string; endpoint: string; span_id: string }>(
    ctx,
    sql`select s.type, p.unit, s.total, s.data, s.service, s.endpoint, s.span_id
      from profile_span_samples s left join profiles p on p.id = s.profile_id
      where ${where} limit 20000`,
  );
  const byType = new Map<string, { unit: string; total: number; rows: typeof rows }>();
  const spanIds = new Set<string>();
  for (const r of rows) {
    service ??= r.service;
    if (!endpoint && r.endpoint) endpoint = r.endpoint;
    if (r.span_id) spanIds.add(r.span_id);
    const t = byType.get(r.type) ?? { unit: r.unit ?? profileTypeInfo(r.type).unit, total: 0, rows: [] };
    t.total += num(r.total);
    t.rows.push(r);
    byType.set(r.type, t);
  }
  const types = [...byType.entries()].map(([type, t]) => ({ type, unit: t.unit, total: round2(t.total) })).sort((x, y) => y.total - x.total);
  const chosen =
    (opts.type && byType.has(opts.type) ? opts.type : null) ?? (byType.has('cpu') ? 'cpu' : byType.has('wall') ? 'wall' : (types[0]?.type ?? null));
  const base: SpanHotspotsResponse = { spanId, service, endpoint, scope, spans: spanIds.size, types, type: chosen, unit: null, total: 0, tree: null, top: [] };
  if (!chosen) return base;
  const t = byType.get(chosen)!;
  const merged = new Map<number, number>();
  for (const r of t.rows) decodeInto(bytes(r.data), merged);
  const { fns, ids, paths } = await loadPaths(ctx, merged.keys());
  const values = ids.map((id) => merged.get(id)!);
  const tree = new CallTree(1);
  for (let s = 0; s < paths.length; s++) tree.add(paths[s]!, 0, values[s]!);
  const built = flameTree(tree, fns, Math.min(MAX_NODES, Math.max(10, opts.maxNodes ?? HOTSPOT_MAX_NODES)), 1);
  return {
    ...base,
    unit: t.unit,
    total: round2(t.total),
    tree: built.tree,
    top: topList(fns, functionTotals(paths, values, fns.size), 1, { limit: 20 }),
  };
}

function normalizeSpanHex(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (SPAN_ID_RE.test(s)) return s;
  if (/^[0-9a-f]{1,15}$/.test(s)) return s.padStart(16, '0');
  return null;
}
