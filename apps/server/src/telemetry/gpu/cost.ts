// GPU cost and efficiency: GPU-hours × price from the 5-minute usage buckets, split into allocated,
// idle (allocated, under the idle utilization), underused (allocated, low SM activity) and
// unallocated time, with recommendations. Prices come from settings, registered price sources (the
// cloud cost area) and the built-in on-demand table, in that order.
import { inArray, sql, type SQL } from 'drizzle-orm';
import { gpuDevices } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { GpuCostReport, GpuCostRow, GpuGroupBy, GpuPrice, GpuRecommendation, GpuSettings } from '../../shared/gpu';
import { chunk, num, numOrNull, query } from '../metrics/db';
import { builtInPrices, migFraction, modelInfo, modelLabel, GPU_MODELS } from './models';
import { loadGpuSettings } from './settings';

const BUCKET_HOURS = 5 / 60;
const MONTH_HOURS = 720;
const GiB = 1024 ** 3;

// ---------------------------------------------------------------- prices

export interface GpuPriceQuery {
  /** Model key ("h100", "a100-80gb"). */
  model: string;
  name?: string | null;
  instanceType?: string | null;
  host?: string | null;
  cluster?: string | null;
}

/**
 * A source of GPU-hour prices (the cloud cost area binds negotiated or billed rates here). Return
 * null to fall through to the next source.
 */
export interface GpuPriceSource {
  name: string;
  price(q: GpuPriceQuery): number | null | undefined;
}

const priceSources: GpuPriceSource[] = [];

export function registerGpuPriceSource(src: GpuPriceSource): () => void {
  priceSources.push(src);
  return () => {
    const i = priceSources.indexOf(src);
    if (i >= 0) priceSources.splice(i, 1);
  };
}

/** Price of a full GPU per hour: settings, then registered sources, then the built-in estimate. */
export function basePrice(settings: Pick<GpuSettings, 'prices'>, q: GpuPriceQuery): { hourly: number; source: string } | null {
  const custom = settings.prices[q.model];
  if (typeof custom === 'number' && Number.isFinite(custom)) return { hourly: custom, source: 'custom' };
  for (const src of priceSources) {
    try {
      const v = src.price(q);
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return { hourly: v, source: src.name };
    } catch {
      // A failing source falls through to the next one.
    }
  }
  const info = modelInfo(q.model);
  return info ? { hourly: info.hourly, source: 'built-in' } : null;
}

/** Hourly price of a device (a MIG instance costs its share of the GPU). */
export function hourlyPrice(settings: Pick<GpuSettings, 'prices'>, d: GpuPriceQuery & { migProfile?: string | null }): number | null {
  const base = basePrice(settings, d);
  if (!base) return null;
  return Math.round(base.hourly * migFraction(d.model, d.migProfile) * 10_000) / 10_000;
}

/** The price table shown in settings: built-in models with overrides, plus custom-only models. */
export function priceList(settings: Pick<GpuSettings, 'prices'>): GpuPrice[] {
  const list = builtInPrices().map((p) => {
    const custom = settings.prices[p.model];
    return typeof custom === 'number' ? { ...p, hourly: custom, source: 'custom', estimate: false } : p;
  });
  for (const [model, hourly] of Object.entries(settings.prices)) {
    if (!list.some((p) => p.model === model)) list.push({ model, label: modelLabel(model), hourly, memoryGb: null, source: 'custom', estimate: false, builtIn: null });
  }
  return list;
}

// ---------------------------------------------------------------- usage

const GROUP_COLUMNS: Record<GpuGroupBy, SQL> = {
  team: sql`coalesce(team, '')`,
  namespace: sql`coalesce(namespace, '')`,
  model: sql`model`,
  workload: sql`coalesce(workload, '')`,
  host: sql`host`,
  node_pool: sql`coalesce(node_pool, '')`,
  job: sql`coalesce(job, '')`,
  gpu: sql`uuid`,
};

