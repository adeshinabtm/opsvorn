// Fleet reads for the API and UI: the overview, the device list, the utilization heatmap and the
// device detail. Everything is computed from gpu_devices (latest state) and gpu_usage (5-minute
// buckets), so the views agree with the cost report.
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { gpuDevices, gpuHealthEvents, gpuProcesses } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type {
  GpuDevice,
  GpuDeviceDetail,
  GpuGroupRow,
  GpuHealth,
  GpuHeatmap,
  GpuHeatmapMetric,
  GpuOverview,
  GpuProcess,
  GpuServingSummary,
  GpuSettings,
  GpuUsageSummary,
} from '../../shared/gpu';
import { num, numOrNull, query } from '../metrics/db';
import { basePrice, gpuCostReport, gpuUtilization, hourlyPrice } from './cost';
import { type DeviceRow, toApiDevice, toApiEvent } from './device';
import { gpuJobs } from './jobs';
import { listServingModels } from './serving';
import { loadGpuSettings } from './settings';

const DAY = 86_400_000;
/** Devices unseen for longer drop out of the fleet views (retention deletes them after 30 days). */
const FLEET_MS = DAY;
const SEVERITY_ORDER: Record<string, number> = { critical: 0, warning: 1, info: 2 };

export interface Fleet {
  now: number;
  settings: GpuSettings;
  rows: DeviceRow[];
  devices: GpuDevice[];
  /** Devices that carry utilization: MIG instances, and physical GPUs without live instances. */
  units: GpuDevice[];
}

const teamOf = (d: Pick<GpuDevice, 'team' | 'namespace'>, s: GpuSettings) => d.team ?? (d.namespace ? (s.namespaceTeams[d.namespace] ?? null) : null);

const memPct = (d: GpuDevice) => {
  const used = d.state.memUsedBytes;
  const total = d.state.memTotalBytes ?? d.memoryTotalBytes;
  return used != null && total ? (100 * used) / total : null;
};

export async function loadFleet(ctx: Ctx, opts: { now?: number; all?: boolean } = {}): Promise<Fleet> {
  const now = opts.now ?? Date.now();
  const settings = await loadGpuSettings(ctx);
  const rows = await ctx.db
    .select()
    .from(gpuDevices)
    .where(opts.all ? undefined : sql`${gpuDevices.lastSeenAt} > ${new Date(now - FLEET_MS).toISOString()}::timestamptz`);
  const open = await ctx.db
    .select({ gpuUuid: gpuHealthEvents.gpuUuid, n: sql<number>`count(*)` })
    .from(gpuHealthEvents)
    .where(eq(gpuHealthEvents.status, 'open'))
    .groupBy(gpuHealthEvents.gpuUuid);
  const openBy = new Map(open.map((o) => [o.gpuUuid, num(o.n)]));
  rows.sort((a, b) => a.host.localeCompare(b.host) || (a.gpuIndex ?? 999) - (b.gpuIndex ?? 999) || (a.migProfile ?? '').localeCompare(b.migProfile ?? '') || a.uuid.localeCompare(b.uuid));
  const devices = rows.map((d) =>
    toApiDevice(d, { now, idleUtilPct: settings.idleUtilPct, hourlyPrice: hourlyPrice(settings, d), openEvents: openBy.get(d.uuid) ?? 0 }),
  );
  const parents = new Set(devices.filter((d) => d.migParent && !d.stale).map((d) => d.migParent!));
  const units = devices.filter((d) => !parents.has(d.uuid));
  return { now, settings, rows, devices, units };
}

const underused = (d: GpuDevice, s: GpuSettings) => d.allocated && !d.idle && (d.state.smActive ?? d.state.util ?? 100) < s.underusedSmPct;

