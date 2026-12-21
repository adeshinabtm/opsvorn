// Pure helpers for the profiler UI: value formatting, frame colours by package, and the flame-graph
// layout model (the server's pre-order columns → x offsets, depths and subtree ranges). Kept free of
// React so the canvas can redraw 20k-node trees on every mouse move.
import type { DiffTree, FlameTree } from '@shared/profiling';
import { formatBytes, formatCompact } from '../../lib/format';

// ---------------------------------------------------------------- formatting

const sig = (v: number) => (Math.abs(v) >= 100 ? String(Math.round(v)) : String(Number(v.toPrecision(3))));

/** 840 ns, 12.4 µs, 3.2 ms, 1.24 s, 4.5 min, 2.1 h */
export function formatNanos(ns: number): string {
  if (!Number.isFinite(ns)) return '—';
  const a = Math.abs(ns);
  if (a === 0) return '0';
  if (a < 1e3) return `${Math.round(ns)} ns`;
  if (a < 1e6) return `${sig(ns / 1e3)} µs`;
  if (a < 1e9) return `${sig(ns / 1e6)} ms`;
  if (a < 60e9) return `${sig(ns / 1e9)} s`;
  if (a < 3600e9) return `${sig(ns / 60e9)} min`;
  return `${sig(ns / 3600e9)} h`;
}

/** A profile value in its unit (nanoseconds, bytes, count or a profiler-specific unit). */
export function formatValue(v: number, unit: string | null | undefined): string {
  if (!Number.isFinite(v)) return '—';
  if (unit === 'nanoseconds') return formatNanos(v);
  if (unit === 'bytes') return formatBytes(v);
  if (!unit || unit === 'count' || unit === 'samples') return formatCompact(v);
  return `${formatCompact(v)} ${unit}`;
}

/** Timeline values (see TimelineResponse.valueUnit); short enough for a chart axis. */
export function formatRate(v: number, valueUnit: string): string {
  if (!Number.isFinite(v)) return '—';
  switch (valueUnit) {
    case 'cores':
      // Three significant digits keep the chart's nice ticks exact (0.0075, 0.015, 0.0225).
      return v === 0 ? '0' : Math.abs(v) >= 1000 ? formatCompact(v) : String(Number(v.toPrecision(3)));
    case 'bytes/s':
      return `${formatBytes(v)}/s`;
    case '/s':
      return `${formatCompact(v)}/s`;
    case 'bytes':
      return formatBytes(v);
    case 'count':
      return formatCompact(v);
    default:
      return `${formatCompact(v)} ${valueUnit}`;
  }
}

/** Long form of a timeline value for stats ("0.42 cores"). */
export function formatRateLong(v: number, valueUnit: string): string {
  return valueUnit === 'cores' ? `${formatRate(v, valueUnit)} ${v === 1 ? 'core' : 'cores'}` : formatRate(v, valueUnit);
}

/** Percentage of a whole: "23.4%", "2.35%", "<0.01%". */
export function formatShare(part: number, whole: number): string {
  if (!(whole > 0) || !(part > 0)) return '0%';
  return formatPctValue((part / whole) * 100);
}

export function formatPctValue(p: number): string {
  if (!Number.isFinite(p) || p <= 0) return '0%';
  if (p >= 99.95) return '100%';
  if (p < 0.01) return '<0.01%';
  return `${p >= 10 ? p.toFixed(1) : p.toFixed(2)}%`;
}

/** Signed percentage points: "+3.2 pp", "−0.41 pp". */
export function formatPp(delta: number): string {
  const p = delta * 100;
  const a = Math.abs(p);
  const s = a >= 10 ? a.toFixed(1) : a >= 0.01 ? a.toFixed(2) : a === 0 ? '0' : '<0.01';
  return `${p > 0 ? '+' : p < 0 ? '−' : '±'}${s} pp`;
}

/** Signed relative change: "+12%", "−3.4%", "new". */
export function formatChange(a: number, b: number): string {
  if (!(a > 0)) return b > 0 ? 'new' : '—';
  const r = ((b - a) / a) * 100;
  const s = Math.abs(r) >= 10 ? Math.abs(r).toFixed(0) : Math.abs(r).toFixed(1);
  return `${r > 0 ? '+' : r < 0 ? '−' : '±'}${s}%`;
}

// ---------------------------------------------------------------- frame names and packages

