// Server-side layout of the cloud map. Deterministic (the same resources give the same coordinates
// whatever order they come in) and stable (positions follow sorted names and ids, so a refresh only
// moves what comes after an added or removed resource). Three layouts:
//
// - blueprint: nested group boxes (account › region › VPC › subnet, or any group-by list), the
//   resources of a group in a grid, crowded types folded into aggregates ("42 Lambda functions"),
//   orthogonal edge routes that avoid the nodes in their way;
// - host map: the same groups with hosts as hexagon cells;
// - layered: services, their dependencies and the infrastructure they run on, left to right.
import {
  CATEGORY_LABELS,
  type EdgeKind,
  GROUP_LEVEL_LABELS,
  type GroupLevel,
  type LayoutEdge,
  type LayoutGroup,
  type LayoutNode,
  type MapLayout,
  providerLabel,
  RESOURCE_CATEGORIES,
  type ResourceCategory,
  resourceTypeInfo,
} from '../../shared/cloudmap';

export interface LayoutResource {
  id: string;
  name: string;
  type: string;
  provider: string;
  account: string | null;
  region: string | null;
  zone: string | null;
  vpc: string | null;
  subnet: string | null;
  cluster: string | null;
  namespace: string | null;
  service: string | null;
  owner: string | null;
  tags: Record<string, string>;
  /** Shown after the type label ("m6i.large", "postgres 16"). */
  detail?: string | null;
}

export interface LayoutEdgeInput {
  from: string;
  to: string;
  kind: EdgeKind;
}

export interface LayoutOptions {
  groupBy?: string[];
  /** Aggregate node ids to show expanded. */
  expand?: Iterable<string>;
  /** More resources of one type than this in one group become an aggregate. */
  aggregateAbove?: number;
  /** Node budget: past it, more types are aggregated, then the rest is hidden. */
  maxNodes?: number;
  /** Names of container resources that are not in the laid-out set (for group labels). */
  names?: ReadonlyMap<string, string>;
}

export const NODE_W = 168;
export const NODE_H = 44;
const GAP_X = 16;
const GAP_Y = 16;
const PAD = 14;
const HEADER = 28;
const GROUP_GAP = 20;
const ASPECT = 1.6;
export const DEFAULT_AGGREGATE_ABOVE = 10;
export const DEFAULT_MAX_NODES = 600;
export const HOST_MAX_NODES = 4000;
/** Host map cells (hexagons). */
export const CELL = 34;
const CELL_GAP = 4;
/** Layered layout: horizontal space between layers (where the edges turn). */
export const LAYER_GAP = 96;
const ROW_GAP = 18;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const cmpText = (a: string, b: string) => cmp(a.toLowerCase(), b.toLowerCase()) || cmp(a, b);
const categoryIndex = (c: ResourceCategory) => RESOURCE_CATEGORIES.indexOf(c);

/** The group value of a resource at one level (null: the resource stops at the parent group, or joins "(none)" at attribute levels). */
export function levelValue(r: LayoutResource, level: string): string | null {
  const info = resourceTypeInfo(r.type);
  const own = (c: string, field: string | null) => (info.container === c ? r.id : field);
  switch (level) {
    case 'account':
      return own('account', r.account);
    case 'region':
      return r.region;
    case 'zone':
      return r.zone;
    case 'vpc':
      return own('vpc', r.vpc);
    case 'subnet':
      return own('subnet', r.subnet);
    case 'cluster':
      return own('cluster', r.cluster);
    case 'namespace':
      return own('namespace', r.namespace);
    case 'provider':
      return r.provider;
    case 'category':
      return info.category;
    case 'type':
      return r.type;
    case 'service':
      return r.service;
    case 'owner':
      return r.owner;
    default:
      return level.startsWith('tag:') ? (r.tags[level.slice(4)] ?? null) : null;
  }
}

/** "arn:aws:ec2:…:vpc/vpc-0abc" → "vpc-0abc", "k8s:cluster:shop" → "shop". */
export const shortId = (id: string): string => id.split(/[/:]/).filter(Boolean).pop() || id;

/** "VPC", "Availability zone", "env" (tag key): shown before the group label. */
export const levelName = (level: string): string => (level.startsWith('tag:') ? level.slice(4) : (GROUP_LEVEL_LABELS[level as GroupLevel] ?? level));

function groupLabel(level: string, value: string, names: ReadonlyMap<string, string> | undefined): string {
  switch (level) {
    case 'provider':
      return providerLabel(value);
    case 'category':
      return CATEGORY_LABELS[value as ResourceCategory] ?? value;
    case 'type': {
      const p = resourceTypeInfo(value).plural;
      return p.charAt(0).toUpperCase() + p.slice(1);
    }
    case 'account':
    case 'vpc':
    case 'subnet':
    case 'cluster':
    case 'namespace':
      return names?.get(value) ?? shortId(value);
    default:
      return value;
  }
}