export const GPU_GROUP_BY = Object.keys(GROUP_COLUMNS) as GpuGroupBy[];

export interface GpuUsageFilter {
  namespace?: string;
  team?: string;
  model?: string;
  host?: string;
  job?: string;
  uuid?: string;
}

/** Per-GPU usage and cost over a period, as read by the cost and rightsizing areas. */
export interface GpuUtilizationRow {
  uuid: string;
  host: string;
  model: string;
  migProfile: string | null;
  namespace: string | null;
  team: string | null;
  workload: string | null;
  job: string | null;
  pod: string | null;
  hours: number;
  allocatedHours: number;
  idleHours: number;
  underusedHours: number;
  avgUtil: number | null;
  avgSmActive: number | null;
  memUsedMaxBytes: number;
  memTotalBytes: number;
  hourlyPrice: number | null;
  costUsd: number;
  idleCostUsd: number;
  underusedCostUsd: number;
}

/**
 * GPU utilization for other areas (cloud cost allocation, rightsizing). Bind with
 * `gpuUtilizationSource.utilization(ctx, { from, to })`; it never throws on an empty fleet.
 */
export interface GpuUtilizationSource {
  name: string;
  utilization(ctx: Ctx, q: { from: number; to: number } & GpuUsageFilter): Promise<GpuUtilizationRow[]>;
  costReport(ctx: Ctx, q: { from: number; to: number; groupBy?: GpuGroupBy } & GpuUsageFilter): Promise<GpuCostReport>;
}

const ts = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;

function whereClause(from: number, to: number, f: GpuUsageFilter, settings: GpuSettings): SQL {
  const parts: SQL[] = [sql`bucket >= ${ts(from)}`, sql`bucket < ${ts(to)}`, sql`samples > 0`];
  if (f.namespace) parts.push(sql`namespace = ${f.namespace}`);
  if (f.team) {
    const namespaces = Object.entries(settings.namespaceTeams)
      .filter(([, team]) => team === f.team)
      .map(([ns]) => ns);
    parts.push(
      namespaces.length
        ? sql`(team = ${f.team} or (team is null and namespace in (${sql.join(
            namespaces.map((ns) => sql`${ns}`),
            sql`, `,
          )})))`
        : sql`team = ${f.team}`,
    );
  }
  if (f.model) parts.push(sql`model = ${f.model}`);
  if (f.host) parts.push(sql`host = ${f.host}`);
  if (f.job) parts.push(sql`job = ${f.job}`);
  if (f.uuid) parts.push(sql`uuid = ${f.uuid}`);
  // A MIG parent reported alongside its instances is costed through the instances.
  parts.push(
    sql`not exists (select 1 from gpu_usage c where c.mig_parent = u.uuid and c.bucket = u.bucket and c.bucket >= ${ts(from)} and c.bucket < ${ts(to)})`,
  );
  return sql.join(parts, sql` and `);
}

/** Per-bucket shares, summed in SQL so a month of buckets never leaves the database. */
function shareColumns(settings: GpuSettings): SQL {
  const util = sql`(util_sum / samples)`;
  const sm = sql`(case when sm_n > 0 then sm_sum / sm_n else util_sum / samples end)`;
  const alloc = sql`(alloc_n::float8 / samples)`;
  return sql`count(*)::float8 as buckets,
    sum(${alloc}) as alloc_buckets,
    sum(case when ${util} < ${settings.idleUtilPct} then ${alloc} else 0 end) as idle_buckets,
    sum(case when ${util} >= ${settings.idleUtilPct} and ${sm} < ${settings.underusedSmPct} then ${alloc} else 0 end) as under_buckets,
    avg(${util}) as util_avg,
    sum(sm_sum) / nullif(sum(sm_n), 0) as sm_avg,
    max(mem_used_max) as mem_max,
    max(mem_total) as mem_total,
    extract(epoch from min(bucket)) * 1000 as first_at,
    extract(epoch from max(bucket)) * 1000 as last_at`;
}

