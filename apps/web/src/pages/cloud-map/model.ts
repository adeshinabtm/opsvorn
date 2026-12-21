import {
  HOST_METRIC_INFO,
  resourceTypeInfo,
  type ChangeValue,
  type FindingSeverity,
  type HealthStatus,
  type HostMetric,
  type LayoutGroup,
  type LayoutNode,
  type MapResource,
  type MapResponse,
} from '@shared/cloudmap';
import { worseHealth, worseSeverity } from './parts';

/** Overlay values of one map node; aggregates roll up their members (worst health, summed cost, latest change). */
export interface NodeOverlay {
  health: HealthStatus | null;
  reasons: string[];
  cost: number | null;
  security: FindingSeverity | null;
  findings: number;
  change: ChangeValue | null;
  /** The metric value (aggregates: the highest member value). */
  metric: number | null;
}

export interface MapModel {
  nodeById: Map<string, LayoutNode>;
  groupById: Map<string, LayoutGroup>;
  overlay: Map<string, NodeOverlay>;
  /** A group's own resource overlay (a VPC's or cluster's findings, cost, health). */
  groupOverlay: Map<string, NodeOverlay>;
  /** Monthly cost of everything inside each group (cost overlay on). */
  groupCost: Map<string, number>;
  /** Node id → ids of the edges touching it. */
  edgesOf: Map<string, string[]>;
  /** Resource id → the node showing it (aggregates show many). */
  nodeOfResource: Map<string, string>;
  currency: string;
  metric: { name: string; unit: string; max: number } | null;
}

const EMPTY: NodeOverlay = { health: null, reasons: [], cost: null, security: null, findings: 0, change: null, metric: null };

function rollup(map: MapResponse, ids: readonly string[]): NodeOverlay {
  const o = map.overlays;
  if (!o.health && !o.cost && !o.security && !o.changes && !o.metric) return EMPTY;
  let health: HealthStatus | null = null;
  let reasons: string[] = [];
  let cost: number | null = null;
  let security: FindingSeverity | null = null;
  let findings = 0;
  let change: ChangeValue | null = null;
  let changes = 0;
  let metric: number | null = null;
  for (const id of ids) {
    const h = o.health?.[id];
    if (h) {
      const next = worseHealth(health, h.status);
      if (next !== health) reasons = [];
      health = next;
      if (h.status === health && reasons.length < 3) reasons.push(...h.reasons.slice(0, 3 - reasons.length));
    }
    const c = o.cost?.[id];
    if (c) cost = (cost ?? 0) + c.monthly;
    const s = o.security?.[id];
    if (s) {
      security = worseSeverity(security, s.severity);
      findings += s.findings.length;
    }
    const ch = o.changes?.[id];
    if (ch) {
      changes += ch.count;
      if (!change || ch.at > change.at) change = ch;
    }
    const m = o.metric?.values[id];
    if (m !== undefined) metric = metric === null ? m : Math.max(metric, m);
  }
  return { health, reasons, cost, security, findings, change: change && ids.length > 1 ? { ...change, count: changes } : change, metric };
}

export function buildModel(map: MapResponse): MapModel {
  const { nodes, groups, edges } = map.layout;
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const overlay = new Map<string, NodeOverlay>();
  const nodeOfResource = new Map<string, string>();
  for (const n of nodes) {
    const ids = n.aggregate ? n.aggregate.ids : n.resourceId ? [n.resourceId] : [];
    overlay.set(n.id, rollup(map, ids));
    for (const id of ids) nodeOfResource.set(id, n.id);
  }
  const groupOverlay = new Map<string, NodeOverlay>();
  for (const g of groups) if (g.resourceId) groupOverlay.set(g.id, rollup(map, [g.resourceId]));
  const groupCost = new Map<string, number>();
  if (map.overlays.cost) {
    const add = (groupId: string | null, v: number) => {
      for (let g = groupId ? groupById.get(groupId) : undefined; g; g = g.parentId ? groupById.get(g.parentId) : undefined) groupCost.set(g.id, (groupCost.get(g.id) ?? 0) + v);
    };
    for (const n of nodes) {
      const c = overlay.get(n.id)?.cost;
      if (c) add(n.groupId, c);
    }
    for (const g of groups) {
      const c = g.resourceId ? map.overlays.cost[g.resourceId]?.monthly : undefined;
      if (c) add(g.id, c);
    }
  }
  const edgesOf = new Map<string, string[]>();
  for (const e of edges) {
    for (const end of [e.from, e.to]) {
      const l = edgesOf.get(end);
      if (l) l.push(e.id);
      else edgesOf.set(end, [e.id]);
    }
  }
  const currency = Object.values(map.overlays.cost ?? {})[0]?.currency ?? 'USD';
  let metric: MapModel['metric'] = null;
  if (map.overlays.metric) {
    const info = HOST_METRIC_INFO[map.overlays.metric.name as HostMetric];
    const values = Object.values(map.overlays.metric.values);
    const top = values.length ? Math.max(...values) : 0;
    metric = { name: map.overlays.metric.name, unit: map.overlays.metric.unit, max: info?.max ?? (top > 0 ? top : 1) };
  }
  return { nodeById, groupById, overlay, groupOverlay, groupCost, edgesOf, nodeOfResource, currency, metric };
}

// ---------------------------------------------------------------- search

function haystack(r: MapResource): string {
  const tags = Object.entries(r.tags)
    .map(([k, v]) => `${k}:${v}`)
    .join(' ');
  return `${r.name} ${r.id} ${r.type} ${resourceTypeInfo(r.type).label} ${r.service ?? ''} ${r.owner ?? ''} ${r.account ?? ''} ${r.region ?? ''} ${r.zone ?? ''} ${tags}`.toLowerCase();
}

/** Node ids matching a search ("payments", "env:prod rds"; every word must match one resource). Null: no search. */
export function searchMatches(map: MapResponse, q: string): Set<string> | null {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const cache = new Map<string, string>();
  const hay = (id: string) => {
    let h = cache.get(id);
    if (h === undefined) {
      const r = map.resources[id];
      h = r ? haystack(r) : id.toLowerCase();
      cache.set(id, h);
    }
    return h;
  };
  const out = new Set<string>();
  for (const n of map.layout.nodes) {
    const ids = n.aggregate ? n.aggregate.ids : n.resourceId ? [n.resourceId] : [];
    const label = n.label.toLowerCase();
    if (ids.some((id) => words.every((w) => hay(id).includes(w))) || words.every((w) => label.includes(w))) out.add(n.id);
  }
  return out;
}