// ---------------------------------------------------------------- group tree

interface Member {
  /** Node id: the resource id, or the aggregate id. */
  id: string;
  resources: LayoutResource[];
  type: string;
  label: string;
  sortKey: [number, string, string, string];
}

interface TreeGroup {
  id: string;
  parentId: string | null;
  level: string;
  value: string;
  label: string;
  resourceId: string | null;
  depth: number;
  children: Map<string, TreeGroup>;
  resources: LayoutResource[];
  members: Member[];
  count: number;
  w: number;
  h: number;
  /** Relative positions (to the group's content origin) of the node block and the child groups. */
  block: { w: number; h: number; x: number; y: number; cells: Array<[number, number]> } | null;
  placed: Array<{ g: TreeGroup; x: number; y: number }>;
}

const newGroup = (id: string, parent: TreeGroup | null, level: string, value: string, label: string): TreeGroup => ({
  id,
  parentId: parent && parent.level !== '' ? parent.id : null,
  level,
  value,
  label,
  resourceId: null,
  depth: parent ? parent.depth + 1 : -1,
  children: new Map(),
  resources: [],
  members: [],
  count: 0,
  w: 0,
  h: 0,
  block: null,
  placed: [],
});

/** Attribute levels (tags, service, owner) gather resources without a value in a "(none)" group. */
const isAttributeLevel = (level: string) => level === 'service' || level === 'owner' || level.startsWith('tag:');
const NO_VALUE_LABEL = '(none)';

function buildTree(resources: LayoutResource[], groupBy: string[], names: ReadonlyMap<string, string> | undefined): TreeGroup {
  const root = newGroup('root', null, '', '', '');
  for (const r of resources) {
    let g = root;
    let labelled = false;
    for (const level of groupBy) {
      const value = levelValue(r, level) || (isAttributeLevel(level) ? '' : null);
      if (value === null) break;
      let child = g.children.get(value);
      if (!child) {
        const id = `${g === root ? 'g' : g.id}|${level}=${value}`;
        child = newGroup(id, g, level, value, value === '' ? NO_VALUE_LABEL : groupLabel(level, value, names));
        g.children.set(value, child);
      }
      g = child;
      if (value === r.id) {
        // A container resource (a VPC, a subnet, a cluster…) labels its group instead of being a node.
        g.resourceId = r.id;
        g.label = r.name || g.label;
        labelled = true;
        break;
      }
    }
    if (!labelled) g.resources.push(r);
  }
  return root;
}

/** Visits groups depth-first in display order (so budget cuts never depend on the input order). */
const walk = (g: TreeGroup, fn: (g: TreeGroup) => void) => {
  fn(g);
  for (const c of sortedChildren(g)) walk(c, fn);
};

const memberKey = (type: string, label: string, id: string): [number, string, string, string] => [categoryIndex(resourceTypeInfo(type).category), type, label, id];
const cmpMember = (a: Member, b: Member) => a.sortKey[0] - b.sortKey[0] || cmp(a.sortKey[1], b.sortKey[1]) || cmpText(a.sortKey[2], b.sortKey[2]) || cmp(a.sortKey[3], b.sortKey[3]);

const aggregateLabel = (type: string, count: number) => `${count} ${resourceTypeInfo(type).plural}`;

/**
 * Turns each group's resources into members: one per resource, or one aggregate per crowded type.
 * Returns how many resources were hidden to stay within the node budget.
 */
