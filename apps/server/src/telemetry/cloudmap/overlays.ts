// Overlays of the cloud map: health (monitors, open alerts, hosts, databases and the registered
// health sources), cost (cost_items and the registered cost sources), security (exposure,
// encryption, open security signals and the registered security sources), recent changes and a
// host metric. Values are keyed by resource id; sources may key them by any alias.
import { and, desc, eq, gt, gte, inArray, lte, ne, sql } from 'drizzle-orm';
import { alerts, catalogEntities, cloudResourceChanges, costItems, dbmInstances, monitors, serviceDefinitions, siemSignals } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type {
  ChangeAction,
  ChangeValue,
  CloudResource,
  CostValue,
  EdgeKind,
  FindingSeverity,
  HealthStatus,
  HealthValue,
  HostMetric,
  OverlayKind,
  OverlayValues,
  SecurityFinding,
  SecurityValue,
} from '../../shared/cloudmap';
import { HOST_METRIC_INFO } from '../../shared/cloudmap';
import type { HostRow } from '../../shared/infrastructure';
import { loadHostRows } from '../hosts/store';
import { exposureOf, isWebExposure } from './graph';
import { shortId } from './layout';
import { listCostOverlaySources, listHealthOverlaySources, listSecurityOverlaySources } from './registry';
import { serviceId } from './sources/apm';
import { hostId } from './sources/hosts';

const DAY = 86_400_000;
export const COST_WINDOW_DAYS = 30;
export const DEFAULT_CHANGE_HOURS = 24;
const SIGNAL_WINDOW_MS = 7 * DAY;
const MAX_ALERTS = 5000;
const MAX_REASONS = 6;

// ---------------------------------------------------------------- aliases

/**
 * Resolves ids, aliases and (when unambiguous) short ids and names to resource ids. Ids win over
 * aliases, aliases over the weak keys; a weak key two resources share resolves to nothing.
 */
export class AliasIndex {
  private readonly strong = new Map<string, string>();
  private readonly weak = new Map<string, string | null>();
  private readonly ips = new Map<string, string | null>();

  constructor(resources: Array<Pick<CloudResource, 'id' | 'name' | 'aliases' | 'attrs'>>) {
    for (const r of resources) this.strong.set(r.id, r.id);
    for (const r of resources) for (const a of r.aliases ?? []) if (!this.strong.has(a)) this.strong.set(a, r.id);
    const addWeak = (map: Map<string, string | null>, key: string | null | undefined, id: string) => {
      if (!key) return;
      const prev = map.get(key);
      if (prev === undefined) map.set(key, id);
      else if (prev !== id) map.set(key, null);
    };
    for (const r of resources) {
      addWeak(this.weak, shortId(r.id), r.id);
      addWeak(this.weak, r.name, r.id);
      addWeak(this.weak, r.name?.toLowerCase(), r.id);
      const a = r.attrs ?? {};
      for (const k of ['privateIp', 'publicIp', 'ip', 'dnsName', 'endpoint']) if (typeof a[k] === 'string') addWeak(this.ips, a[k] as string, r.id);
      if (Array.isArray(a.ips)) for (const ip of a.ips) if (typeof ip === 'string') addWeak(this.ips, ip, r.id);
    }
  }

  /** The resource id an id or alias stands for. */
  get(key: string | null | undefined): string | null {
    if (!key) return null;
    return this.strong.get(key) ?? null;
  }

  /** Like get, then the unambiguous short ids, names, IPs and DNS names. */
  resolve(key: string | null | undefined): string | null {
    if (!key) return null;
    return this.strong.get(key) ?? this.weak.get(key) ?? this.weak.get(key.toLowerCase()) ?? this.ips.get(key) ?? null;
  }
}

// ---------------------------------------------------------------- shared helpers

export const HEALTH_RANK: Record<HealthStatus, number> = { unknown: 0, ok: 1, warn: 2, critical: 3 };
export const SEVERITY_RANK: Record<FindingSeverity, number> = { low: 1, medium: 2, high: 3, critical: 4 };

class HealthBag {
  readonly values = new Map<string, HealthValue>();

  add(id: string | null, status: HealthStatus, reason?: string): void {
    if (!id) return;
    const cur = this.values.get(id);
    if (!cur) {
      this.values.set(id, { status, reasons: reason ? [reason] : [] });
      return;
    }
    if (HEALTH_RANK[status] > HEALTH_RANK[cur.status]) cur.status = status;
    if (reason && !cur.reasons.includes(reason)) {
      // Worse reasons first.
      if (status === 'critical' || (status === 'warn' && cur.status !== 'critical')) cur.reasons.unshift(reason);
      else cur.reasons.push(reason);
      if (cur.reasons.length > MAX_REASONS) cur.reasons.length = MAX_REASONS;
    }
  }
}

