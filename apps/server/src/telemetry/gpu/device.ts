// Device rows → API objects, the health classification and the tag set of normalized gpu.* metrics.
import type { gpuDevices, gpuHealthEvents } from '../../db/schema';
import type { GpuDevice, GpuDeviceState, GpuHealth, GpuHealthEvent, GpuSeverity } from '../../shared/gpu';
import { modelLabel, THROTTLE_LABELS, throttleReasons } from './models';

export type DeviceRow = typeof gpuDevices.$inferSelect;
export type EventRow = typeof gpuHealthEvents.$inferSelect;

/** A GPU without a sample for this long is stale. */
export const STALE_MS = 10 * 60_000;
/** A process report this old still counts as current. */
export const PROCESS_FRESH_MS = 2 * 60_000;
/** A GPU with this share of its memory in use is allocated even without a pod or process. */
export const ALLOC_MEM_FRACTION = 0.05;
export const HOT_TEMP_C = 90;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Tags of the normalized gpu.* series (the host goes in the sample's host field). */
export function deviceTags(
  d: Pick<DeviceRow, 'uuid' | 'model' | 'gpuIndex' | 'migProfile' | 'pod' | 'namespace' | 'team' | 'job' | 'workload' | 'nodePool' | 'cluster'>,
): Record<string, string> {
  const tags: Record<string, string> = { gpu_uuid: d.uuid, gpu_model: d.model };
  const add = (k: string, v: string | number | null | undefined) => {
    if (v !== null && v !== undefined && String(v).trim()) tags[k] = String(v).slice(0, 200);
  };
  add('gpu_index', d.gpuIndex);
  add('mig_profile', d.migProfile);
  add('pod', d.pod);
  add('namespace', d.namespace);
  add('team', d.team);
  add('job', d.job);
  add('workload', d.workload);
  add('node_pool', d.nodePool);
  add('cluster', d.cluster);
  return tags;
}

/** Problems visible in the current state that are not health events (power capping is routine). */
export function stateWarnings(s: GpuDeviceState): string[] {
  const out: string[] = [];
  const throttle = s.throttle ?? throttleReasons(s.throttleMask);
  for (const t of throttle) if (t !== 'sw-power-cap') out.push(`${THROTTLE_LABELS[t] ?? t} throttling`);
  if (s.temp != null && s.temp >= HOT_TEMP_C) out.push(`Temperature ${Math.round(s.temp)} °C`);
  if (s.conditions?.includes('unknown-error')) out.push('nvidia-smi reports an unknown error');
  if (s.retiredPending) out.push('Page retirement pending (reset the GPU)');
  return out;
}

export function computeHealth(state: GpuDeviceState, open: Array<{ rule: string; severity: string }>): GpuHealth {
  const cond = state.conditions ?? [];
  if (cond.includes('lost') || cond.includes('missing') || open.some((e) => e.rule === 'lost')) return 'lost';
  if (cond.includes('reset-required') || open.some((e) => e.severity === 'critical')) return 'critical';
  if (open.some((e) => e.severity === 'warning') || stateWarnings(state).length) return 'warning';
  return 'ok';
}

export function isStale(d: Pick<DeviceRow, 'lastSeenAt'>, now: number): boolean {
  return now - d.lastSeenAt.getTime() > STALE_MS;
}

export interface DeviceViewOptions {
  now: number;
  idleUtilPct: number;
  hourlyPrice: number | null;
  openEvents: number;
}

export function toApiDevice(d: DeviceRow, o: DeviceViewOptions): GpuDevice {
  const state = d.state ?? {};
  const stale = isStale(d, o.now);
  const allocated = !stale && Boolean(state.allocated);
  return {
    uuid: d.uuid,
    host: d.host,
    index: d.gpuIndex,
    name: d.name,
    model: d.model,
    modelLabel: d.migProfile ? `${modelLabel(d.model, d.name)} · MIG ${d.migProfile}` : modelLabel(d.model, d.name),
    pciBusId: d.pciBusId,
    driverVersion: d.driverVersion,
    cudaVersion: d.cudaVersion,
    memoryTotalBytes: d.memoryTotalBytes,
    powerLimitW: d.powerLimitW,
    migParent: d.migParent,
    migProfile: d.migProfile,
    pod: d.pod,
    namespace: d.namespace,
    container: d.container,
    workload: d.workload,
    team: d.team,
    job: d.job,
    cluster: d.cluster,
    nodePool: d.nodePool,
    instanceType: d.instanceType,
    labels: d.labels ?? {},
    sources: d.sources ?? [],
    state,
    health: (d.health as GpuHealth) ?? 'ok',
    lastXid: d.lastXid,
    lastXidAt: iso(d.lastXidAt),
    firstSeenAt: d.firstSeenAt.toISOString(),
    lastSeenAt: d.lastSeenAt.toISOString(),
    stale,
    allocated,
    idle: allocated && state.util != null && state.util < o.idleUtilPct,
    hourlyPrice: o.hourlyPrice,
    openEvents: o.openEvents,
    warnings: stateWarnings(state),
  };
}

export function toApiEvent(e: EventRow): GpuHealthEvent {
  return {
    id: e.id,
    gpuUuid: e.gpuUuid,
    host: e.host,
    rule: e.rule,
    code: e.code,
    severity: e.severity as GpuSeverity,
    title: e.title,
    detail: e.detail,
    status: e.status === 'resolved' ? 'resolved' : 'open',
    count: e.count,
    paged: e.paged,
    alertId: e.alertId,
    meta: e.meta ?? {},
    firstSeenAt: e.firstSeenAt.toISOString(),
    lastSeenAt: e.lastSeenAt.toISOString(),
    resolvedAt: iso(e.resolvedAt),
  };
}

/** "node-a GPU 3", "node-a GPU 3 MIG 1g.10gb" or the UUID when the index is unknown. */
export function deviceLabel(d: Pick<DeviceRow, 'host' | 'gpuIndex' | 'migProfile' | 'uuid'>): string {
  const base = d.gpuIndex !== null && d.gpuIndex !== undefined ? `${d.host} GPU ${d.gpuIndex}` : `${d.host} ${d.uuid.slice(0, 12)}`;
  return d.migProfile ? `${base} MIG ${d.migProfile}` : base;
}