interface ShareRow {
  buckets: unknown;
  alloc_buckets: unknown;
  idle_buckets: unknown;
  under_buckets: unknown;
  util_avg: unknown;
  sm_avg: unknown;
  mem_max: unknown;
  mem_total: unknown;
  first_at: unknown;
  last_at: unknown;
}

type Priced = { model: string; migProfile: string | null; name?: string | null; instanceType?: string | null; host?: string | null; cluster?: string | null };

async function devicePrices(ctx: Ctx, settings: GpuSettings, rows: Array<{ uuid: string; model: string; mig_profile: string | null; host?: string }>): Promise<Map<string, number | null>> {
  const uuids = [...new Set(rows.map((r) => r.uuid))];
  const devices = new Map<string, Priced>();
  for (const part of chunk(uuids, 500)) {
    const found = await ctx.db
      .select({ uuid: gpuDevices.uuid, model: gpuDevices.model, migProfile: gpuDevices.migProfile, name: gpuDevices.name, instanceType: gpuDevices.instanceType, host: gpuDevices.host, cluster: gpuDevices.cluster })
      .from(gpuDevices)
      .where(inArray(gpuDevices.uuid, part));
    for (const d of found) devices.set(d.uuid, d);
  }
  const out = new Map<string, number | null>();
  for (const r of rows) {
    const key = `${r.uuid}\n${r.model}\n${r.mig_profile ?? ''}`;
    if (out.has(key)) continue;
    const d = devices.get(r.uuid);
    out.set(key, hourlyPrice(settings, { ...d, model: r.model, migProfile: r.mig_profile, host: d?.host ?? r.host ?? null }));
  }
  return out;
}

const priceKey = (r: { uuid: string; model: string; mig_profile: string | null }) => `${r.uuid}\n${r.model}\n${r.mig_profile ?? ''}`;

/** Per-GPU usage and cost over [from, to). */
export async function gpuUtilization(ctx: Ctx, q: { from: number; to: number } & GpuUsageFilter, settingsIn?: GpuSettings): Promise<GpuUtilizationRow[]> {
  const settings = settingsIn ?? (await loadGpuSettings(ctx));
  const rows = await query<
    ShareRow & { uuid: string; host: string; model: string; mig_profile: string | null; namespace: string | null; team: string | null; workload: string | null; job: string | null; pod: string | null }
  >(
    ctx,
    sql`select uuid, model, mig_profile,
          (array_agg(host order by bucket desc))[1] as host,
          (array_agg(namespace order by bucket desc))[1] as namespace,
          (array_agg(team order by bucket desc))[1] as team,
          (array_agg(workload order by bucket desc))[1] as workload,
          (array_agg(job order by bucket desc))[1] as job,
          (array_agg(pod order by bucket desc))[1] as pod,
          ${shareColumns(settings)}
        from gpu_usage u where ${whereClause(q.from, q.to, q, settings)}
        group by uuid, model, mig_profile`,
  );
  const prices = await devicePrices(ctx, settings, rows);
  return rows.map((r) => {
    const price = prices.get(priceKey(r)) ?? null;
    const hours = num(r.buckets) * BUCKET_HOURS;
    const idleHours = num(r.idle_buckets) * BUCKET_HOURS;
    const underusedHours = num(r.under_buckets) * BUCKET_HOURS;
    return {
      uuid: r.uuid,
      host: r.host,
      model: r.model,
      migProfile: r.mig_profile,
      namespace: r.namespace,
      team: r.team ?? (r.namespace ? (settings.namespaceTeams[r.namespace] ?? null) : null),
      workload: r.workload,
      job: r.job,
      pod: r.pod,
      hours,
      allocatedHours: num(r.alloc_buckets) * BUCKET_HOURS,
      idleHours,
      underusedHours,
      avgUtil: round(numOrNull(r.util_avg)),
      avgSmActive: round(numOrNull(r.sm_avg)),
      memUsedMaxBytes: num(r.mem_max),
      memTotalBytes: num(r.mem_total),
      hourlyPrice: price,
      costUsd: money(hours * (price ?? 0)),
      idleCostUsd: money(idleHours * (price ?? 0)),
      underusedCostUsd: money(underusedHours * (price ?? 0)),
    };
  });
}