const hostOf = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value.trim()) return null;
  const v = value.trim();
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return new URL(v).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
  return v.replace(/:\d+$/, '').toLowerCase();
};

interface MonitorRow {
  id: string;
  name: string;
  status: string;
  serviceId: string | null;
  tags: string[];
  config: Record<string, unknown>;
}

/** Resource ids a monitor watches: by tags (resource:, host:, service:), its target host and its on-call service's telemetry services. */
export function monitorTargets(m: MonitorRow, index: AliasIndex, servicesOfOncall: Map<string, string[]>): string[] {
  const out = new Set<string>();
  for (const tag of m.tags ?? []) {
    const i = tag.indexOf(':');
    if (i <= 0) continue;
    const key = tag.slice(0, i);
    const value = tag.slice(i + 1);
    if (!value) continue;
    const id =
      key === 'resource' || key === 'resource_id' || key === 'arn'
        ? index.resolve(value)
        : key === 'host'
          ? (index.get(hostId(value)) ?? index.resolve(value))
          : key === 'service'
            ? index.get(serviceId(value))
            : null;
    if (id) out.add(id);
  }
  for (const k of ['url', 'hostname', 'host']) {
    const h = hostOf(m.config?.[k]);
    if (!h) continue;
    const id = index.get(hostId(h)) ?? index.resolve(h);
    if (id) out.add(id);
  }
  if (!out.size && m.serviceId) for (const svc of servicesOfOncall.get(m.serviceId) ?? []) {
    const id = index.get(serviceId(svc));
    if (id) out.add(id);
  }
  return [...out];
}

/** Telemetry services by the on-call service that is paged for them (catalog and service definitions). */
async function servicesByOncall(ctx: Ctx): Promise<Map<string, string[]>> {
  const [entities, defs] = await Promise.all([
    ctx.db
      .select({ name: catalogEntities.name, oncall: catalogEntities.oncallServiceId })
      .from(catalogEntities)
      .where(and(eq(catalogEntities.kind, 'service'), sql`${catalogEntities.oncallServiceId} is not null`)),
    ctx.db
      .select({ name: serviceDefinitions.service, oncall: serviceDefinitions.oncallServiceId })
      .from(serviceDefinitions)
      .where(sql`${serviceDefinitions.oncallServiceId} is not null`),
  ]);
  const out = new Map<string, string[]>();
  for (const row of [...entities, ...defs]) {
    if (!row.oncall) continue;
    const list = out.get(row.oncall) ?? [];
    if (!list.includes(row.name)) list.push(row.name);
    out.set(row.oncall, list);
  }
  return out;
}

// ---------------------------------------------------------------- health

const ALERT_SEVERITY: Record<string, HealthStatus> = { critical: 'critical', high: 'critical', warning: 'warn', info: 'warn' };

/** Resource ids an open alert is about: dedup key cloudmap:[<rule id>:]<id>, meta.resource/host, its monitor, else its service's telemetry services. */
function alertTargets(
  a: { dedupKey: string | null; monitorId: string | null; serviceId: string; meta: Record<string, unknown> | null },
  index: AliasIndex,
  monitorMap: Map<string, string[]>,
  servicesOfOncall: Map<string, string[]>,
): string[] {
  const out = new Set<string>();
  if (a.dedupKey?.startsWith('cloudmap:')) {
    // cloudmap:<resource id>, or cloudmap:<rule id>:<resource id> from an infrastructure rule.
    const key = a.dedupKey.slice('cloudmap:'.length);
    const id = index.resolve(key) ?? index.resolve(key.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i, ''));
    if (id) out.add(id);
  }
  const meta = a.meta ?? {};
  for (const k of ['resource', 'resourceId', 'resource_id', 'arn']) {
    const id = typeof meta[k] === 'string' ? index.resolve(meta[k] as string) : null;
    if (id) out.add(id);
  }
  for (const k of ['host', 'hostname']) {
    if (typeof meta[k] !== 'string') continue;
    const id = index.get(hostId(meta[k] as string)) ?? index.resolve(meta[k] as string);
    if (id) out.add(id);
  }
  if (typeof meta.service === 'string') {
    const id = index.get(serviceId(meta.service));
    if (id) out.add(id);
  }
  if (a.monitorId) for (const id of monitorMap.get(a.monitorId) ?? []) out.add(id);
  if (!out.size) {
    for (const svc of servicesOfOncall.get(a.serviceId) ?? []) {
      const id = index.get(serviceId(svc));
      if (id) out.add(id);
    }
  }
  return [...out];
}

