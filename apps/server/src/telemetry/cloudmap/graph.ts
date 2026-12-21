// Pure graph helpers of the cloud map: validating what sources report, merging resources that are
// the same thing seen by several sources (shared ids or aliases), resolving edges and container
// fields to canonical ids, and diffing two states of a resource.
import { createHash } from 'node:crypto';
import { EDGE_KINDS, type DiffEntry, type EdgeKind, type ResourceGraph } from '../../shared/cloudmap';

export const LIMITS = {
  id: 512,
  name: 256,
  field: 512,
  tags: 64,
  tagKey: 128,
  tagValue: 256,
  aliases: 16,
  /** Serialized attrs per resource. */
  attrsBytes: 8192,
  /** Resources and edges per source and collection. */
  resources: 50_000,
  edges: 100_000,
};

export const TRACKED_FIELDS = ['provider', 'type', 'name', 'account', 'region', 'zone', 'vpc', 'subnet', 'cluster', 'namespace', 'parentId', 'service', 'owner'] as const;
export type TrackedField = (typeof TRACKED_FIELDS)[number];

/** A resource after validation and merging (what is stored in cloud_resources). */
export interface GraphResource {
  id: string;
  provider: string;
  type: string;
  name: string;
  account: string | null;
  region: string | null;
  zone: string | null;
  vpc: string | null;
  subnet: string | null;
  cluster: string | null;
  namespace: string | null;
  parentId: string | null;
  service: string | null;
  owner: string | null;
  tags: Record<string, string>;
  attrs: Record<string, unknown>;
  aliases: string[];
  sources: string[];
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  source: string;
  attrs: Record<string, unknown>;
}

export interface SourceGraph {
  source: string;
  priority: number;
  graph: ResourceGraph;
}

const TYPE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const EDGE_KIND_SET: ReadonlySet<string> = new Set(EDGE_KINDS);

const str = (v: unknown, max: number): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
};

/** JSON-safe deep copy (drops functions, undefined and non-finite numbers; caps depth). */
function jsonSafe(v: unknown, depth = 0): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (depth > 6) return null;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => jsonSafe(x, depth + 1));
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x === undefined || typeof x === 'function') continue;
      out[k.slice(0, 128)] = jsonSafe(x, depth + 1);
    }
    return out;
  }
  return null;
}

/** JSON with sorted object keys: equal values always serialize the same. */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const keys = Object.keys(v as Record<string, unknown>)
    .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`).join(',')}}`;
}

function cleanTags(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let n = 0;
  for (const k of Object.keys(raw as Record<string, unknown>).sort()) {
    const key = str(k, LIMITS.tagKey);
    const v = (raw as Record<string, unknown>)[k];
    const value = typeof v === 'string' ? v.trim().slice(0, LIMITS.tagValue) : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null;
    if (!key || value === null) continue;
    out[key] = value;
    if (++n >= LIMITS.tags) break;
  }
  return out;
}

function cleanAttrs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const attrs = jsonSafe(raw) as Record<string, unknown>;
  if (JSON.stringify(attrs).length <= LIMITS.attrsBytes) return attrs;
  // Keep the small keys (in key order) that fit, and say it was cut.
  const out: Record<string, unknown> = {};
  let size = 32;
  for (const k of Object.keys(attrs).sort()) {
    const n = JSON.stringify(attrs[k]).length + k.length + 4;
    if (size + n > LIMITS.attrsBytes) continue;
    out[k] = attrs[k];
    size += n;
  }
  out._truncated = true;
  return out;
}

/** Validates one reported resource; null when it is unusable (no id, provider or type). */
export function normalizeResource(raw: unknown, source: string): GraphResource | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id, LIMITS.id);
  const provider = str(r.provider, 32)?.toLowerCase() ?? null;
  const type = str(r.type, 64)?.toLowerCase() ?? null;
  if (!id || !provider || !type || !PROVIDER_RE.test(provider) || !TYPE_RE.test(type)) return null;
  const tags = cleanTags(r.tags);
  const field = (k: string) => str(r[k], LIMITS.field);
  const aliases = new Set<string>();
  if (Array.isArray(r.aliases)) {
    for (const a of r.aliases) {
      const s = str(a, LIMITS.id);
      if (s && s !== id) aliases.add(s);
      if (aliases.size >= LIMITS.aliases) break;
    }
  }
  return {
    id,
    provider,
    type,
    name: str(r.name, LIMITS.name) ?? tags.Name ?? tags.name ?? (id.split(/[/:]/).filter(Boolean).pop() || id),
    account: field('account'),
    region: field('region'),
    zone: field('zone'),
    vpc: field('vpc'),
    subnet: field('subnet'),
    cluster: field('cluster'),
    namespace: field('namespace'),
    parentId: field('parentId'),
    service: field('service') ?? tags.service ?? null,
    owner: field('owner') ?? tags.team ?? tags.owner ?? null,
    tags,
    attrs: cleanAttrs(r.attrs),
    aliases: [...aliases].sort(),
    sources: [source],
  };
}