function groupRows(units: GpuDevice[], keyOf: (d: GpuDevice) => string | null, s: GpuSettings, limit = 50): GpuGroupRow[] {
  const groups = new Map<string, GpuDevice[]>();
  for (const d of units) {
    const k = keyOf(d) ?? '';
    const list = groups.get(k) ?? [];
    list.push(d);
    groups.set(k, list);
  }
  const avg = (values: Array<number | null | undefined>) => {
    const v = values.filter((x): x is number => x != null && Number.isFinite(x));
    return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
  };
  return [...groups.entries()]
    .map(([key, list]) => {
      const live = list.filter((d) => !d.stale);
      return {
        key,
        gpus: list.length,
        allocated: live.filter((d) => d.allocated).length,
        idle: live.filter((d) => d.idle).length,
        avgUtil: avg(live.map((d) => d.state.util)),
        avgSmActive: avg(live.map((d) => d.state.smActive)),
        memUsedBytes: live.reduce((a, d) => a + (d.state.memUsedBytes ?? 0), 0),
        memTotalBytes: live.reduce((a, d) => a + (d.state.memTotalBytes ?? d.memoryTotalBytes ?? 0), 0),
        hourlyCost: Math.round(list.reduce((a, d) => a + (d.hourlyPrice ?? 0), 0) * 100) / 100,
        issues: list.filter((d) => d.health !== 'ok' || d.openEvents > 0 || d.warnings.length > 0).length,
      };
    })
    .sort((a, b) => b.gpus - a.gpus || a.key.localeCompare(b.key))
    .slice(0, limit);
}