function assignMembers(root: TreeGroup, opts: { aggregateAbove: number; maxNodes: number; expand: Set<string> }): number {
  interface Bucket {
    g: TreeGroup;
    type: string;
    list: LayoutResource[];
    aggId: string;
    aggregate: boolean;
  }
  const buckets: Bucket[] = [];
  walk(root, (g) => {
    const byType = new Map<string, LayoutResource[]>();
    for (const r of g.resources) {
      const l = byType.get(r.type);
      if (l) l.push(r);
      else byType.set(r.type, [r]);
    }
    for (const [type, list] of [...byType].sort((a, b) => cmp(a[0], b[0]))) {
      list.sort((a, b) => cmpText(a.name, b.name) || cmp(a.id, b.id));
      const aggId = `agg:${g.id}:${type}`;
      buckets.push({ g, type, list, aggId, aggregate: list.length > opts.aggregateAbove && !opts.expand.has(aggId) });
    }
  });
  const nodes = () => buckets.reduce((n, b) => n + (b.aggregate ? 1 : b.list.length), 0);
  let total = nodes();
  if (total > opts.maxNodes) {
    // Over budget: aggregate the biggest remaining buckets (collapsed ones first, then expanded ones).
    const rest = buckets.filter((b) => !b.aggregate && b.list.length > 1).sort((a, b) => Number(opts.expand.has(a.aggId)) - Number(opts.expand.has(b.aggId)) || b.list.length - a.list.length || cmp(a.aggId, b.aggId));
    for (const b of rest) {
      if (total <= opts.maxNodes) break;
      b.aggregate = true;
      total -= b.list.length - 1;
    }
  }
  for (const b of buckets) {
    if (b.aggregate) b.g.members.push({ id: b.aggId, resources: b.list, type: b.type, label: aggregateLabel(b.type, b.list.length), sortKey: memberKey(b.type, '', b.aggId) });
    else for (const r of b.list) b.g.members.push({ id: r.id, resources: [r], type: r.type, label: r.name, sortKey: memberKey(r.type, r.name, r.id) });
  }
  let hidden = 0;
  let budget = opts.maxNodes;
  walk(root, (g) => {
    g.members.sort(cmpMember);
    if (g.members.length > budget) {
      for (const m of g.members.slice(budget)) hidden += m.resources.length;
      g.members = g.members.slice(0, budget);
    }
    budget -= g.members.length;
  });
  return hidden;
}

function countTree(g: TreeGroup): number {
  let n = g.members.reduce((s, m) => s + m.resources.length, 0) + (g.resourceId ? 1 : 0);
  for (const c of g.children.values()) n += countTree(c);
  g.count = n;
  return n;
}

/** Drops groups left empty (all their resources hidden). */
function pruneEmpty(g: TreeGroup): void {
  for (const [k, c] of g.children) {
    pruneEmpty(c);
    if (!c.members.length && !c.children.size && !c.resourceId) g.children.delete(k);
  }
}

const sortedChildren = (g: TreeGroup) => [...g.children.values()].sort((a, b) => Number(a.value === '') - Number(b.value === '') || cmpText(a.label, b.label) || cmp(a.value, b.value));

// ---------------------------------------------------------------- packing

/** Row-by-row packing of boxes into rows no wider than `targetW` (wider boxes get their own row). */
export function shelfPack(items: Array<{ w: number; h: number }>, targetW: number, gap: number): { pos: Array<[number, number]>; w: number; h: number } {
  const pos: Array<[number, number]> = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  let w = 0;
  for (const it of items) {
    if (x > 0 && x + it.w > targetW) {
      y += rowH + gap;
      x = 0;
      rowH = 0;
    }
    pos.push([x, y]);
    x += it.w + gap;
    rowH = Math.max(rowH, it.h);
    w = Math.max(w, x - gap);
  }
  return { pos, w, h: items.length ? y + rowH : 0 };
}

/** Columns of a grid of `n` cells that make it about `aspect` times wider than tall. */
export function gridColumns(n: number, cellW: number, cellH: number, aspect = ASPECT): number {
  if (n <= 3) return Math.max(1, n);
  return Math.max(1, Math.min(n, Math.ceil(Math.sqrt((n * cellH * aspect) / cellW))));
}

interface BlockStyle {
  /** Cell positions and the block size for `n` members. */
  cells(n: number): { cells: Array<[number, number]>; w: number; h: number };
  pad: number;
  header: number;
  gap: number;
}

const cardBlock: BlockStyle = {
  cells(n) {
    const cols = gridColumns(n, NODE_W + GAP_X, NODE_H + GAP_Y);
    const cells: Array<[number, number]> = [];
    for (let i = 0; i < n; i++) cells.push([(i % cols) * (NODE_W + GAP_X), Math.floor(i / cols) * (NODE_H + GAP_Y)]);
    const rows = Math.ceil(n / cols);
    return { cells, w: cols * NODE_W + (cols - 1) * GAP_X, h: rows * NODE_H + (rows - 1) * GAP_Y };
  },
  pad: PAD,
  header: HEADER,
  gap: GROUP_GAP,
};

/** Hexagon cells: odd rows shifted by half a cell, rows closer than cells are tall. */
const hexBlock: BlockStyle = {
  cells(n) {
    const pitch = CELL + CELL_GAP;
    const rowPitch = Math.round(pitch * 0.87);
    const cols = n <= 8 ? Math.max(1, n) : Math.max(1, Math.ceil(Math.sqrt(n * 1.4)));
    const cells: Array<[number, number]> = [];
    for (let i = 0; i < n; i++) {
      const row = Math.floor(i / cols);
      cells.push([(i % cols) * pitch + (row % 2 ? Math.round(pitch / 2) : 0), row * rowPitch]);
    }
    const rows = Math.ceil(n / cols);
    const shifted = rows > 1 && n > cols;
    return { cells, w: cols * pitch - CELL_GAP + (shifted ? Math.round(pitch / 2) : 0), h: (rows - 1) * rowPitch + CELL };
  },
  pad: 10,
  header: 26,
  gap: 14,
};