const ago = (ms: number) => {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};

async function healthOverlay(
  ctx: Ctx,
  resources: CloudResource[],
  edges: Array<{ from: string; to: string; kind: EdgeKind }>,
  index: AliasIndex,
  now: number,
  hostRows: () => Promise<HostRow[]>,
): Promise<Record<string, HealthValue>> {
  const bag = new HealthBag();
  const oncall = await servicesByOncall(ctx);

  // Monitors.
  const mons = (await ctx.db
    .select({ id: monitors.id, name: monitors.name, status: monitors.status, serviceId: monitors.serviceId, tags: monitors.tags, config: monitors.config })
    .from(monitors)
    .where(eq(monitors.enabled, true))) as MonitorRow[];
  const monitorMap = new Map<string, string[]>();
  for (const m of mons) {
    const targets = monitorTargets(m, index, oncall);
    monitorMap.set(m.id, targets);
    const status: HealthStatus | null = m.status === 'down' ? 'critical' : m.status === 'degraded' ? 'warn' : m.status === 'up' ? 'ok' : null;
    if (!status) continue;
    const reason = status === 'ok' ? undefined : `Monitor “${m.name}” ${m.status}`;
    for (const id of targets) bag.add(id, status, reason);
  }

  // Open alerts.
  const open = await ctx.db
    .select({ id: alerts.id, summary: alerts.summary, severity: alerts.severity, status: alerts.status, dedupKey: alerts.dedupKey, monitorId: alerts.monitorId, serviceId: alerts.serviceId, meta: alerts.meta })
    .from(alerts)
    .where(inArray(alerts.status, ['triggered', 'acknowledged']))
    .orderBy(desc(alerts.createdAt))
    .limit(MAX_ALERTS);
  for (const a of open) {
    const status = a.status === 'acknowledged' ? 'warn' : (ALERT_SEVERITY[a.severity] ?? 'warn');
    const reason = `Alert #${a.id} ${a.status === 'acknowledged' ? 'acknowledged' : 'open'}: ${a.summary}`.slice(0, 200);
    for (const id of alertTargets({ ...a, meta: a.meta as Record<string, unknown> | null }, index, monitorMap, oncall)) bag.add(id, status, reason);
  }

  // Hosts.
  for (const h of await hostRows()) {
    const id = index.get(hostId(h.name));
    if (!id) continue;
    const since = ago(now - Date.parse(h.lastSeenAt));
    if (h.muted) bag.add(id, 'unknown', 'Host muted');
    else if (h.status === 'down') bag.add(id, 'critical', `Host not reporting (last seen ${since} ago)`);
    else if (h.status === 'stale') bag.add(id, 'warn', `Host reporting late (last seen ${since} ago)`);
    else bag.add(id, 'ok');
  }

  // Monitored databases.
  const dbs = await ctx.db.select({ id: dbmInstances.id, name: dbmInstances.name, status: dbmInstances.status, lastError: dbmInstances.lastError }).from(dbmInstances).where(eq(dbmInstances.enabled, true));
  for (const d of dbs) {
    const id = index.get(`dbm:${d.id}`);
    if (!id) continue;
    if (d.status === 'error') bag.add(id, 'critical', `Database monitoring error${d.lastError ? `: ${d.lastError.slice(0, 120)}` : ''}`);
    else if (d.status === 'degraded') bag.add(id, 'warn', 'Database monitoring degraded');
    else if (d.status === 'ok') bag.add(id, 'ok');
  }

  // Registered health sources.
  for (const src of listHealthOverlaySources()) {
    try {
      const values = await src.health(ctx, resources, { now });
      for (const [key, v] of values) {
        const id = index.resolve(key);
        if (!id) continue;
        if (!v.reasons.length) bag.add(id, v.status);
        for (const reason of v.reasons) bag.add(id, v.status, reason);
      }
    } catch (err) {
      ctx.log.warn(`cloud map: health source ${src.id} failed: ${errorMessage(err)}`);
    }
  }

  // A failing service marks the infrastructure it runs on (deployments, pods, hosts) as degraded.
  const byId = new Map(resources.map((r) => [r.id, r]));
  const runsOn = new Map<string, string[]>();
  for (const e of edges) {
    if (e.kind !== 'runs_on') continue;
    const list = runsOn.get(e.from) ?? [];
    list.push(e.to);
    runsOn.set(e.from, list);
  }
  for (const [id, v] of [...bag.values]) {
    const r = byId.get(id);
    if (!r || r.type !== 'apm.service' || v.status !== 'critical') continue;
    const seen = new Set<string>([id]);
    const queue = [...(runsOn.get(id) ?? [])];
    while (queue.length) {
      const next = queue.shift()!;
      if (seen.has(next)) continue;
      seen.add(next);
      bag.add(next, 'warn', `${r.name} is failing and runs here`);
      queue.push(...(runsOn.get(next) ?? []));
    }
  }
  return Object.fromEntries(bag.values);
}