export async function gpuOverview(ctx: Ctx, now = Date.now()): Promise<GpuOverview> {
  const fleet = await loadFleet(ctx, { now });
  const { settings, devices, units } = fleet;
  const physical = devices.filter((d) => !d.migProfile);
  const liveUnits = units.filter((d) => !d.stale);
  // Stale GPUs keep their health: one that fell off the bus is stale and lost (critical XID, lost event).
  const health = (h: GpuHealth) => physical.filter((d) => d.health === h).length;
  const avg = (values: Array<number | null>) => {
    const v = values.filter((x): x is number => x !== null && Number.isFinite(x));
    return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
  };
  const [report, events, processes, serving, jobs] = await Promise.all([
    gpuCostReport(ctx, { from: now - DAY, to: now, groupBy: 'team' }),
    ctx.db.select().from(gpuHealthEvents).where(eq(gpuHealthEvents.status, 'open')).orderBy(desc(gpuHealthEvents.lastSeenAt)).limit(200),
    ctx.db
      .select()
      .from(gpuProcesses)
      .where(sql`${gpuProcesses.seenAt} > ${new Date(now - 10 * 60_000).toISOString()}::timestamptz`)
      .orderBy(desc(gpuProcesses.usedMemoryBytes))
      .limit(10),
    listServingModels(ctx, { now }),
    gpuJobs(ctx, { now }),
  ]);
  const byUuid = new Map(devices.map((d) => [d.uuid, d]));
  // Without usage history yet, the current rate stands in for the daily idle cost.
  const idleNow = liveUnits.filter((d) => d.idle).reduce((a, d) => a + (d.hourlyPrice ?? 0) * 24, 0);
  const underNow = liveUnits.filter((d) => underused(d, settings)).reduce((a, d) => a + (d.hourlyPrice ?? 0) * 24, 0);
  const hasUsage = report.hours > 0;
  const pods = new Map<string, { pod: string; namespace: string | null; list: GpuDevice[] }>();
  for (const d of liveUnits) {
    if (!d.pod) continue;
    const k = `${d.namespace ?? ''}/${d.pod}`;
    const p = pods.get(k) ?? { pod: d.pod, namespace: d.namespace, list: [] };
    p.list.push(d);
    pods.set(k, p);
  }
  const servingSummary: GpuServingSummary[] = serving
    .filter((m) => m.model)
    .map((m) => ({
      key: m.key,
      engine: m.engine,
      model: m.model,
      server: m.server,
      requestRate: m.stats.requestRate ?? null,
      ttftP95Ms: m.stats.ttftP95Ms ?? null,
      kvCachePct: m.stats.kvCachePct ?? null,
      queueSize: m.stats.queueSize ?? null,
      breach: m.breach,
      stale: m.stale,
    }));
  return {
    generatedAt: now,
    devices: {
      total: physical.length,
      allocated: liveUnits.filter((d) => d.allocated).length,
      idle: liveUnits.filter((d) => d.idle).length,
      underused: liveUnits.filter((d) => underused(d, settings)).length,
      ok: health('ok'),
      warning: health('warning'),
      critical: health('critical'),
      lost: health('lost'),
      stale: physical.filter((d) => d.stale).length,
      mig: devices.filter((d) => d.migProfile).length,
    },
    hosts: new Set(physical.map((d) => d.host)).size,
    avgUtil: avg(liveUnits.map((d) => d.state.util ?? null)),
    avgSmActive: avg(liveUnits.map((d) => d.state.smActive ?? null)),
    avgMemUtil: avg(liveUnits.map(memPct)),
    powerW: Math.round(physical.filter((d) => !d.stale).reduce((a, d) => a + (d.state.powerW ?? 0), 0)),
    cost: {
      hourly: Math.round(liveUnits.reduce((a, d) => a + (d.hourlyPrice ?? 0), 0) * 100) / 100,
      idlePerDay: Math.round((hasUsage ? report.idleCostPerDay : idleNow) * 100) / 100,
      underusedPerDay: Math.round((hasUsage ? report.underusedCostPerDay : underNow) * 100) / 100,
      currency: settings.currency,
      estimate: liveUnits.some((d) => basePrice(settings, d)?.source === 'built-in'),
    },
    byModel: groupRows(units, (d) => d.modelLabel, settings),
    byHost: groupRows(units, (d) => d.host, settings, 200),
    byNodePool: groupRows(units, (d) => d.nodePool, settings),
    byNamespace: groupRows(units, (d) => d.namespace, settings),
    byTeam: groupRows(units, (d) => teamOf(d, settings), settings),
    allocatedIdle: liveUnits
      .filter((d) => d.allocated && (d.state.util ?? 100) < settings.underusedSmPct)
      .sort((a, b) => (a.state.util ?? 0) - (b.state.util ?? 0) || (b.hourlyPrice ?? 0) - (a.hourlyPrice ?? 0))
      .slice(0, 12),
    memoryPressure: liveUnits
      .filter((d) => (memPct(d) ?? 0) >= 50)
      .sort((a, b) => (memPct(b) ?? 0) - (memPct(a) ?? 0))
      .slice(0, 8),
    topProcesses: processes.map((p) => ({ ...toApiProcess(p), gpuIndex: byUuid.get(p.gpuUuid)?.index ?? null, model: byUuid.get(p.gpuUuid)?.modelLabel ?? '' })),
    topPods: [...pods.values()]
      .map((p) => ({
        pod: p.pod,
        namespace: p.namespace,
        gpus: p.list.length,
        avgUtil: avg(p.list.map((d) => d.state.util ?? null)),
        memUsedBytes: p.list.reduce((a, d) => a + (d.state.memUsedBytes ?? 0), 0),
      }))
      .sort((a, b) => b.gpus - a.gpus || b.memUsedBytes - a.memUsedBytes)
      .slice(0, 10),
    events: events
      .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3) || b.lastSeenAt.getTime() - a.lastSeenAt.getTime())
      .slice(0, 20)
      .map(toApiEvent),
    serving: servingSummary,
    jobs: jobs.length,
    stragglers: jobs.reduce((a, j) => a + j.stragglers.length, 0),
    sources: {
      dcgm: physical.filter((d) => d.sources.includes('dcgm')).length,
      nvidiaSmi: physical.filter((d) => d.sources.includes('nvidia-smi')).length,
    },
  };
}

export function toApiProcess(p: typeof gpuProcesses.$inferSelect): GpuProcess {
  return { gpuUuid: p.gpuUuid, pid: p.pid, host: p.host, name: p.name, usedMemoryBytes: p.usedMemoryBytes, seenAt: p.seenAt.toISOString() };
}

// ---------------------------------------------------------------- device list

export interface DeviceFilter {
  q?: string;
  model?: string;
  host?: string;
  namespace?: string;
  team?: string;
  nodePool?: string;
  job?: string;
  health?: GpuHealth;
  /** allocated | idle | underused | free | stale | issues */
  state?: string;
  all?: boolean;
}