/** Sizes every group bottom-up (relative positions of its node block and child groups). */
function measure(g: TreeGroup, style: BlockStyle, root: boolean): void {
  const kids = sortedChildren(g);
  for (const c of kids) measure(c, style, false);
  const items: Array<{ w: number; h: number; g?: TreeGroup }> = [];
  if (g.members.length) {
    const b = style.cells(g.members.length);
    g.block = { w: b.w, h: b.h, x: 0, y: 0, cells: b.cells };
    items.push({ w: b.w, h: b.h });
  } else g.block = null;
  for (const c of kids) items.push({ w: c.w, h: c.h, g: c });
  const area = items.reduce((s, it) => s + (it.w + style.gap) * (it.h + style.gap), 0);
  const widest = items.reduce((m, it) => Math.max(m, it.w), 0);
  const targetW = Math.max(widest, Math.round(Math.sqrt(area * ASPECT)));
  const packed = shelfPack(items, targetW, style.gap);
  g.placed = [];
  packed.pos.forEach(([x, y], i) => {
    const it = items[i]!;
    if (it.g) g.placed.push({ g: it.g, x, y });
    else if (g.block) Object.assign(g.block, { x, y });
  });
  if (root) {
    g.w = packed.w;
    g.h = packed.h;
  } else {
    // The header must fit the level and the label (≈ 7 px per character at the header font size).
    const labelW = Math.min(400, 56 + Math.round((g.label.length + levelName(g.level).length) * 7));
    g.w = Math.max(packed.w, labelW) + 2 * style.pad;
    g.h = packed.h + style.header + style.pad + (items.length ? 0 : style.pad);
  }
}

interface Placed {
  groups: LayoutGroup[];
  nodes: LayoutNode[];
}

function place(g: TreeGroup, x: number, y: number, style: BlockStyle, nodeSize: [number, number], out: Placed, root: boolean): void {
  const ox = root ? x : x + style.pad;
  const oy = root ? y : y + style.header;
  if (!root) {
    out.groups.push({ id: g.id, parentId: g.parentId, level: g.level, value: g.value, label: g.label, resourceId: g.resourceId, depth: g.depth, x, y, w: g.w, h: g.h, count: g.count });
  }
  if (g.block) {
    g.members.forEach((m, i) => {
      const [cx, cy] = g.block!.cells[i]!;
      const info = resourceTypeInfo(m.type);
      const r = m.resources[0]!;
      const agg = m.resources.length > 1 || m.id.startsWith('agg:');
      out.nodes.push({
        id: m.id,
        resourceId: agg ? null : r.id,
        aggregate: agg ? { type: m.type, count: m.resources.length, ids: m.resources.map((x) => x.id) } : null,
        label: m.label,
        sublabel: agg ? `${providerLabel(r.provider)} · click to expand` : r.detail ? `${info.label} · ${r.detail}` : info.label,
        type: m.type,
        category: info.category,
        provider: r.provider,
        groupId: root ? null : g.id,
        x: ox + g.block!.x + cx,
        y: oy + g.block!.y + cy,
        w: nodeSize[0],
        h: nodeSize[1],
      });
    });
  }
  for (const p of g.placed) place(p.g, ox + p.x, oy + p.y, style, nodeSize, out, false);
}

// ---------------------------------------------------------------- edges

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Node rectangles bucketed in a coarse grid, for "does this segment cross a node" queries. */
class RectIndex {
  private readonly cells = new Map<string, number[]>();
  constructor(
    private readonly rects: Rect[],
    private readonly size = 256,
  ) {
    rects.forEach((r, i) => {
      for (let cx = Math.floor(r.x / size); cx <= Math.floor((r.x + r.w) / size); cx++) {
        for (let cy = Math.floor(r.y / size); cy <= Math.floor((r.y + r.h) / size); cy++) {
          const k = `${cx},${cy}`;
          const l = this.cells.get(k);
          if (l) l.push(i);
          else this.cells.set(k, [i]);
        }
      }
    });
  }