// ---------------------------------------------------------------- cost

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function costOverlay(ctx: Ctx, resources: CloudResource[], index: AliasIndex, now: number): Promise<Record<string, CostValue>> {
  const out = new Map<string, CostValue>();
  const add = (key: string, monthly: number, currency: string, source: string) => {
    const id = index.resolve(key);
    if (!id || !Number.isFinite(monthly)) return;
    const cur = out.get(id);
    if (cur && cur.currency === currency) cur.monthly += monthly;
    else if (!cur) out.set(id, { monthly, currency, source });
  };
  const rows = await ctx.db
    .select({ resourceId: costItems.resourceId, currency: costItems.currency, cost: sql<number>`sum(${costItems.effectiveCost})` })
    .from(costItems)
    .where(and(gte(costItems.day, isoDay(now - COST_WINDOW_DAYS * DAY)), lte(costItems.day, isoDay(now)), ne(costItems.resourceId, '')))
    .groupBy(costItems.resourceId, costItems.currency);
  for (const r of rows) add(r.resourceId, Number(r.cost), r.currency, 'cost');
  for (const src of listCostOverlaySources()) {
    try {
      const values = await src.costs(ctx, resources, { now });
      for (const [key, v] of values) add(key, v.monthly, v.currency, src.id);
    } catch (err) {
      ctx.log.warn(`cloud map: cost source ${src.id} failed: ${errorMessage(err)}`);
    }
  }
  for (const v of out.values()) v.monthly = Math.round(v.monthly * 100) / 100;
  return Object.fromEntries(out);
}

// ---------------------------------------------------------------- security

const SIGNAL_SEVERITY: Record<string, FindingSeverity> = { info: 'low', low: 'low', medium: 'medium', high: 'high', critical: 'critical' };

/** Built-in findings of one resource: internet exposure and unencrypted storage. */
export function resourceFindings(r: Pick<CloudResource, 'id' | 'type' | 'attrs'>): SecurityFinding[] {
  const out: SecurityFinding[] = [];
  const exposed = exposureOf(r);
  if (exposed) out.push({ id: `exposure:${r.id}`, title: `Reachable from the internet: ${exposed}`, severity: isWebExposure(exposed) ? 'low' : 'high', source: 'cloudmap' });
  const a = r.attrs ?? {};
  if (a.encrypted === false || a.storageEncrypted === false || a.encryption === 'none') out.push({ id: `encryption:${r.id}`, title: 'Data at rest is not encrypted', severity: 'medium', source: 'cloudmap' });
  return out;
}