const round = (v: number | null, digits = 1) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10 ** digits) / 10 ** digits);
const money = (v: number) => Math.round(v * 100) / 100;

interface RowAcc {
  key: string;
  uuids: Set<string>;
  hours: number;
  allocatedHours: number;
  idleHours: number;
  underusedHours: number;
  utilHours: number;
  utilWeight: number;
  smHours: number;
  smWeight: number;
  cost: number;
  idleCost: number;
  underusedCost: number;
  unallocatedCost: number;
}

const newAcc = (key: string): RowAcc => ({
  key,
  uuids: new Set(),
  hours: 0,
  allocatedHours: 0,
  idleHours: 0,
  underusedHours: 0,
  utilHours: 0,
  utilWeight: 0,
  smHours: 0,
  smWeight: 0,
  cost: 0,
  idleCost: 0,
  underusedCost: 0,
  unallocatedCost: 0,
});

function finishRow(a: RowAcc): GpuCostRow {
  const unallocatedHours = Math.max(0, a.hours - a.allocatedHours);
  const cost = money(a.cost);
  const waste = a.idleCost + a.underusedCost;
  return {
    key: a.key,
    gpus: a.uuids.size,
    gpuHours: round(a.hours, 2) ?? 0,
    allocatedHours: round(a.allocatedHours, 2) ?? 0,
    idleHours: round(a.idleHours, 2) ?? 0,
    underusedHours: round(a.underusedHours, 2) ?? 0,
    unallocatedHours: round(unallocatedHours, 2) ?? 0,
    avgUtil: a.utilWeight ? round(a.utilHours / a.utilWeight) : null,
    avgSmActive: a.smWeight ? round(a.smHours / a.smWeight) : null,
    costUsd: cost,
    idleCostUsd: money(a.idleCost),
    underusedCostUsd: money(a.underusedCost),
    unallocatedCostUsd: money(a.unallocatedCost),
    wastePct: a.cost > 0 ? Math.round((waste / a.cost) * 1000) / 10 : 0,
  };
}

function addTo(a: RowAcc, r: { uuid: string; hours: number; allocatedHours: number; idleHours: number; underusedHours: number; avgUtil: number | null; avgSmActive: number | null; price: number | null }) {
  const price = r.price ?? 0;
  a.uuids.add(r.uuid);
  a.hours += r.hours;
  a.allocatedHours += r.allocatedHours;
  a.idleHours += r.idleHours;
  a.underusedHours += r.underusedHours;
  if (r.avgUtil !== null) {
    a.utilHours += r.avgUtil * r.hours;
    a.utilWeight += r.hours;
  }
  if (r.avgSmActive !== null) {
    a.smHours += r.avgSmActive * r.hours;
    a.smWeight += r.hours;
  }
  a.cost += r.hours * price;
  a.idleCost += r.idleHours * price;
  a.underusedCost += r.underusedHours * price;
  a.unallocatedCost += Math.max(0, r.hours - r.allocatedHours) * price;
}