export function normalizeEdge(raw: unknown): { from: string; to: string; kind: EdgeKind; attrs: Record<string, unknown> } | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  const from = str(e.from, LIMITS.id);
  const to = str(e.to, LIMITS.id);
  const kind = str(e.kind, 32);
  if (!from || !to || !kind || !EDGE_KIND_SET.has(kind)) return null;
  return { from, to, kind: kind as EdgeKind, attrs: cleanAttrs(e.attrs) };
}

/** Fields that hold another resource's id (or alias). */
export const CONTAINER_FIELDS = ['account', 'vpc', 'subnet', 'cluster', 'namespace', 'parentId'] as const;

export interface MergedGraph {
  resources: GraphResource[];
  edges: GraphEdge[];
  /** Every id and alias → the canonical resource id. */
  aliases: Map<string, string>;
  dropped: { resources: number; edges: number };
}

/**
 * Merges the graphs of several sources. Resources sharing an id or alias are one resource: the
 * source with the lowest priority wins each field, tags and attrs are unioned (winner first) and
 * every member id becomes an alias. Container fields (account, vpc, subnet, cluster, namespace,
 * parentId) and edge ends are resolved through the aliases; edges to unknown resources and
 * self-loops are dropped. The result does not depend on the order resources are reported in.
 */
export function mergeGraphs(outputs: SourceGraph[]): MergedGraph {
  const ordered = [...outputs].sort((a, b) => a.priority - b.priority || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
  const items: GraphResource[] = [];
  let droppedResources = 0;
  for (const out of ordered) {
    const local: GraphResource[] = [];
    for (const raw of (out.graph.resources ?? []).slice(0, LIMITS.resources)) {
      const r = normalizeResource(raw, out.source);
      if (r) local.push(r);
      else droppedResources++;
    }
    droppedResources += Math.max(0, (out.graph.resources?.length ?? 0) - LIMITS.resources);
    // Within a source, order by id so that merging never depends on the reported order.
    local.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    items.push(...local);
  }

  // Union-find over ids and aliases.
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const owner = new Map<string, number>();
  items.forEach((r, i) => {
    for (const key of [r.id, ...r.aliases]) {
      const j = owner.get(key);
      if (j === undefined) owner.set(key, i);
      else {
        const a = find(i);
        const b = find(j);
        if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
      }
    }
  });
  const groups = new Map<number, number[]>();
  items.forEach((_, i) => {
    const root = find(i);
    const g = groups.get(root);
    if (g) g.push(i);
    else groups.set(root, [i]);
  });

  const merged: GraphResource[] = [];
  const aliasMap = new Map<string, string>();
  for (const members of groups.values()) {
    members.sort((a, b) => a - b);
    const primary = items[members[0]!]!;
    const m: GraphResource = { ...primary, tags: { ...primary.tags }, attrs: { ...primary.attrs }, aliases: [...primary.aliases], sources: [...primary.sources] };
    for (const idx of members.slice(1)) {
      const o = items[idx]!;
      for (const f of ['account', 'region', 'zone', 'vpc', 'subnet', 'cluster', 'namespace', 'parentId', 'service', 'owner'] as const) m[f] ??= o[f];
      m.tags = { ...o.tags, ...m.tags };
      m.attrs = { ...o.attrs, ...m.attrs };
      m.aliases.push(o.id, ...o.aliases);
      for (const s of o.sources) if (!m.sources.includes(s)) m.sources.push(s);
    }
    m.aliases = [...new Set(m.aliases)].filter((a) => a !== m.id).sort().slice(0, LIMITS.aliases * 2);
    for (const idx of members) {
      const o = items[idx]!;
      aliasMap.set(o.id, m.id);
      for (const a of o.aliases) aliasMap.set(a, m.id);
    }
    merged.push(m);
  }
  // Ids win over aliases: an alias equal to another resource's id never redirects that id.
  for (const r of merged) aliasMap.set(r.id, r.id);

  for (const r of merged) {
    for (const f of CONTAINER_FIELDS) {
      const v = r[f];
      if (v) r[f] = aliasMap.get(v) ?? v;
    }
    if (r.parentId === r.id) r.parentId = null;
  }
  merged.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const edges = new Map<string, GraphEdge>();
  let droppedEdges = 0;
  for (const out of ordered) {
    const list = out.graph.edges ?? [];
    droppedEdges += Math.max(0, list.length - LIMITS.edges);
    for (const raw of list.slice(0, LIMITS.edges)) {
      const e = normalizeEdge(raw);
      const from = e && aliasMap.get(e.from);
      const to = e && aliasMap.get(e.to);
      if (!e || !from || !to || from === to) {
        droppedEdges++;
        continue;
      }
      const key = `${from}\u0000${to}\u0000${e.kind}`;
      if (!edges.has(key)) edges.set(key, { from, to, kind: e.kind, source: out.source, attrs: e.attrs });
    }
  }
  const edgeList = [...edges.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, e]) => e);
  return { resources: merged, edges: edgeList, aliases: aliasMap, dropped: { resources: droppedResources, edges: droppedEdges } };
}

