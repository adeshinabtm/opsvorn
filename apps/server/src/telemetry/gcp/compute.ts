// Compute Engine instances (aggregated over every zone) → the host inventory, with status,
// machine type, zone, IP addresses, OS and labels. Running instances are seen now; stopped,
// suspended and terminated ones are reported in the past so they show as down.
import type { HostReport } from '../../shared/infrastructure';
import { CloudApiError } from './http';
import type { GcpApi } from './monitoring';
import { regionOf } from './resource';

export const COMPUTE_API = 'https://compute.googleapis.com';
const MAX_HOSTS = 20_000;
const MAX_PAGES = 50;
const MAX_TAGS = 50;
/** Stopped instances without a stop time are reported this long ago (past the "down" threshold). */
const STOPPED_AGE_MS = 31 * 60_000;
const DOWN_STATES = new Set(['stopped', 'terminated', 'suspended']);

export interface RawInstance {
  id?: string;
  name?: string;
  zone?: string;
  machineType?: string;
  status?: string;
  labels?: Record<string, string>;
  cpuPlatform?: string;
  hostname?: string;
  creationTimestamp?: string;
  lastStartTimestamp?: string;
  lastStopTimestamp?: string;
  lastSuspendedTimestamp?: string;
  scheduling?: { preemptible?: boolean; provisioningModel?: string };
  networkInterfaces?: Array<{ networkIP?: string; ipv6Address?: string; accessConfigs?: Array<{ natIP?: string }> }>;
  disks?: Array<{ boot?: boolean; licenses?: string[] }>;
  tags?: { items?: string[] };
}

const lastSegment = (url: string | undefined) => (url ? (url.split('/').pop() ?? '') : '');

/** vCPUs of a machine type when its name says ("n2-standard-8" → 8, "e2-medium" → 2, "custom-4-16384" → 4). */
export function machineTypeCores(type: string | undefined): number | undefined {
  if (!type) return undefined;
  const t = type.toLowerCase();
  const custom = /(?:^|-)custom-(\d+)-\d+/.exec(t);
  if (custom) return Number(custom[1]);
  if (/^e2-(micro|small|medium)$/.test(t)) return 2;
  if (/^(f1-micro|g1-small)$/.test(t)) return 1;
  const m = /^[a-z]\d*[a-z]?-(?:standard|highmem|highcpu|megamem|ultramem|hypermem|highgpu|ultragpu|megagpu|edgegpu)-(\d+)(?:-[a-z]+)?$/.exec(t);
  const n = m ? Number(m[1]) : NaN;
  return n > 0 && n <= 1024 && !/gpu/.test(t) ? n : undefined;
}

/** A readable OS from the boot disk's licenses ("…/licenses/ubuntu-2404-noble" → "ubuntu-2404-noble"). */
function osOf(inst: RawInstance): { os?: string; platform?: string } {
  const boot = inst.disks?.find((d) => d.boot) ?? inst.disks?.[0];
  const licenses = (boot?.licenses ?? []).map(lastSegment).filter((l) => l && !/^(cos-pcid|gke-node|gke-|nvidia)/.test(l));
  const os = licenses.find((l) => /debian|ubuntu|centos|rhel|rocky|sles|suse|windows|cos|fedora|alma|oracle|freebsd|container-optimized/i.test(l)) ?? licenses[0];
  if (!os) return {};
  return { os, platform: /windows/i.test(os) ? 'win32' : 'linux' };
}