async function securityOverlay(ctx: Ctx, resources: CloudResource[], index: AliasIndex, now: number): Promise<Record<string, SecurityValue>> {
  const out = new Map<string, SecurityFinding[]>();
  const add = (id: string | null, f: SecurityFinding) => {
    if (!id) return;
    const list = out.get(id) ?? [];
    if (!list.some((x) => x.id === f.id)) list.push(f);
    out.set(id, list);
  };
  for (const r of resources) for (const f of resourceFindings(r)) add(r.id, f);

  const signals = await ctx.db
    .select({ id: siemSignals.id, title: siemSignals.title, severity: siemSignals.severity, entities: siemSignals.entities })
    .from(siemSignals)
    .where(and(ne(siemSignals.status, 'archived'), gt(siemSignals.lastSeen, new Date(now - SIGNAL_WINDOW_MS))))
    .orderBy(desc(siemSignals.lastSeen))
    .limit(2000);
  for (const s of signals) {
    const finding: SecurityFinding = { id: `signal:${s.id}`, title: s.title, severity: SIGNAL_SEVERITY[s.severity] ?? 'medium', source: 'siem', href: `/security/signals/${s.id}` };
    const ids = new Set<string>();
    for (const e of s.entities ?? []) {
      const id = e.type === 'host' ? (index.get(hostId(e.value)) ?? index.resolve(e.value)) : index.resolve(e.value);
      if (id) ids.add(id);
    }
    for (const id of ids) add(id, finding);
  }

  for (const src of listSecurityOverlaySources()) {
    try {
      const values = await src.findings(ctx, resources, { now });
      for (const [key, findings] of values) {
        const id = index.resolve(key);
        for (const f of findings) add(id, { ...f, source: f.source || src.id });
      }
    } catch (err) {
      ctx.log.warn(`cloud map: security source ${src.id} failed: ${errorMessage(err)}`);
    }
  }
  const result: Record<string, SecurityValue> = {};
  for (const [id, findings] of out) {
    findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || (a.id < b.id ? -1 : 1));
    result[id] = { severity: findings[0]!.severity, findings: findings.slice(0, 20) };
  }
  return result;
}

// ---------------------------------------------------------------- changes

async function changesOverlay(ctx: Ctx, index: AliasIndex, at: number, hours: number): Promise<Record<string, ChangeValue>> {
  const rows = await ctx.db
    .select({ resourceId: cloudResourceChanges.resourceId, at: cloudResourceChanges.at, action: cloudResourceChanges.action })
    .from(cloudResourceChanges)
    .where(and(gt(cloudResourceChanges.at, new Date(at - hours * 3_600_000)), lte(cloudResourceChanges.at, new Date(at))))
    .orderBy(desc(cloudResourceChanges.at))
    .limit(20_000);
  const out: Record<string, ChangeValue> = {};
  for (const r of rows) {
    const id = index.get(r.resourceId) ?? r.resourceId;
    const cur = out[id];
    if (cur) cur.count++;
    else out[id] = { at: r.at.toISOString(), action: r.action as ChangeAction, count: 1 };
  }
  return out;
}

// ---------------------------------------------------------------- metric

export const METRIC_INFO = HOST_METRIC_INFO;

function metricOverlay(rows: HostRow[], index: AliasIndex, metric: HostMetric): NonNullable<OverlayValues['metric']> {
  const values: Record<string, number> = {};
  for (const h of rows) {
    const id = index.get(hostId(h.name));
    const v = h.metrics[metric];
    if (id && typeof v === 'number' && Number.isFinite(v)) values[id] = Math.round(v * 100) / 100;
  }
  return { name: metric, unit: METRIC_INFO[metric].unit, values };
}

// ---------------------------------------------------------------- entry point

export interface OverlayRequest {
  kinds: OverlayKind[];
  now: number;
  /** The changes overlay shows changes in the `changeHours` before this time (the time slider). */
  at?: number;
  changeHours?: number;
  metric?: HostMetric;
}

/** Computes the requested overlays for these resources; one failing overlay does not fail the others. */
export async function computeOverlays(
  ctx: Ctx,
  resources: CloudResource[],
  edges: Array<{ from: string; to: string; kind: EdgeKind }>,
  req: OverlayRequest,
  index = new AliasIndex(resources),
): Promise<OverlayValues> {
  const kinds = new Set(req.kinds);
  let hosts: Promise<HostRow[]> | null = null;
  const hostRows = () => (hosts ??= loadHostRows(ctx, req.now));
  const out: OverlayValues = {};
  const run = async <K extends keyof OverlayValues>(kind: K, fn: () => Promise<OverlayValues[K]>) => {
    try {
      out[kind] = await fn();
    } catch (err) {
      ctx.log.warn(`cloud map: ${kind} overlay failed: ${errorMessage(err)}`);
    }
  };
  await Promise.all([
    kinds.has('health') ? run('health', () => healthOverlay(ctx, resources, edges, index, req.now, hostRows)) : null,
    kinds.has('cost') ? run('cost', () => costOverlay(ctx, resources, index, req.now)) : null,
    kinds.has('security') ? run('security', () => securityOverlay(ctx, resources, index, req.now)) : null,
    kinds.has('changes') ? run('changes', () => changesOverlay(ctx, index, req.at ?? req.now, req.changeHours ?? DEFAULT_CHANGE_HOURS)) : null,
    kinds.has('metric') ? run('metric', async () => metricOverlay(await hostRows(), index, req.metric ?? 'cpu')) : null,
  ]);
  return out;
}