/** The part of a resource whose change is a change event (not its aliases or reporting sources). */
export function trackedState(r: Pick<GraphResource, TrackedField | 'tags' | 'attrs'>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of TRACKED_FIELDS) out[f] = r[f] ?? null;
  out.tags = r.tags ?? {};
  out.attrs = r.attrs ?? {};
  return out;
}

export function resourceHash(r: Pick<GraphResource, TrackedField | 'tags' | 'attrs'>): string {
  return createHash('sha1').update(stableStringify(trackedState(r))).digest('hex');
}

const clip = (v: unknown): unknown => {
  if (v === undefined) return null;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s.length <= 500) return v;
  return `${s.slice(0, 497)}...`;
};

/** Field-level differences (fields, then tags.<key>, then attrs.<key>); at most 100. */
export function diffResources(before: Pick<GraphResource, TrackedField | 'tags' | 'attrs'>, after: Pick<GraphResource, TrackedField | 'tags' | 'attrs'>): DiffEntry[] {
  const out: DiffEntry[] = [];
  for (const f of TRACKED_FIELDS) {
    const a = before[f] ?? null;
    const b = after[f] ?? null;
    if (a !== b) out.push({ path: f, before: a, after: b });
  }
  const bt = before.tags ?? {};
  const at = after.tags ?? {};
  for (const k of [...new Set([...Object.keys(bt), ...Object.keys(at)])].sort()) {
    if (bt[k] !== at[k]) out.push({ path: `tags.${k}`, before: bt[k] ?? null, after: at[k] ?? null });
  }
  const ba = before.attrs ?? {};
  const aa = after.attrs ?? {};
  for (const k of [...new Set([...Object.keys(ba), ...Object.keys(aa)])].sort()) {
    if (stableStringify(ba[k]) !== stableStringify(aa[k])) out.push({ path: `attrs.${k}`, before: clip(ba[k]), after: clip(aa[k]) });
  }
  return out.slice(0, 100);
}

// ---------------------------------------------------------------- exposure

const OPEN_CIDRS = new Set(['0.0.0.0/0', '::/0']);

/**
 * Why a resource is reachable from the internet, or null. Looks at the attributes sources report
 * (`public`, `publicIp`, `publiclyAccessible`, `publicAccess`, `acl`, ingress rules open to
 * 0.0.0.0/0). Load balancers and NAT gateways are public by design and only count through these
 * explicit flags or open ingress rules.
 */
export function exposureOf(r: { type: string; attrs: Record<string, unknown> }): string | null {
  const a = r.attrs;
  const ingress = Array.isArray(a.ingress) ? (a.ingress as unknown[]) : [];
  // HTTP(S) open to the world is what a public load balancer is for: reported only when nothing
  // else is open.
  let web: string | null = null;
  for (const rule of ingress) {
    if (!rule || typeof rule !== 'object') continue;
    const x = rule as Record<string, unknown>;
    const cidrs = [x.cidr, ...(Array.isArray(x.cidrs) ? x.cidrs : [])].filter((c): c is string => typeof c === 'string');
    const open = cidrs.find((c) => OPEN_CIDRS.has(c.trim()));
    if (open) {
      const port = x.port ?? x.fromPort ?? x.ports;
      const reason = `Ingress from ${open}${port !== undefined && port !== null ? ` on port ${String(port)}` : ''}`;
      if (WEB_PORTS.has(String(port))) web ??= reason;
      else return reason;
    }
  }
  if (a.publiclyAccessible === true) return 'Publicly accessible';
  if (a.public === true || a.publicAccess === true || a.publicAccess === 'public') return 'Public access enabled';
  if (typeof a.acl === 'string' && /^public/i.test(a.acl)) return `Public ACL (${a.acl})`;
  if (typeof a.publicIp === 'string' && a.publicIp && r.type !== 'aws.nat-gateway' && r.type !== 'aws.elb.load-balancer') return `Public IP ${a.publicIp}`;
  return web;
}

const WEB_PORTS = new Set(['80', '443']);

/** True when the only exposure is HTTP(S) (a public load balancer or web server): low severity. */
export const isWebExposure = (reason: string) => / on port (80|443)$/.test(reason);