export async function listDevices(ctx: Ctx, f: DeviceFilter = {}, now = Date.now()): Promise<GpuDevice[]> {
  const { devices, settings } = await loadFleet(ctx, { now, all: f.all });
  const q = f.q?.trim().toLowerCase();
  return devices.filter((d) => {
    if (q && ![d.uuid, d.host, d.modelLabel, d.model, d.pod, d.namespace, d.team, d.job, d.workload, d.pciBusId].some((v) => v?.toLowerCase().includes(q))) return false;
    if (f.model && d.model !== f.model && d.modelLabel !== f.model) return false;
    if (f.host && d.host !== f.host) return false;
    if (f.namespace && d.namespace !== f.namespace) return false;
    if (f.team && teamOf(d, settings) !== f.team) return false;
    if (f.nodePool && d.nodePool !== f.nodePool) return false;
    if (f.job && d.job !== f.job) return false;
    if (f.health && d.health !== f.health) return false;
    switch (f.state) {
      case 'allocated':
        return d.allocated;
      case 'idle':
        return d.idle;
      case 'underused':
        return underused(d, settings);
      case 'free':
        return !d.stale && !d.allocated;
      case 'stale':
        return d.stale;
      case 'issues':
        return d.health !== 'ok' || d.openEvents > 0 || d.warnings.length > 0;
      default:
        return true;
    }
  });
}

// ---------------------------------------------------------------- heatmap

const STEP_MIN = 5 * 60_000;
const MAX_COLUMNS = 120;

const HEATMAP_EXPR: Record<GpuHeatmapMetric, string> = {
  util: 'sum(util_sum) / nullif(sum(samples), 0)',
  sm: 'sum(sm_sum) / nullif(sum(sm_n), 0)',
  mem: '100.0 * max(mem_used_max) / nullif(max(mem_total), 0)',
  power: 'sum(power_sum) / nullif(sum(power_n), 0)',
  temp: 'max(temp_max)',
};

export function heatmapStep(from: number, to: number): number {
  return Math.max(STEP_MIN, Math.ceil((to - from) / MAX_COLUMNS / STEP_MIN) * STEP_MIN);
}

export async function gpuHeatmap(
  ctx: Ctx,
  q: { from: number; to: number; metric?: GpuHeatmapMetric; limit?: number } & Pick<DeviceFilter, 'model' | 'host' | 'namespace' | 'nodePool' | 'job'>,
): Promise<GpuHeatmap> {
  const metric: GpuHeatmapMetric = q.metric && q.metric in HEATMAP_EXPR ? q.metric : 'util';
  const step = heatmapStep(q.from, q.to);
  const start = Math.floor(q.from / step) * step;
  const buckets: number[] = [];
  for (let b = start; b < q.to; b += step) buckets.push(b);
  const limit = Math.max(1, Math.min(q.limit ?? 256, 1000));
  const filters = [sql`bucket >= ${new Date(start).toISOString()}::timestamptz`, sql`bucket < ${new Date(q.to).toISOString()}::timestamptz`, sql`samples > 0`];
  if (q.model) filters.push(sql`model = ${q.model}`);
  if (q.host) filters.push(sql`host = ${q.host}`);
  if (q.namespace) filters.push(sql`namespace = ${q.namespace}`);
  if (q.nodePool) filters.push(sql`node_pool = ${q.nodePool}`);
  if (q.job) filters.push(sql`job = ${q.job}`);
  const points = await query<{ uuid: string; b: unknown; v: unknown }>(
    ctx,
    sql`select uuid, floor((extract(epoch from bucket) * 1000 - ${start}) / ${step}) as b, ${sql.raw(HEATMAP_EXPR[metric])} as v
      from gpu_usage where ${sql.join(filters, sql` and `)} group by uuid, 2`,
  );
  const values = new Map<string, Array<number | null>>();
  for (const p of points) {
    const i = num(p.b);
    if (i < 0 || i >= buckets.length) continue;
    let row = values.get(p.uuid);
    if (!row) values.set(p.uuid, (row = buckets.map(() => null)));
    const v = numOrNull(p.v);
    row[i] = v === null ? null : Math.round(v * 10) / 10;
  }
  const uuids = [...values.keys()];
  const devices = new Map<string, DeviceRow>();
  for (let i = 0; i < uuids.length; i += 500) {
    for (const d of await ctx.db.select().from(gpuDevices).where(inArray(gpuDevices.uuid, uuids.slice(i, i + 500)))) devices.set(d.uuid, d);
  }
  const rows = uuids
    .map((uuid) => {
      const d = devices.get(uuid);
      return {
        uuid,
        label: d ? (d.gpuIndex !== null ? `GPU ${d.gpuIndex}${d.migProfile ? ` MIG ${d.migProfile}` : ''}` : uuid.slice(0, 12)) : uuid.slice(0, 12),
        host: d?.host ?? '',
        index: d?.gpuIndex ?? null,
        model: d?.model ?? '',
        namespace: d?.namespace ?? null,
        pod: d?.pod ?? null,
        values: values.get(uuid)!,
      };
    })
    .sort((a, b) => a.host.localeCompare(b.host) || (a.index ?? 999) - (b.index ?? 999) || a.label.localeCompare(b.label));
  return { from: q.from, to: q.to, step, metric, buckets, rows: rows.slice(0, limit), truncated: rows.length > limit };
}