  /** How many rectangles (other than `skip`) the axis-aligned segment passes through. */
  hits(x1: number, y1: number, x2: number, y2: number, skip: Set<number>): number {
    const minX = Math.min(x1, x2);
    const maxX = Math.max(x1, x2);
    const minY = Math.min(y1, y2);
    const maxY = Math.max(y1, y2);
    const seen = new Set<number>();
    let n = 0;
    for (let cx = Math.floor(minX / this.size); cx <= Math.floor(maxX / this.size); cx++) {
      for (let cy = Math.floor(minY / this.size); cy <= Math.floor(maxY / this.size); cy++) {
        for (const i of this.cells.get(`${cx},${cy}`) ?? []) {
          if (skip.has(i) || seen.has(i)) continue;
          seen.add(i);
          const r = this.rects[i]!;
          if (maxX > r.x - 3 && minX < r.x + r.w + 3 && maxY > r.y - 3 && minY < r.y + r.h + 3) n++;
        }
      }
    }
    return n;
  }
}

type Pt = [number, number];

const pathLength = (pts: Pt[]) => pts.reduce((s, p, i) => (i ? s + Math.abs(p[0] - pts[i - 1]![0]) + Math.abs(p[1] - pts[i - 1]![1]) : 0), 0);

/** Offsets tried around a channel's middle: 0, +12, -12, +24… within ±limit. */
function offsets(limit: number): number[] {
  const out = [0];
  for (let d = 12; d <= limit && out.length < 15; d += 12) out.push(d, -d);
  return out;
}

/** An orthogonal route between two node rectangles that crosses as few other nodes as it can. */
export function routeEdge(a: Rect, b: Rect, index?: RectIndex, skip: Set<number> = new Set()): Pt[] {
  const acx = a.x + a.w / 2;
  const acy = a.y + a.h / 2;
  const bcx = b.x + b.w / 2;
  const bcy = b.y + b.h / 2;
  const candidates: Pt[][] = [];
  // Horizontal first: out of the side facing the target, a vertical channel, into the target's side.
  const right = bcx >= acx;
  const sx = right ? a.x + a.w : a.x;
  const tx = right ? b.x : b.x + b.w;
  if (right ? tx - sx >= 16 : sx - tx >= 16) {
    if (Math.abs(acy - bcy) < 0.5) candidates.push([[sx, acy], [tx, bcy]]);
    const mid = (sx + tx) / 2;
    for (const d of offsets(Math.abs(tx - sx) / 2 - 8)) candidates.push([[sx, acy], [mid + d, acy], [mid + d, bcy], [tx, bcy]]);
  }
  // Vertical first: out of the top or bottom, a horizontal channel, into the target's top or bottom.
  const down = bcy >= acy;
  const sy = down ? a.y + a.h : a.y;
  const ty = down ? b.y : b.y + b.h;
  if (down ? ty - sy >= 16 : sy - ty >= 16) {
    if (Math.abs(acx - bcx) < 0.5) candidates.push([[acx, sy], [bcx, ty]]);
    const mid = (sy + ty) / 2;
    for (const d of offsets(Math.abs(ty - sy) / 2 - 8)) candidates.push([[acx, sy], [acx, mid + d], [bcx, mid + d], [bcx, ty]]);
  }
  // Overlapping boxes (or too close for a channel): leave from the side, around the target's side.
  if (!candidates.length) {
    const gx = Math.max(a.x + a.w, b.x + b.w) + 12;
    candidates.push([[a.x + a.w, acy], [gx, acy], [gx, bcy], [b.x + b.w, bcy]]);
  }
  let best = candidates[0]!;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    let hits = 0;
    if (index) for (let i = 1; i < c.length; i++) hits += index.hits(c[i - 1]![0], c[i - 1]![1], c[i]![0], c[i]![1], skip);
    const score = hits * 100_000 + pathLength(c) + (c.length - 2) * 30;
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best.map(([x, y]) => [Math.round(x), Math.round(y)] as Pt).filter((p, i, all) => i === 0 || p[0] !== all[i - 1]![0] || p[1] !== all[i - 1]![1]);
}

/** Maps resource edges onto nodes (aggregates fold theirs), dropping containment and self loops. */
function foldEdges(edges: LayoutEdgeInput[], nodeOf: Map<string, string>, keepContains = false): Array<{ id: string; from: string; to: string; kind: EdgeKind; count: number }> {
  const out = new Map<string, { id: string; from: string; to: string; kind: EdgeKind; count: number }>();
  for (const e of edges) {
    if (e.kind === 'contains' && !keepContains) continue;
    const from = nodeOf.get(e.from);
    const to = nodeOf.get(e.to);
    if (!from || !to || from === to) continue;
    const id = `${from}>${to}>${e.kind}`;
    const have = out.get(id);
    if (have) have.count++;
    else out.set(id, { id, from, to, kind: e.kind, count: 1 });
  }
  return [...out.values()].sort((a, b) => cmp(a.id, b.id));
}

function nodeIndex(nodes: LayoutNode[]): Map<string, string> {
  const nodeOf = new Map<string, string>();
  for (const n of nodes) {
    if (n.resourceId) nodeOf.set(n.resourceId, n.id);
    for (const id of n.aggregate?.ids ?? []) nodeOf.set(id, n.id);
  }
  return nodeOf;
}

