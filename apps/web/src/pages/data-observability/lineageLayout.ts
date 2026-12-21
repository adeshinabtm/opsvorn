import type { LineageEdge, LineageNode } from '@shared/dataobs';

// Layered (Sugiyama-style) layout for the lineage graph: break cycles, assign layers by longest
// path, order each layer by barycenter sweeps, then stack nodes in columns. Pure, so it can run
// in a useMemo for graphs of a few hundred nodes.

export const NODE_W = 232;
export const HEAD_H = 46;
export const FIELD_H = 20;
export const GAP_X = 92;
export const GAP_Y = 16;
export const PAD = 48;

export interface NodeFields {
  fields: string[];
  more: number;
}

export interface Placed {
  node: LineageNode;
  x: number;
  y: number;
  h: number;
  layer: number;
  fields: NodeFields | null;
}

export interface Layout {
  placed: Map<string, Placed>;
  width: number;
  height: number;
  /** Edges (`from>to`) that point backwards because they close a cycle. */
  back: Set<string>;
}

export const edgeKey = (e: LineageEdge) => `${e.from}>${e.to}`;

export function nodeHeight(fields: NodeFields | null): number {
  if (!fields) return HEAD_H;
  return HEAD_H + (fields.fields.length + (fields.more ? 1 : 0)) * FIELD_H + 8;
}

/** Y of a field row's center, relative to the node's top. */
export const fieldY = (index: number) => HEAD_H + 4 + index * FIELD_H + FIELD_H / 2;

export function layoutGraph(nodes: LineageNode[], edges: LineageEdge[], fieldsOf: (n: LineageNode) => NodeFields | null): Layout {
  const ids = nodes.map((n) => n.id);
  const known = new Set(ids);
  const list = edges.filter((e) => known.has(e.from) && known.has(e.to) && e.from !== e.to);
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  const inc = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of list) {
    out.get(e.from)!.push(e.to);
    inc.get(e.to)!.push(e.from);
  }

  // 1. Cycle breaking: a DFS from the sources; edges into a node still on the stack are back edges.
  const state = new Map<string, number>();
  const back = new Set<string>();
  const roots = [...ids].sort((a, b) => inc.get(a)!.length - inc.get(b)!.length);
  for (const root of roots) {
    if (state.get(root)) continue;
    state.set(root, 1);
    const stack: Array<[string, number]> = [[root, 0]];
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const next = out.get(top[0])!;
      if (top[1] < next.length) {
        const t = next[top[1]++]!;
        const s = state.get(t) ?? 0;
        if (s === 1) back.add(`${top[0]}>${t}`);
        else if (s === 0) {
          state.set(t, 1);
          stack.push([t, 0]);
        }
      } else {
        state.set(top[0], 2);
        stack.pop();
      }
    }
  }

  // 2. Longest-path layering on the acyclic graph (back edges reversed).
  const dagOut = new Map<string, string[]>(ids.map((id) => [id, []]));
  const dagIn = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of list) {
    const [a, b] = back.has(edgeKey(e)) ? [e.to, e.from] : [e.from, e.to];
    dagOut.get(a)!.push(b);
    dagIn.get(b)!.push(a);
  }
  const indeg = new Map(ids.map((id) => [id, dagIn.get(id)!.length]));
  const layer = new Map(ids.map((id) => [id, 0]));
  const topo = ids.filter((id) => indeg.get(id) === 0);
  for (let i = 0; i < topo.length; i++) {
    const id = topo[i]!;
    for (const t of dagOut.get(id)!) {
      layer.set(t, Math.max(layer.get(t)!, layer.get(id)! + 1));
      indeg.set(t, indeg.get(t)! - 1);
      if (indeg.get(t) === 0) topo.push(t);
    }
  }
  // Pull sources right, next to their first consumer, so raw inputs don't stretch across the page.
  for (let i = topo.length - 1; i >= 0; i--) {
    const id = topo[i]!;
    const succ = dagOut.get(id)!;
    if (dagIn.get(id)!.length === 0 && succ.length) layer.set(id, Math.min(...succ.map((s) => layer.get(s)!)) - 1);
  }

  // 3. Order within layers: start from topological order, then barycenter sweeps down and up.
  const layers: string[][] = [];
  for (const id of topo) (layers[layer.get(id)!] ??= []).push(id);
  for (let i = 0; i < layers.length; i++) layers[i] ??= [];
  const pos = new Map<string, number>();
  const index = () => layers.forEach((l) => l.forEach((id, i) => pos.set(id, (i + 0.5) / l.length)));
  index();
  for (let sweep = 0; sweep < 8; sweep++) {
    const down = sweep % 2 === 0;
    const order = layers.map((_, i) => i);
    if (!down) order.reverse();
    for (const li of order.slice(1)) {
      const l = layers[li]!;
      const bary = new Map(
        l.map((id) => {
          const nb = down ? dagIn.get(id)! : dagOut.get(id)!;
          return [id, nb.length ? nb.reduce((s, n) => s + pos.get(n)!, 0) / nb.length : pos.get(id)!] as const;
        }),
      );
      l.sort((a, b) => bary.get(a)! - bary.get(b)!);
      l.forEach((id, i) => pos.set(id, (i + 0.5) / l.length));
    }
  }

  // 4. Coordinates: columns per layer, centered vertically.
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const heights = new Map(ids.map((id) => [id, nodeHeight(fieldsOf(byId.get(id)!))]));
  const colHeight = (l: string[]) => l.reduce((s, id) => s + heights.get(id)!, 0) + Math.max(0, l.length - 1) * GAP_Y;
  const maxH = Math.max(HEAD_H, ...layers.map(colHeight));
  const placed = new Map<string, Placed>();
  layers.forEach((l, li) => {
    let y = PAD + (maxH - colHeight(l)) / 2;
    for (const id of l) {
      const node = byId.get(id)!;
      const h = heights.get(id)!;
      placed.set(id, { node, x: PAD + li * (NODE_W + GAP_X), y, h, layer: li, fields: fieldsOf(node) });
      y += h + GAP_Y;
    }
  });
  const cols = Math.max(1, layers.length);
  return { placed, width: PAD * 2 + cols * NODE_W + (cols - 1) * GAP_X, height: PAD * 2 + maxH, back };
}

/** Every node reachable from `start` following edges forward (down) or backward (up). */
export function reach(start: string, edges: LineageEdge[], dir: 'up' | 'down'): Set<string> {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const [a, b] = dir === 'down' ? [e.from, e.to] : [e.to, e.from];
    const l = adj.get(a);
    if (l) l.push(b);
    else adj.set(a, [b]);
  }
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length) {
    const id = queue.pop()!;
    for (const n of adj.get(id) ?? []) {
      if (n !== start && !seen.has(n)) {
        seen.add(n);
        queue.push(n);
      }
    }
  }
  return seen;
}

/** Bezier between two anchor points; backward edges bow out so they don't run through columns. */
export function edgePath(x1: number, y1: number, x2: number, y2: number): string {
  if (x2 > x1 + 8) {
    const dx = Math.max(36, (x2 - x1) / 2);
    return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
  }
  const loop = Math.max(60, Math.abs(y2 - y1) / 3);
  const below = Math.max(y1, y2) + loop;
  return `M${x1},${y1} C${x1 + 90},${y1} ${x1 + 90},${below} ${(x1 + x2) / 2},${below} S${x2 - 90},${y2} ${x2},${y2}`;
}