// ---------------------------------------------------------------- device detail

export async function usageSummary(ctx: Ctx, uuid: string, from: number, to: number, settings?: GpuSettings): Promise<GpuUsageSummary> {
  const rows = await gpuUtilization(ctx, { from, to, uuid }, settings);
  const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((a, r) => a + f(r), 0);
  const hours = sum((r) => r.hours);
  const weighted = (f: (r: (typeof rows)[number]) => number | null) => {
    const w = rows.filter((r) => f(r) !== null);
    const h = w.reduce((a, r) => a + r.hours, 0);
    return h > 0 ? Math.round((w.reduce((a, r) => a + f(r)! * r.hours, 0) / h) * 10) / 10 : null;
  };
  const round2 = (v: number) => Math.round(v * 100) / 100;
  return {
    from,
    to,
    gpuHours: round2(hours),
    allocatedHours: round2(sum((r) => r.allocatedHours)),
    idleHours: round2(sum((r) => r.idleHours)),
    underusedHours: round2(sum((r) => r.underusedHours)),
    avgUtil: weighted((r) => r.avgUtil),
    avgSmActive: weighted((r) => r.avgSmActive),
    costUsd: round2(sum((r) => r.costUsd)),
    idleCostUsd: round2(sum((r) => r.idleCostUsd)),
  };
}

export async function deviceDetail(ctx: Ctx, uuid: string, now = Date.now()): Promise<GpuDeviceDetail | null> {
  const fleet = await loadFleet(ctx, { now, all: true });
  const device = fleet.devices.find((d) => d.uuid === uuid);
  if (!device) return null;
  const [processes, events, serving, usage] = await Promise.all([
    ctx.db.select().from(gpuProcesses).where(eq(gpuProcesses.gpuUuid, uuid)).orderBy(desc(gpuProcesses.usedMemoryBytes)).limit(100),
    ctx.db
      .select()
      .from(gpuHealthEvents)
      .where(eq(gpuHealthEvents.gpuUuid, uuid))
      .orderBy(sql`case when ${gpuHealthEvents.status} = 'open' then 0 else 1 end`, desc(gpuHealthEvents.lastSeenAt))
      .limit(50),
    listServingModels(ctx, { now }),
    usageSummary(ctx, uuid, now - DAY, now, fleet.settings),
  ]);
  const migDevices = fleet.devices.filter(
    (d) => d.uuid !== uuid && ((device.migParent && (d.migParent === device.migParent || d.uuid === device.migParent)) || d.migParent === uuid),
  );
  return {
    device,
    processes: processes.map(toApiProcess),
    events: events.map(toApiEvent),
    migDevices,
    serving: serving.filter((m) => m.gpus.some((g) => g.uuid === uuid || (device.migParent !== null && g.uuid === device.migParent))),
    usage,
  };
}

/** Removes a device and everything recorded for it (it reappears if it reports again). */
export async function deleteDevice(ctx: Ctx, uuid: string): Promise<boolean> {
  const [row] = await ctx.db.delete(gpuDevices).where(eq(gpuDevices.uuid, uuid)).returning({ uuid: gpuDevices.uuid });
  if (!row) return false;
  await ctx.db.delete(gpuProcesses).where(eq(gpuProcesses.gpuUuid, uuid));
  await ctx.db.delete(gpuHealthEvents).where(and(eq(gpuHealthEvents.gpuUuid, uuid), or(eq(gpuHealthEvents.status, 'resolved'), eq(gpuHealthEvents.paged, false))));
  return true;
}