function routeAll(nodes: LayoutNode[], edges: LayoutEdgeInput[]): LayoutEdge[] {
  const nodeOf = nodeIndex(nodes);
  const pos = new Map(nodes.map((n, i) => [n.id, i]));
  const index = new RectIndex(nodes);
  return foldEdges(edges, nodeOf).map((e) => {
    const i = pos.get(e.from)!;
    const j = pos.get(e.to)!;
    return { ...e, points: routeEdge(nodes[i]!, nodes[j]!, index, new Set([i, j])) };
  });
}

// ---------------------------------------------------------------- layouts

const prepare = (resources: LayoutResource[]) => {
  const seen = new Set<string>();
  return [...resources].sort((a, b) => cmp(a.id, b.id)).filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
};

function grouped(resources: LayoutResource[], opts: LayoutOptions, style: BlockStyle, nodeSize: [number, number], defaults: { aggregateAbove: number; maxNodes: number }) {
  const list = prepare(resources);
  const groupBy = (opts.groupBy ?? []).filter((l, i, all) => all.indexOf(l) === i);
  const root = buildTree(list, groupBy, opts.names);
  const hidden = assignMembers(root, {
    aggregateAbove: Math.max(1, opts.aggregateAbove ?? defaults.aggregateAbove),
    maxNodes: Math.max(1, opts.maxNodes ?? defaults.maxNodes),
    expand: new Set(opts.expand ?? []),
  });
  if (hidden) pruneEmpty(root);
  countTree(root);
  measure(root, style, true);
  const out: Placed = { groups: [], nodes: [] };
  place(root, 0, 0, style, nodeSize, out, true);
  return { list, root, hidden, out };
}

/** Nested group boxes with resource cards and routed edges (blueprint and isometric views). */
export function layoutBlueprint(resources: LayoutResource[], edges: LayoutEdgeInput[], opts: LayoutOptions = {}): MapLayout {
  const { list, root, hidden, out } = grouped(resources, opts, cardBlock, [NODE_W, NODE_H], { aggregateAbove: DEFAULT_AGGREGATE_ABOVE, maxNodes: DEFAULT_MAX_NODES });
  const laidOut = routeAll(out.nodes, edges);
  return {
    width: root.w,
    height: root.h,
    groups: out.groups,
    nodes: out.nodes,
    edges: laidOut,
    stats: { resources: list.length, nodes: out.nodes.length, aggregated: aggregatedCount(out.nodes), edges: laidOut.length, hidden },
  };
}

/** Hosts as hexagon cells in their groups (host map); no edges, no aggregation below the cap. */
export function layoutHostMap(resources: LayoutResource[], opts: LayoutOptions = {}): MapLayout {
  const { list, root, hidden, out } = grouped(resources, { ...opts, expand: undefined }, hexBlock, [CELL, CELL], { aggregateAbove: Number.MAX_SAFE_INTEGER, maxNodes: HOST_MAX_NODES });
  return {
    width: root.w,
    height: root.h,
    groups: out.groups,
    nodes: out.nodes,
    edges: [],
    stats: { resources: list.length, nodes: out.nodes.length, aggregated: aggregatedCount(out.nodes), edges: 0, hidden },
  };
}

const aggregatedCount = (nodes: LayoutNode[]) => nodes.reduce((n, x) => n + (x.aggregate?.count ?? 0), 0);

/**
 * Left-to-right layers (service view): callers before the service, dependencies and the
 * infrastructure it runs on after it. Cycles are broken by reversing back edges; layers are
 * ordered by the barycentre of their neighbours; long edges travel along the gaps between rows.
 */