/** Idle and underused GPU cost grouped by team, namespace, model, workload, host, node pool, job or GPU. */
export async function gpuCostReport(ctx: Ctx, q: { from: number; to: number; groupBy?: GpuGroupBy } & GpuUsageFilter): Promise<GpuCostReport> {
  const settings = await loadGpuSettings(ctx);
  const groupBy: GpuGroupBy = q.groupBy && q.groupBy in GROUP_COLUMNS ? q.groupBy : 'team';
  const where = whereClause(q.from, q.to, q, settings);
  const grouped = await query<ShareRow & { key: string | null; uuid: string; model: string; mig_profile: string | null; namespace: string | null }>(
    ctx,
    sql`select ${GROUP_COLUMNS[groupBy]} as key, uuid, model, mig_profile,
          ${groupBy === 'team' ? sql`(array_agg(namespace order by bucket desc))[1]` : sql`null::text`} as namespace,
          ${shareColumns(settings)}
        from gpu_usage u where ${where}
        group by 1, uuid, model, mig_profile`,
  );
  const prices = await devicePrices(ctx, settings, grouped);
  const groups = new Map<string, RowAcc>();
  const totals = newAcc('total');
  let firstAt = Infinity;
  let lastAt = -Infinity;
  for (const r of grouped) {
    let key = r.key ?? '';
    // Pods without a team label fall back to the namespace → team map.
    if (groupBy === 'team' && !key && r.namespace) key = settings.namespaceTeams[r.namespace] ?? '';
    const item = {
      uuid: r.uuid,
      hours: num(r.buckets) * BUCKET_HOURS,
      allocatedHours: num(r.alloc_buckets) * BUCKET_HOURS,
      idleHours: num(r.idle_buckets) * BUCKET_HOURS,
      underusedHours: num(r.under_buckets) * BUCKET_HOURS,
      avgUtil: numOrNull(r.util_avg),
      avgSmActive: numOrNull(r.sm_avg),
      price: prices.get(priceKey(r)) ?? null,
    };
    let acc = groups.get(key);
    if (!acc) groups.set(key, (acc = newAcc(key)));
    addTo(acc, item);
    addTo(totals, item);
    firstAt = Math.min(firstAt, num(r.first_at));
    lastAt = Math.max(lastAt, num(r.last_at));
  }
  // The rate of the covered span, so a report over a partly empty range is not diluted.
  const coveredHours = Number.isFinite(firstAt) ? (lastAt - firstAt) / 3_600_000 + BUCKET_HOURS : 0;
  const perDay = (v: number) => (coveredHours > 0 ? money((v / coveredHours) * 24) : 0);
  const rows = [...groups.values()].map(finishRow).sort((a, b) => b.idleCostUsd + b.underusedCostUsd - (a.idleCostUsd + a.underusedCostUsd) || b.costUsd - a.costUsd);
  const usage = await gpuUtilization(ctx, q, settings);
  return {
    from: q.from,
    to: q.to,
    hours: Math.round(coveredHours * 100) / 100,
    currency: settings.currency,
    groupBy,
    thresholds: { idleUtilPct: settings.idleUtilPct, underusedSmPct: settings.underusedSmPct },
    totals: finishRow(totals),
    idleCostPerDay: perDay(totals.idleCost),
    underusedCostPerDay: perDay(totals.underusedCost),
    rows,
    recommendations: recommendations(usage, coveredHours),
    prices: priceList(settings),
  };
}

// ---------------------------------------------------------------- recommendations

function scopeKey(r: GpuUtilizationRow): string {
  return `${r.namespace ?? ''}\n${r.workload ?? r.pod ?? ''}`;
}