/** "github.com/acme/checkout/pricing.(*Engine).Quote" → "pricing.(*Engine).Quote". */
export function shortName(name: string): string {
  const paren = name.indexOf('(');
  const head = paren > 0 ? name.slice(0, paren) : name;
  const slash = head.lastIndexOf('/');
  if (slash >= 0 && slash < name.length - 1 && !head.includes(' ')) return name.slice(slash + 1);
  // Java: drop the package ("com.acme.order.Worker.process" → "Worker.process").
  if (!head.includes(' ') && !name.includes('::')) {
    const parts = head.split('.');
    const cls = parts.findIndex((p) => /^[A-Z]/.test(p));
    if (cls > 0 && parts.slice(0, cls).every((p) => /^[a-z_][\w]*$/.test(p))) return name.slice(parts.slice(0, cls).join('.').length + 1);
  }
  return name;
}

/** Package of a file: the node_modules / site-packages package, a node: builtin or the directory. */
export function packageOfFile(file: string): string {
  let f = file.replace(/^file:\/\//, '').replace(/[?#].*$/, '');
  if (f.startsWith('node:')) {
    const rest = f.slice(5);
    const i = rest.indexOf('/');
    return `node:${i > 0 ? rest.slice(0, i) : rest}`;
  }
  f = f.replace(/\\/g, '/');
  for (const marker of ['node_modules/', 'site-packages/', 'dist-packages/']) {
    const i = f.lastIndexOf(marker);
    if (i < 0) continue;
    const parts = f.slice(i + marker.length).split('/');
    const pkg = parts[0]!.startsWith('@') && parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
    return pkg.replace(/\.py$/, '');
  }
  const parts = f.split('/').filter(Boolean);
  if (parts.length < 2) return '';
  return parts[parts.length - 2]!;
}

/**
 * The package a frame belongs to, used to colour it: the Go import path, the C++/Rust namespace,
 * the file's package or directory, or the Java/Python dotted prefix.
 */
export function packageOf(name: string, file: string): string {
  if (!name || name.startsWith('[') || name === 'root') return '';
  const paren = name.indexOf('(');
  const head = paren > 0 ? name.slice(0, paren) : name;
  const slash = head.lastIndexOf('/');
  if (slash >= 0 && !head.includes(' ')) {
    const dot = name.indexOf('.', slash + 1);
    return dot > 0 ? name.slice(0, dot) : head.slice(0, slash);
  }
  if (name.includes('::')) {
    const parts = name.split('::');
    return parts.slice(0, Math.max(1, Math.min(2, parts.length - 1))).join('::');
  }
  if (file) {
    const pkg = packageOfFile(file);
    if (pkg) return pkg;
  }
  const parts = head.split('.').filter(Boolean);
  if (parts.length > 1) {
    const cls = parts.findIndex((p) => /^[A-Z$]/.test(p));
    if (cls > 0) return parts.slice(0, cls).join('.');
    if (cls === 0) return parts[0]!;
    return parts.slice(0, -1).join('.');
  }
  return file || name;
}

function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Hues (degrees) that read well on zinc; pure red and green are left to the diff view. */
const HUES = [228, 258, 199, 174, 38, 24, 322, 282, 189, 80, 48, 213, 296, 158, 340, 266];

export const NEUTRAL_FILL = '#3f3f46';
const ROOT_FILL = '#52525b';

/** Fill colour of a frame: hue by package, lightness varied a little per function. */
export function frameColor(name: string, file: string): string {
  if (name === 'root') return ROOT_FILL;
  if (name.startsWith('[')) return NEUTRAL_FILL;
  const pkg = packageOf(name, file);
  const hue = HUES[hash(pkg) % HUES.length]!;
  const light = 60 + ((hash(name) % 5) - 2) * 3;
  return `hsl(${hue} 62% ${light}%)`;
}

/** Diff colour: red when B uses a larger share, green when smaller, grey when similar. */
export function diffColor(shareA: number, shareB: number): string {
  const hi = Math.max(shareA, shareB);
  if (hi <= 0) return NEUTRAL_FILL;
  const r = (shareB - shareA) / hi;
  const t = Math.min(1, Math.abs(r) / 0.6);
  if (t < 0.08) return 'rgb(82 82 91)';
  // From zinc-600 towards red-400 / green-400.
  const from = [82, 82, 91];
  const to = r > 0 ? [248, 113, 113] : [74, 222, 128];
  const c = from.map((f, i) => Math.round(f + (to[i]! - f) * (0.25 + 0.75 * t)));
  return `rgb(${c[0]} ${c[1]} ${c[2]})`;
}

/** Dark text on light fills, light text on dark ones. */
export function textColorFor(fill: string): string {
  const rgb = /^rgb\((\d+) (\d+) (\d+)\)$/.exec(fill);
  if (rgb) {
    const [r, g, b] = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 140 ? '#18181b' : '#f4f4f5';
  }
  const hsl = /^hsl\([\d.]+ [\d.]+% ([\d.]+)%\)$/.exec(fill);
  if (hsl) return Number(hsl[1]) >= 50 ? '#18181b' : '#f4f4f5';
  return '#e4e4e7';
}

// ---------------------------------------------------------------- layout model

export interface FlameModel {
  n: number;
  names: string[];
  files: string[];
  short: string[];
  fn: Int32Array;
  parent: Int32Array;
  depth: Int32Array;
  /** Pre-order subtree end (exclusive): the descendants of i are i+1 … end[i]-1. */
  end: Int32Array;
  /** Previous sibling (-1 for the first child). */
  prev: Int32Array;
  /** Next sibling (-1 for the last child). */
  next: Int32Array;
  /** Width value and start offset in the same unit (root starts at 0). */
  width: Float64Array;
  x: Float64Array;
  self: Float64Array;
  total: Float64Array;
  /** Present for diff trees: the two sides' values and root totals. */
  diff: { selfA: Float64Array; totalA: Float64Array; selfB: Float64Array; totalB: Float64Array; sumA: number; sumB: number } | null;
  fill: string[];
  text: string[];
  maxDepth: number;
}

export function isDiffTree(tree: FlameTree | DiffTree): tree is DiffTree {
  return 'totalA' in tree;
}

/** Builds the layout model of a flame tree (widths = totals) or a diff tree (widths = shareA + shareB). */
export function buildFlameModel(tree: FlameTree | DiffTree): FlameModel {
  const n = tree.parent.length;
  const parent = Int32Array.from(tree.parent);
  const fn = Int32Array.from(tree.fn);
  const depth = new Int32Array(n);
  const end = new Int32Array(n);
  const prev = new Int32Array(n).fill(-1);
  const next = new Int32Array(n).fill(-1);
  const lastChild = new Int32Array(n).fill(-1);
  const width = new Float64Array(n);
  const x = new Float64Array(n);
  const cursor = new Float64Array(n);
  let diff: FlameModel['diff'] = null;
  let self: Float64Array;
  let total: Float64Array;
  if (isDiffTree(tree)) {
    const totalA = Float64Array.from(tree.totalA);
    const totalB = Float64Array.from(tree.totalB);
    const sumA = totalA[0] || 0;
    const sumB = totalB[0] || 0;
    diff = { selfA: Float64Array.from(tree.selfA), totalA, selfB: Float64Array.from(tree.selfB), totalB, sumA, sumB };
    for (let i = 0; i < n; i++) width[i] = (sumA > 0 ? totalA[i]! / sumA : 0) + (sumB > 0 ? totalB[i]! / sumB : 0);
    self = new Float64Array(n);
    total = width;
  } else {
    self = Float64Array.from(tree.self);
    total = Float64Array.from(tree.total);
    width.set(total);
  }
  let maxDepth = 0;
  for (let i = 0; i < n; i++) {
    end[i] = i + 1;
    const p = parent[i]!;
    if (p < 0) continue;
    depth[i] = depth[p]! + 1;
    if (depth[i]! > maxDepth) maxDepth = depth[i]!;
    x[i] = x[p]! + cursor[p]!;
    cursor[p] += width[i]!;
    const last = lastChild[p]!;
    if (last >= 0) {
      prev[i] = last;
      next[last] = i;
    }
    lastChild[p] = i;
  }
  for (let i = n - 1; i > 0; i--) {
    const p = parent[i]!;
    if (p >= 0 && end[i]! > end[p]!) end[p] = end[i]!;
  }
  const short = tree.names.map(shortName);
  const fill = new Array<string>(n);
  const text = new Array<string>(n);
  const fnFill = tree.names.map((name, f) => frameColor(name, tree.files[f] ?? ''));
  for (let i = 0; i < n; i++) {
    if (diff) {
      const a = diff.sumA > 0 ? diff.totalA[i]! / diff.sumA : 0;
      const b = diff.sumB > 0 ? diff.totalB[i]! / diff.sumB : 0;
      fill[i] = i === 0 ? ROOT_FILL : diffColor(a, b);
    } else fill[i] = fnFill[fn[i]!]!;
    text[i] = textColorFor(fill[i]!);
  }
  return { n, names: tree.names, files: tree.files, short, fn, parent, depth, end, prev, next, width, x, self, total, diff, fill, text, maxDepth };
}

/** Deepest depth inside a subtree. */
export function subtreeDepth(m: FlameModel, node: number): number {
  let d = m.depth[node]!;
  for (let i = node; i < m.end[node]!; i++) if (m.depth[i]! > d) d = m.depth[i]!;
  return d;
}

/** First child of a node, or -1. */
export const firstChild = (m: FlameModel, node: number) => (node + 1 < m.end[node]! ? node + 1 : -1);

/** Root → node path of function names (used to keep the zoom when the data refreshes). */
export function namePath(m: FlameModel, node: number): string[] {
  const out: string[] = [];
  for (let i = node; i > 0; i = m.parent[i]!) out.push(m.names[m.fn[i]!]!);
  return out.reverse();
}

/** Resolves a name path back to a node (the deepest node found). */
export function resolvePath(m: FlameModel, path: string[]): number {
  let node = 0;
  if (m.n === 0) return 0;
  for (const name of path) {
    let found = -1;
    for (let c = firstChild(m, node); c >= 0; c = m.next[c]!) {
      if (m.names[m.fn[c]!] === name) {
        found = c;
        break;
      }
    }
    if (found < 0) break;
    node = found;
  }
  return node;
}

/** The node under value offset `xv` at `depth`, or -1. */
export function nodeAt(m: FlameModel, depth: number, xv: number): number {
  if (m.n === 0 || depth < 0) return -1;
  if (xv < m.x[0]! || xv > m.x[0]! + m.width[0]!) return -1;
  let node = 0;
  for (let d = 0; d < depth; d++) {
    let found = -1;
    for (let c = firstChild(m, node); c >= 0; c = m.next[c]!) {
      if (xv >= m.x[c]! && xv < m.x[c]! + m.width[c]!) {
        found = c;
        break;
      }
    }
    if (found < 0) return -1;
    node = found;
  }
  return node;
}

export function isAncestor(m: FlameModel, a: number, b: number): boolean {
  return a <= b && b < m.end[a]!;
}

// ---------------------------------------------------------------- search

/** A case-insensitive substring matcher, or a regular expression written as /…/. */
export function searchMatcher(search: string): ((s: string) => boolean) | null {
  const q = search.trim();
  if (!q) return null;
  const re = /^\/(.+)\/([a-z]*)$/.exec(q);
  if (re) {
    try {
      const r = new RegExp(re[1]!, re[2]!.includes('i') ? re[2] : `${re[2]}i`);
      return (s) => r.test(s);
    } catch {
      /* not a valid expression: search for the text */
    }
  }
  const needle = q.toLowerCase();
  return (s) => s.toLowerCase().includes(needle);
}

export interface SearchResult {
  /** Per node: 1 when the frame matches. */
  match: Uint8Array;
  /** Matched width (outermost matches only, so recursion is not counted twice). */
  matched: number;
  /** Diff trees: matched totals of each side. */
  matchedA: number;
  matchedB: number;
  frames: number;
}

export function searchModel(m: FlameModel, search: string): SearchResult | null {
  const test = searchMatcher(search);
  if (!test) return null;
  const fnMatch = m.names.map((name, f) => (test(name) || (m.files[f] ? test(m.files[f]!) : false) ? 1 : 0));
  const match = new Uint8Array(m.n);
  const covered = new Uint8Array(m.n);
  let matched = 0;
  let matchedA = 0;
  let matchedB = 0;
  let frames = 0;
  for (let i = 1; i < m.n; i++) {
    const p = m.parent[i]!;
    const hit = fnMatch[m.fn[i]!] === 1;
    if (hit) {
      match[i] = 1;
      frames++;
    }
    covered[i] = covered[p]! || (hit ? 1 : 0);
    if (hit && !covered[p]) {
      matched += m.width[i]!;
      if (m.diff) {
        matchedA += m.diff.totalA[i]!;
        matchedB += m.diff.totalB[i]!;
      }
    }
  }
  return { match, matched, matchedA, matchedB, frames };
}