export function layoutLayered(resources: LayoutResource[], edges: LayoutEdgeInput[], opts: LayoutOptions & { focus?: string | null } = {}): MapLayout {
  const list = prepare(resources);
  const expand = new Set(opts.expand ?? []);
  const above = Math.max(1, opts.aggregateAbove ?? 8);
  const maxNodes = Math.max(1, opts.maxNodes ?? DEFAULT_MAX_NODES);

  // ---- members (aggregates per type, never the focus)
  const byType = new Map<string, LayoutResource[]>();
  for (const r of list) {
    const l = byType.get(r.type);
    if (l) l.push(r);
    else byType.set(r.type, [r]);
  }
  const members: Member[] = [];
  let hidden = 0;
  const buckets = [...byType].sort((a, b) => cmp(a[0], b[0]));
  let total = list.length;
  const aggregate = new Set<string>();
  for (const [type, l] of buckets) {
    const id = `agg:layer:${type}`;
    if (l.length > above && !expand.has(id)) {
      aggregate.add(type);
      total -= l.length - 1;
    }
  }
  for (const [type, l] of [...buckets].sort((a, b) => b[1].length - a[1].length || cmp(a[0], b[0]))) {
    if (total <= maxNodes) break;
    if (!aggregate.has(type) && l.length > 1) {
      aggregate.add(type);
      total -= l.length - 1;
    }
  }
  for (const [type, l] of buckets) {
    l.sort((a, b) => cmpText(a.name, b.name) || cmp(a.id, b.id));
    const focus = opts.focus ? l.find((r) => r.id === opts.focus) : undefined;
    const rest = focus ? l.filter((r) => r !== focus) : l;
    if (focus) members.push({ id: focus.id, resources: [focus], type, label: focus.name, sortKey: memberKey(type, focus.name, focus.id) });
    if (aggregate.has(type) && rest.length > 1) {
      const id = `agg:layer:${type}`;
      members.push({ id, resources: rest, type, label: aggregateLabel(type, rest.length), sortKey: memberKey(type, '', id) });
    } else for (const r of rest) members.push({ id: r.id, resources: [r], type, label: r.name, sortKey: memberKey(type, r.name, r.id) });
  }
  members.sort(cmpMember);
  if (members.length > maxNodes) {
    for (const m of members.slice(maxNodes)) hidden += m.resources.length;
    members.length = maxNodes;
  }

  const nodeOf = new Map<string, string>();
  for (const m of members) for (const r of m.resources) nodeOf.set(r.id, m.id);
  // No group boxes here, so containment is drawn as edges too.
  const folded = foldEdges(edges, nodeOf, true);

  // ---- break cycles (DFS in member order; back edges reversed for layering)
  const ids = members.map((m) => m.id);
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of folded) out.get(e.from)!.push(e.to);
  for (const l of out.values()) l.sort(cmp);
  const state = new Map<string, 1 | 2>();
  const reversed = new Set<string>();
  const visit = (start: string) => {
    const stack: Array<[string, number]> = [[start, 0]];
    state.set(start, 1);
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const next = out.get(top[0])![top[1]++];
      if (next === undefined) {
        state.set(top[0], 2);
        stack.pop();
        continue;
      }
      const s = state.get(next);
      if (s === 1) reversed.add(`${top[0]}>${next}`);
      else if (!s) {
        state.set(next, 1);
        stack.push([next, 0]);
      }
    }
  };
  // Start from the nodes nothing points to, so the DFS follows the natural direction.
  const indeg = new Map(ids.map((id) => [id, 0]));
  for (const e of folded) indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  for (const id of ids) if (!state.has(id) && indeg.get(id) === 0) visit(id);
  for (const id of ids) if (!state.has(id)) visit(id);
  const dag = new Map<string, string[]>(ids.map((id) => [id, []]));
  const preds = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of folded) {
    const [a, b] = reversed.has(`${e.from}>${e.to}`) ? [e.to, e.from] : [e.from, e.to];
    if (a === b) continue;
    dag.get(a)!.push(b);
    preds.get(b)!.push(a);
  }

  // ---- longest-path layers (Kahn's order)
  const layer = new Map<string, number>(ids.map((id) => [id, 0]));
  const remaining = new Map(ids.map((id) => [id, preds.get(id)!.length]));
  const queue = ids.filter((id) => remaining.get(id) === 0);
  for (let qi = 0; qi < queue.length; qi++) {
    const id = queue[qi]!;
    for (const next of dag.get(id)!) {
      layer.set(next, Math.max(layer.get(next)!, layer.get(id)! + 1));
      remaining.set(next, remaining.get(next)! - 1);
      if (remaining.get(next) === 0) queue.push(next);
    }
  }
  // Pull sources (callers) next to what they call instead of all the way to the left.
  for (const id of [...queue].reverse()) {
    const succ = dag.get(id)!;
    if (succ.length && !preds.get(id)!.length) layer.set(id, Math.min(...succ.map((n) => layer.get(n)!)) - 1);
  }
  const layerCount = Math.max(0, ...layer.values()) + 1;
  const layers: string[][] = Array.from({ length: layerCount }, () => []);
  for (const m of members) layers[layer.get(m.id)!]!.push(m.id);

  // ---- order within layers (barycentre sweeps)
  const posIn = new Map<string, number>();
  const setPos = () => layers.forEach((l) => l.forEach((id, i) => posIn.set(id, i)));
  setPos();
  const neighbours = (id: string, dir: 'up' | 'down') => (dir === 'up' ? preds.get(id)! : dag.get(id)!);
  for (let sweep = 0; sweep < 4; sweep++) {
    const dir = sweep % 2 === 0 ? 'up' : 'down';
    const order = dir === 'up' ? layers.map((_, i) => i).slice(1) : layers.map((_, i) => i).reverse().slice(1);
    for (const li of order) {
      const l = layers[li]!;
      const bary = new Map<string, number>();
      for (const id of l) {
        const ns = neighbours(id, dir);
        bary.set(id, ns.length ? ns.reduce((s, n) => s + posIn.get(n)!, 0) / ns.length : posIn.get(id)!);
      }
      l.sort((a, b) => bary.get(a)! - bary.get(b)! || posIn.get(a)! - posIn.get(b)!);
      l.forEach((id, i) => posIn.set(id, i));
    }
  }

  // ---- coordinates on a shared row grid (so row gaps are free channels)
  const pitchY = NODE_H + ROW_GAP;
  const pitchX = NODE_W + LAYER_GAP;
  const rows = Math.max(0, ...layers.map((l) => l.length));
  const byId = new Map(members.map((m) => [m.id, m]));
  const nodes: LayoutNode[] = [];
  layers.forEach((l, li) => {
    const offset = Math.floor((rows - l.length) / 2);
    l.forEach((id, i) => {
      const m = byId.get(id)!;
      const info = resourceTypeInfo(m.type);
      const r = m.resources[0]!;
      const agg = m.id.startsWith('agg:');
      nodes.push({
        id,
        resourceId: agg ? null : r.id,
        aggregate: agg ? { type: m.type, count: m.resources.length, ids: m.resources.map((x) => x.id) } : null,
        label: m.label,
        sublabel: agg ? `${providerLabel(r.provider)} · click to expand` : r.detail ? `${info.label} · ${r.detail}` : info.label,
        type: m.type,
        category: info.category,
        provider: r.provider,
        groupId: null,
        x: li * pitchX,
        y: (offset + i) * pitchY,
        w: NODE_W,
        h: NODE_H,
      });
    });
  });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  /** The middle of the gap below row j-1 (j ≥ 1; j = rows is below the last row). */
  const gutter = (y: number) => {
    const j = Math.min(rows, Math.max(1, Math.round((y + ROW_GAP / 2) / pitchY)));
    return j * pitchY - ROW_GAP / 2;
  };
  const laidOut: LayoutEdge[] = folded.map((e) => {
    const a = nodeById.get(e.from)!;
    const b = nodeById.get(e.to)!;
    const la = layer.get(e.from)!;
    const lb = layer.get(e.to)!;
    const sy = a.y + a.h / 2;
    const ty = b.y + b.h / 2;
    let points: Pt[];
    if (lb === la + 1) {
      const gx = a.x + a.w + LAYER_GAP / 2;
      points = sy === ty ? [[a.x + a.w, sy], [b.x, ty]] : [[a.x + a.w, sy], [gx, sy], [gx, ty], [b.x, ty]];
    } else if (lb > la) {
      const g1 = a.x + a.w + LAYER_GAP / 3;
      const g2 = b.x - LAYER_GAP / 3;
      const gy = gutter((sy + ty) / 2);
      points = [[a.x + a.w, sy], [g1, sy], [g1, gy], [g2, gy], [g2, ty], [b.x, ty]];
    } else {
      // Backward (a reversed cycle edge) or within a layer: around through the row gaps.
      const g1 = a.x + a.w + LAYER_GAP / 4;
      const g2 = b.x - LAYER_GAP / 4;
      const gy = gutter(Math.max(a.y, b.y) + NODE_H);
      points = [[a.x + a.w, sy], [g1, sy], [g1, gy], [g2, gy], [g2, ty], [b.x, ty]];
    }
    return { ...e, points: points.map(([x, y]) => [Math.round(x), Math.round(y)] as Pt) };
  });
  // Back edges may turn left of the first layer: shift everything to keep coordinates ≥ 0.
  const xs = [...nodes.map((n) => n.x), ...laidOut.flatMap((e) => e.points.map((p) => p[0]))];
  const dx = xs.length ? Math.max(0, -Math.min(...xs)) : 0;
  if (dx) {
    for (const n of nodes) n.x += dx;
    for (const e of laidOut) for (const p of e.points) p[0] += dx;
  }
  const width = Math.max(0, ...nodes.map((n) => n.x + n.w), ...laidOut.flatMap((e) => e.points.map((p) => p[0])));
  const height = Math.max(0, ...nodes.map((n) => n.y + n.h), ...laidOut.flatMap((e) => e.points.map((p) => p[1])));
  return {
    width: Math.round(width),
    height: Math.round(height),
    groups: [],
    nodes,
    edges: laidOut,
    stats: { resources: list.length, nodes: nodes.length, aggregated: aggregatedCount(nodes), edges: laidOut.length, hidden },
  };
}