/** The host report of an instance (null without a name). */
export function instanceHost(inst: RawInstance, opts: { projectId: string; accountTags: Record<string, string>; now?: number }): HostReport | null {
  if (!inst.name) return null;
  const now = opts.now ?? Date.now();
  const zone = lastSegment(inst.zone) || undefined;
  const region = regionOf(zone ?? null) ?? undefined;
  const machineType = lastSegment(inst.machineType) || undefined;
  const status = inst.status?.toLowerCase();
  const tags: Record<string, string> = {};
  const add = (k: string, v: string | undefined | null) => {
    if (v !== undefined && v !== null && v !== '' && Object.keys(tags).length < MAX_TAGS) tags[k] = String(v).slice(0, 200);
  };
  add('project_id', opts.projectId);
  add('zone', zone);
  add('region', region);
  add('instance_id', inst.id);
  add('instance_type', machineType);
  add('status', status);
  if (inst.scheduling?.provisioningModel === 'SPOT') add('spot', 'true');
  else if (inst.scheduling?.preemptible) add('preemptible', 'true');
  if (inst.labels?.['goog-k8s-cluster-name']) add('kube_cluster_name', inst.labels['goog-k8s-cluster-name']);
  for (const [k, v] of Object.entries(inst.labels ?? {})) {
    const key = k.toLowerCase().replace(/[^a-z0-9_.\-/]+/g, '_').slice(0, 100);
    if (key && !(key in tags)) add(key, v);
  }
  for (const [k, v] of Object.entries(opts.accountTags)) if (!(k in tags)) add(k, v);

  let seenAt = now;
  if (status && DOWN_STATES.has(status)) {
    const stopped = Date.parse(inst.lastStopTimestamp ?? inst.lastSuspendedTimestamp ?? '');
    seenAt = Number.isFinite(stopped) ? Math.min(stopped, now - STOPPED_AGE_MS) : now - STOPPED_AGE_MS;
  }
  const ips = [
    ...new Set(
      (inst.networkInterfaces ?? []).flatMap((n) => [n.networkIP, n.ipv6Address, ...(n.accessConfigs ?? []).map((a) => a.natIP)]).filter((ip): ip is string => Boolean(ip)),
    ),
  ];
  const cores = machineTypeCores(machineType);
  const bootTime = status === 'running' && inst.lastStartTimestamp && Number.isFinite(Date.parse(inst.lastStartTimestamp)) ? new Date(inst.lastStartTimestamp).toISOString() : undefined;
  return {
    name: inst.name,
    source: 'gcp',
    tags,
    seenAt,
    agent: false,
    meta: {
      ...osOf(inst),
      ...(cores && { cpuCores: cores }),
      ...(inst.cpuPlatform && inst.cpuPlatform !== 'Unknown CPU Platform' && { cpuModel: inst.cpuPlatform }),
      ...(ips.length && { ips }),
      ...(bootTime && { bootTime }),
      cloud: { provider: 'gcp', region, instanceType: machineType },
    },
  };
}

export interface InstanceListResult {
  hosts: HostReport[];
  running: number;
  calls: number;
  bytes: number;
  warnings: string[];
}

/** Explains a compute API error. */
export function computeHint(err: unknown, who: string, projectId: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof CloudApiError) {
    if (err.code === 'SERVICE_DISABLED' || /has not been used in project|is disabled/i.test(msg)) {
      return `The Compute Engine API is disabled in project ${projectId}, so there are no instances to list (enable compute.googleapis.com to collect them). (${msg})`;
    }
    if (err.status === 403) return `${who[0]!.toUpperCase()}${who.slice(1)} can't list instances: grant it the Compute Viewer role (roles/compute.viewer) on project ${projectId}. (${msg})`;
  }
  return msg;
}

/** Every instance of the project (aggregated list across zones). */
export async function listInstances(api: GcpApi, opts: { accountTags: Record<string, string>; now?: number }): Promise<InstanceListResult> {
  const out: InstanceListResult = { hosts: [], running: 0, calls: 0, bytes: 0, warnings: [] };
  const now = opts.now ?? Date.now();
  const base = (api.endpointUrl ?? COMPUTE_API).replace(/\/+$/, '');
  let pageToken = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ maxResults: '500', returnPartialSuccess: 'true' });
    if (pageToken) q.set('pageToken', pageToken);
    const res = await api.http.request<{ items?: Record<string, { instances?: RawInstance[]; warning?: { code?: string; message?: string } }>; nextPageToken?: string; unreachables?: string[] }>(
      `${base}/compute/v1/projects/${encodeURIComponent(api.projectId)}/aggregated/instances?${q}`,
      { headers: { authorization: `Bearer ${await api.token(api.signal)}` }, signal: api.signal, what: 'list Compute Engine instances' },
    );
    out.calls++;
    out.bytes += res.bytes;
    for (const scope of Object.values(res.body?.items ?? {})) {
      for (const inst of scope.instances ?? []) {
        if (out.hosts.length >= MAX_HOSTS) break;
        const host = instanceHost(inst, { projectId: api.projectId, accountTags: opts.accountTags, now });
        if (!host) continue;
        out.hosts.push(host);
        if ((host.seenAt ?? now) >= now) out.running++;
      }
    }
    if (res.body?.unreachables?.length) out.warnings.push(`Instances of ${res.body.unreachables.slice(0, 3).join(', ')} could not be listed (zone unreachable)`);
    pageToken = res.body?.nextPageToken ?? '';
    if (!pageToken || out.hosts.length >= MAX_HOSTS) break;
  }
  if (out.hosts.length >= MAX_HOSTS) out.warnings.push(`Only the first ${MAX_HOSTS.toLocaleString('en-US')} instances were recorded`);
  return out;
}