function describeScope(r: Pick<GpuUtilizationRow, 'namespace' | 'workload' | 'pod'>): string {
  const what = r.workload ?? r.pod;
  if (what && r.namespace) return `${r.namespace}/${what}`;
  return what ?? (r.namespace ? `namespace ${r.namespace}` : 'unassigned GPUs');
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Savings estimates from the period's usage (monthly = waste per covered hour × 720). Each GPU gets
 * at most one recommendation: release idle, then scale to zero, MIG, a smaller GPU, consolidation.
 */
export function recommendations(usage: GpuUtilizationRow[], coveredHours: number): GpuRecommendation[] {
  if (coveredHours <= 0) return [];
  const out: GpuRecommendation[] = [];
  const claimed = new Set<string>();
  const perMonth = (v: number) => Math.round((v / coveredHours) * MONTH_HOURS);
  const groups = new Map<string, GpuUtilizationRow[]>();
  for (const r of usage) {
    if (!r.hourlyPrice) continue;
    const key = scopeKey(r);
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  const scopeOf = (r: GpuUtilizationRow) => ({ namespace: r.namespace, team: r.team, workload: r.workload ?? r.pod, host: null, model: r.model });
  const id = (kind: string, r: GpuUtilizationRow) => `${kind}:${r.namespace ?? ''}:${r.workload ?? r.pod ?? ''}:${r.model}`;

  for (const list of groups.values()) {
    const head = list[0]!;
    // Release idle: allocated GPUs idle at least 80% of their allocated time.
    const idle = list.filter((r) => r.allocatedHours >= 1 && r.idleHours / r.allocatedHours >= 0.8);
    if (idle.length) {
      const savings = perMonth(idle.reduce((s, r) => s + r.idleCostUsd, 0));
      out.push({
        id: id('release-idle', head),
        kind: 'release-idle',
        title: `Release ${plural(idle.length, 'idle GPU')} held by ${describeScope(head)}`,
        detail: `${plural(idle.length, 'GPU')} stayed under the idle threshold for ${Math.round((idle.reduce((s, r) => s + r.idleHours, 0) / idle.reduce((s, r) => s + r.allocatedHours, 0)) * 100)}% of the time they were allocated.`,
        scope: scopeOf(head),
        gpus: idle.length,
        monthlySavings: savings,
        confidence: 'high',
      });
      for (const r of idle) claimed.add(r.uuid);
    }
    // Scale to zero: a workload idle 40–80% of the time (serving with bursty traffic).
    const bursty = list.filter((r) => !claimed.has(r.uuid) && r.allocatedHours >= 1 && r.idleHours / r.allocatedHours >= 0.4 && (head.workload || head.pod));
    if (bursty.length) {
      out.push({
        id: id('scale-to-zero', head),
        kind: 'scale-to-zero',
        title: `Scale ${describeScope(head)} to zero when idle`,
        detail: `The workload's ${plural(bursty.length, 'GPU')} sat idle for ${Math.round((bursty.reduce((s, r) => s + r.idleHours, 0) / bursty.reduce((s, r) => s + r.allocatedHours, 0)) * 100)}% of their allocated time. Scale-to-zero (KEDA, Knative or Ray Serve autoscaling) frees them between bursts.`,
        scope: scopeOf(head),
        gpus: bursty.length,
        monthlySavings: perMonth(bursty.reduce((s, r) => s + r.idleCostUsd, 0)),
        confidence: 'medium',
      });
      for (const r of bursty) claimed.add(r.uuid);
    }
  }

  for (const list of groups.values()) {
    const open = list.filter((r) => !claimed.has(r.uuid) && r.allocatedHours >= 1);
    if (!open.length) continue;
    const head = open[0]!;
    const big = (r: GpuUtilizationRow) => (modelInfo(r.model)?.tier ?? 0) >= 4;
    // MIG: a full A100/H100-class GPU used at a fraction of its compute and memory.
    const migCandidates = open.filter((r) => !r.migProfile && modelInfo(r.model)?.migSlices && (r.avgUtil ?? 100) < 15 && r.memTotalBytes > 0 && r.memUsedMaxBytes < r.memTotalBytes * 0.3);
    if (migCandidates.length) {
      const slices = modelInfo(head.model)?.migSlices ?? 7;
      const saved = migCandidates.reduce((s, r) => {
        const need = Math.max(1, Math.ceil(Math.max((r.avgUtil ?? 0) / (100 / slices), (r.memUsedMaxBytes / r.memTotalBytes) * slices)));
        return s + (r.hourlyPrice ?? 0) * r.allocatedHours * (1 - Math.min(slices, need) / slices);
      }, 0);
      out.push({
        id: id('mig', head),
        kind: 'mig',
        title: `Partition ${describeScope(head)} GPUs with MIG`,
        detail: `${plural(migCandidates.length, modelLabel(head.model) + ' GPU')} averaged under 15% utilization and 30% of memory. MIG slices (for example ${slices === 7 ? '1g.10gb or 2g.20gb' : 'small profiles'}) give each workload an isolated share.`,
        scope: scopeOf(head),
        gpus: migCandidates.length,
        monthlySavings: perMonth(saved),
        confidence: 'medium',
      });
      for (const r of migCandidates) claimed.add(r.uuid);
    }
    // A smaller GPU type: a large GPU that never needs its memory or compute.
    const small = open.filter((r) => !claimed.has(r.uuid) && big(r) && (r.avgUtil ?? 100) < 30 && r.memUsedMaxBytes > 0 && r.memUsedMaxBytes < 40 * GiB);
    if (small.length) {
      const target = small.every((r) => r.memUsedMaxBytes < 20 * GiB) ? modelInfo('l4') : modelInfo('l40s');
      const saved = small.reduce((s, r) => s + Math.max(0, (r.hourlyPrice ?? 0) - (target?.hourly ?? 0)) * r.allocatedHours, 0);
      if (target && saved > 0) {
        out.push({
          id: id('smaller-gpu', head),
          kind: 'smaller-gpu',
          title: `Move ${describeScope(head)} to ${target.label}`,
          detail: `${plural(small.length, modelLabel(head.model) + ' GPU')} peaked at ${Math.round(Math.max(...small.map((r) => r.memUsedMaxBytes)) / GiB)} GB of memory and averaged ${Math.round(small.reduce((s, r) => s + (r.avgUtil ?? 0), 0) / small.length)}% utilization; ${target.label} (${target.memoryGb} GB) fits the workload.`,
          scope: scopeOf(head),
          gpus: small.length,
          monthlySavings: perMonth(saved),
          confidence: 'low',
        });
        for (const r of small) claimed.add(r.uuid);
      }
    }
    // Consolidate: several lightly used GPUs whose load fits on fewer.
    const light = open.filter((r) => !claimed.has(r.uuid) && (r.avgUtil ?? 100) < 30 && r.memTotalBytes > 0 && r.memUsedMaxBytes < r.memTotalBytes * 0.4);
    if (light.length >= 2) {
      const perGpuMem = Math.max(...light.map((r) => r.memTotalBytes));
      const needed = Math.max(
        1,
        Math.ceil(light.reduce((s, r) => s + (r.avgUtil ?? 0), 0) / 70),
        Math.ceil(light.reduce((s, r) => s + r.memUsedMaxBytes, 0) / (perGpuMem * 0.8)),
      );
      if (needed < light.length) {
        const byPrice = [...light].sort((a, b) => (a.hourlyPrice ?? 0) - (b.hourlyPrice ?? 0));
        const freed = byPrice.slice(0, light.length - needed);
        out.push({
          id: id('consolidate', head),
          kind: 'consolidate',
          title: `Consolidate ${describeScope(head)} onto ${plural(needed, 'GPU')}`,
          detail: `${plural(light.length, 'GPU')} averaged under 30% utilization and 40% of memory; their combined load fits on ${needed}.`,
          scope: scopeOf(head),
          gpus: light.length - needed,
          monthlySavings: perMonth(freed.reduce((s, r) => s + (r.hourlyPrice ?? 0) * r.allocatedHours, 0)),
          confidence: 'medium',
        });
      }
    }
  }
  return out.filter((r) => r.monthlySavings > 0).sort((a, b) => b.monthlySavings - a.monthlySavings).slice(0, 50);
}

export const gpuUtilizationSource: GpuUtilizationSource = {
  name: 'opsvorn-gpu',
  utilization: (ctx, q) => gpuUtilization(ctx, q),
  costReport: (ctx, q) => gpuCostReport(ctx, q),
};

/** Models with a built-in price (for the settings form). */
export const PRICED_MODELS = GPU_MODELS.map((m) => m.model);
