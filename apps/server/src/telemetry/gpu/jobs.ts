// Training jobs: GPUs grouped by their job label (job, ray_job_id, PyTorchJob, Volcano, Kubeflow…),
// job-level utilization and efficiency, and stragglers (GPUs far below the job median).
import { sql } from 'drizzle-orm';
import { gpuDevices } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { GpuJob, GpuStraggler } from '../../shared/gpu';
import { num, numOrNull, query } from '../metrics/db';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { hourlyPrice } from './cost';
import { type DeviceRow, isStale } from './device';
import { loadGpuSettings } from './settings';

/** Utilization window for straggler detection. */
const RECENT_MS = 15 * 60_000;
const HISTORY_MS = 24 * 3_600_000;
const MIN_JOB_GPUS = 3;
/** A straggler is also at least this many points below the median (a 4% vs 6% gap is noise). */
const MIN_GAP_POINTS = 15;

const median = (values: number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

const round = (v: number | null) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

/** Stragglers among a job's GPUs: under median × (1 − pct/100) and at least 15 points below it. */
export function findStragglers(devices: Array<{ uuid: string; host: string; index: number | null; util: number | null }>, stragglerPct: number): GpuStraggler[] {
  const measured = devices.filter((d): d is typeof d & { util: number } => d.util !== null && Number.isFinite(d.util));
  if (measured.length < MIN_JOB_GPUS) return [];
  const med = median(measured.map((d) => d.util));
  if (med <= 0) return [];
  const limit = med * (1 - stragglerPct / 100);
  return measured
    .filter((d) => d.util < limit && med - d.util >= MIN_GAP_POINTS)
    .map((d) => ({ uuid: d.uuid, host: d.host, index: d.index, util: Math.round(d.util * 10) / 10, median: Math.round(med * 10) / 10, gapPct: Math.round(((med - d.util) / med) * 1000) / 10 }))
    .sort((a, b) => a.util - b.util);
}

interface JobKey {
  job: string;
  namespace: string | null;
}

const keyOf = (k: JobKey) => `${k.job}\n${k.namespace ?? ''}`;

/** Active jobs (current devices carrying a job label) and jobs seen in usage over the last day. */
export async function gpuJobs(ctx: Ctx, opts: { now?: number; job?: string } = {}): Promise<GpuJob[]> {
  const now = opts.now ?? Date.now();
  const settings = await loadGpuSettings(ctx);
  const devices = (await ctx.db.select().from(gpuDevices).where(sql`${gpuDevices.job} is not null`)).filter((d) => !opts.job || d.job === opts.job);
  const recent = await query<{ uuid: string; util: unknown; sm: unknown }>(
    ctx,
    sql`select uuid, sum(util_sum) / nullif(sum(samples), 0) as util, sum(sm_sum) / nullif(sum(sm_n), 0) as sm
        from gpu_usage where bucket >= ${new Date(now - RECENT_MS).toISOString()}::timestamptz and job is not null and samples > 0
        group by uuid`,
  );
  const recentBy = new Map(recent.map((r) => [r.uuid, { util: numOrNull(r.util), sm: numOrNull(r.sm) }]));
  const history = await query<{ job: string; namespace: string | null; team: string | null; uuid: string; model: string; mig_profile: string | null; buckets: unknown; util: unknown; sm: unknown; first_at: unknown; last_at: unknown }>(
    ctx,
    sql`select job, namespace, (array_agg(team order by bucket desc))[1] as team, uuid, model, mig_profile, count(*) as buckets,
          sum(util_sum) / nullif(sum(samples), 0) as util, sum(sm_sum) / nullif(sum(sm_n), 0) as sm,
          extract(epoch from min(bucket)) * 1000 as first_at, extract(epoch from max(bucket)) * 1000 as last_at
        from gpu_usage
        where bucket >= ${new Date(now - HISTORY_MS).toISOString()}::timestamptz and job is not null and samples > 0
          ${opts.job ? sql`and job = ${opts.job}` : sql``}
        group by job, namespace, uuid, model, mig_profile`,
  );

  const jobs = new Map<string, { key: JobKey; team: string | null; devices: DeviceRow[]; hours: number; cost: number; utilHours: number; smHours: number; smWeight: number; first: number; last: number; uuids: Set<string> }>();
  const entry = (k: JobKey) => {
    let e = jobs.get(keyOf(k));
    if (!e) jobs.set(keyOf(k), (e = { key: k, team: null, devices: [], hours: 0, cost: 0, utilHours: 0, smHours: 0, smWeight: 0, first: Infinity, last: -Infinity, uuids: new Set() }));
    return e;
  };
  for (const d of devices) {
    if (isStale(d, now) || !d.job) continue;
    const e = entry({ job: d.job, namespace: d.namespace });
    e.devices.push(d);
    e.team ??= d.team ?? (d.namespace ? (settings.namespaceTeams[d.namespace] ?? null) : null);
  }
  const deviceBy = new Map(devices.map((d) => [d.uuid, d]));
  for (const h of history) {
    const e = entry({ job: h.job, namespace: h.namespace });
    const hours = num(h.buckets) / 12;
    const d = deviceBy.get(h.uuid);
    const price = hourlyPrice(settings, { model: h.model, migProfile: h.mig_profile, name: d?.name, instanceType: d?.instanceType, host: d?.host, cluster: d?.cluster }) ?? 0;
    e.hours += hours;
    e.cost += hours * price;
    const util = numOrNull(h.util);
    if (util !== null) e.utilHours += util * hours;
    const sm = numOrNull(h.sm);
    if (sm !== null) {
      e.smHours += sm * hours;
      e.smWeight += hours;
    }
    e.first = Math.min(e.first, num(h.first_at));
    e.last = Math.max(e.last, num(h.last_at) + 300_000);
    e.uuids.add(h.uuid);
    e.team ??= h.team ?? (h.namespace ? (settings.namespaceTeams[h.namespace] ?? null) : null);
  }

  const out: GpuJob[] = [];
  for (const e of jobs.values()) {
    const current = e.devices.map((d) => {
      const r = recentBy.get(d.uuid);
      return {
        uuid: d.uuid,
        host: d.host,
        index: d.gpuIndex,
        model: d.model,
        util: round(r?.util ?? d.state?.util ?? null),
        smActive: round(r?.sm ?? d.state?.smActive ?? null),
      };
    });
    const stragglers = findStragglers(current, settings.stragglerPct);
    const flagged = new Set(stragglers.map((s) => s.uuid));
    const utils = current.map((d) => d.util).filter((v): v is number => v !== null);
    const sms = current.map((d) => d.smActive).filter((v): v is number => v !== null);
    const avgUtil = utils.length ? round(utils.reduce((a, b) => a + b, 0) / utils.length) : e.hours ? round(e.utilHours / e.hours) : null;
    const avgSm = sms.length ? round(sms.reduce((a, b) => a + b, 0) / sms.length) : e.smWeight ? round(e.smHours / e.smWeight) : null;
    out.push({
      job: e.key.job,
      namespace: e.key.namespace,
      team: e.team,
      gpus: current.length || e.uuids.size,
      hosts: new Set(current.length ? current.map((d) => d.host) : [...e.uuids].map((u) => deviceBy.get(u)?.host ?? u)).size,
      avgUtil,
      avgSmActive: avgSm,
      efficiencyPct: avgSm ?? avgUtil,
      gpuHours: Math.round(e.hours * 100) / 100,
      costUsd: Math.round(e.cost * 100) / 100,
      firstSeenAt: Number.isFinite(e.first) ? e.first : Math.min(...e.devices.map((d) => d.firstSeenAt.getTime())),
      lastSeenAt: e.devices.length ? Math.max(...e.devices.map((d) => d.lastSeenAt.getTime())) : Number.isFinite(e.last) ? e.last : now,
      stragglers,
      devices: current
        .map((d) => ({ ...d, straggler: flagged.has(d.uuid) }))
        .sort((a, b) => a.host.localeCompare(b.host) || (a.index ?? 0) - (b.index ?? 0)),
    });
  }
  // Running jobs first, then the most recent.
  return out.sort((a, b) => Number(b.devices.length > 0) - Number(a.devices.length > 0) || b.stragglers.length - a.stragglers.length || b.lastSeenAt - a.lastSeenAt);
}

/** Job gauges for monitors (gpu.job.stragglers, gpu.job.efficiency, gpu.job.gpus), written by the health loop. */
export async function emitJobMetrics(ctx: Ctx, now = Date.now()): Promise<number> {
  const jobs = (await gpuJobs(ctx, { now })).filter((j) => j.devices.length > 0);
  if (!jobs.length) return 0;
  const samples: MetricSampleInput[] = [];
  const gauge = (name: string, value: number, tags: Record<string, string>, unit: string | null) => samples.push({ name, kind: 'gauge', timestamp: now, value, tags, unit });
  for (const j of jobs) {
    const tags: Record<string, string> = { job: j.job };
    if (j.namespace) tags.namespace = j.namespace;
    if (j.team) tags.team = j.team;
    gauge('gpu.job.gpus', j.gpus, tags, null);
    gauge('gpu.job.stragglers', j.stragglers.length, tags, null);
    if (j.efficiencyPct !== null) gauge('gpu.job.efficiency', j.efficiencyPct, tags, 'percent');
  }
  await ingestMetrics(ctx, samples, { now });
  return jobs.length;
}
