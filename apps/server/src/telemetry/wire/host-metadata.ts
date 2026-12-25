// Datadog Agent host metadata (dual shipping). The Agent posts the "v5" host payload to /intake/ and
// inventory payloads to /api/v1/metadata (field names from the datadog-agent host metadata README
// and comp/metadata/inventoryhost/impl/inventoryhost.go). Both become a host sighting with source
// 'datadog-agent'. The payloads carry the Agent's API key: it is never read. Metadata only arrives
// every 30 minutes, so the Agent's heartbeat (the `datadog.agent.up` service check it sends with
// every flush) is what keeps its host up.
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { HostMeta, HostReport } from '../../shared/infrastructure';
import { recordHosts } from '../hosts/store';
import { parseTagList } from '../intake/common';

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** Non-negative number from a number or numeric string ("4", "16493600768", "16106548kB"). */
function num(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : undefined;
  const m = typeof v === 'string' ? /^\s*(\d+(?:\.\d+)?)\s*(kb|mb|gb)?\s*$/i.exec(v) : null;
  if (!m) return undefined;
  const unit = m[2]?.toLowerCase();
  return Number(m[1]) * (unit === 'kb' ? 1024 : unit === 'mb' ? 1024 ** 2 : unit === 'gb' ? 1024 ** 3 : 1);
}

/** Go's runtime.GOARCH and uname machine names → Node's os.arch() names (what the Opsvorn agent reports). */
const ARCH: Record<string, string> = { amd64: 'x64', x86_64: 'x64', '386': 'ia32', i386: 'ia32', i686: 'ia32', arm64: 'arm64', aarch64: 'arm64', ppc64le: 'ppc64', s390x: 's390x' };
const arch = (v: unknown) => {
  const s = str(v)?.toLowerCase();
  return s ? (ARCH[s] ?? s) : undefined;
};

/** Go's runtime.GOOS or a kernel name → Node's process.platform names. */
function platform(v: unknown): string | undefined {
  const s = str(v)?.toLowerCase();
  if (!s) return undefined;
  if (s === 'windows' || s.startsWith('windows') || s === 'win32') return 'win32';
  return s;
}

const DISTROS: Record<string, string> = {
  ubuntu: 'Ubuntu',
  debian: 'Debian',
  centos: 'CentOS',
  rhel: 'Red Hat Enterprise Linux',
  redhat: 'Red Hat Enterprise Linux',
  fedora: 'Fedora',
  amzn: 'Amazon Linux',
  amazon: 'Amazon Linux',
  alpine: 'Alpine Linux',
  arch: 'Arch Linux',
  rocky: 'Rocky Linux',
  almalinux: 'AlmaLinux',
  sles: 'SUSE Linux Enterprise Server',
  opensuse: 'openSUSE',
  oracle: 'Oracle Linux',
  ol: 'Oracle Linux',
};

function distro(name: string, version: string | undefined): string {
  const key = name.toLowerCase();
  const label = DISTROS[key] ?? (key === name ? name.charAt(0).toUpperCase() + name.slice(1) : name);
  return version ? `${label} ${version}` : label;
}

/** Human-readable OS from the legacy version lists (nixV, macV, winV) of the v5 payload. */
function osFromSystemStats(stats: Obj | undefined): string | undefined {
  if (!stats) return undefined;
  const list = (k: string) => (Array.isArray(stats[k]) ? (stats[k] as unknown[]) : []);
  const [nixName, nixVersion] = list('nixV');
  if (str(nixName)) return distro(str(nixName)!, str(nixVersion));
  const [macVersion] = list('macV');
  if (str(macVersion)) return `macOS ${str(macVersion)}`;
  const [winName, winVersion] = list('winV');
  if (str(winName)) return str(winName)!.startsWith('Windows') ? str(winName) : `Windows ${str(winName)}`;
  if (str(winVersion)) return `Windows ${str(winVersion)}`;
  return undefined;
}

/** Region from cloud zone tags: AWS "us-east-1a" → "us-east-1", GCP "us-central1-a" → "us-central1". */
function regionFromTags(tags: Record<string, string>): string | undefined {
  if (tags.region) return tags.region;
  const zone = tags['availability-zone'] ?? tags.availability_zone ?? tags.zone;
  if (!zone) return undefined;
  const aws = /^([a-z]{2}(?:-gov)?-[a-z]+-\d+)[a-z]$/.exec(zone);
  if (aws) return aws[1];
  const gcp = /^([a-z]+-[a-z]+\d+)-[a-z]$/.exec(zone);
  return gcp ? gcp[1] : undefined;
}

/** Adds an address, skipping link-local IPv6 ones like the Opsvorn agent does. */
function pushIp(ips: string[], v: unknown) {
  const ip = str(v);
  if (ip && ip.length <= 64 && !ip.toLowerCase().startsWith('fe80') && !ips.includes(ip)) ips.push(ip);
}

function parseGohai(raw: unknown): Obj | undefined {
  if (obj(raw)) return obj(raw);
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    return obj(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** The "v5" host payload (POST /intake/). */
export function hostFromV5(p: Obj): HostReport | null {
  const meta = obj(p.meta) ?? {};
  const name = str(p.internalHostname) ?? str(meta.hostname) ?? str(meta['socket-hostname']);
  if (!name) return null;
  const stats = obj(p.systemStats);
  const gohai = parseGohai(p.gohai) ?? {};
  const cpu = obj(gohai.cpu) ?? {};
  const memory = obj(gohai.memory) ?? {};
  const network = obj(gohai.network) ?? {};
  const plat = obj(gohai.platform) ?? {};

  const tags: Record<string, string> = {};
  const hostTags = obj(p['host-tags']);
  if (hostTags) for (const list of Object.values(hostTags)) parseTagList(Array.isArray(list) ? list : [], tags);
  if (!tags.cluster_name && str(meta['cluster-name'])) tags.cluster_name = str(meta['cluster-name'])!.split(' (original name:')[0]!;

  const ips: string[] = [];
  pushIp(ips, network.ipaddress);
  pushIp(ips, network.ipaddressv6);
  for (const iface of Array.isArray(network.interfaces) ? network.interfaces : []) {
    for (const ip of Array.isArray(obj(iface)?.ipv4) ? (obj(iface)!.ipv4 as unknown[]) : []) pushIp(ips, ip);
  }
  pushIp(ips, obj(p.network)?.['public-ipv4']);

  const ec2 = str(meta['instance-id']) ?? str(meta['ec2-hostname']);
  const gcp = hostTags && Array.isArray(hostTags['google cloud platform']);
  const provider = ec2 ? 'aws' : gcp ? 'gcp' : undefined;
  const region = regionFromTags(tags);
  const instanceType = tags['instance-type'] ?? tags.instance_type;

  const hostMeta: HostMeta = {
    os: osFromSystemStats(stats) ?? str(plat.os),
    platform: platform(p.os) ?? platform(stats?.platform) ?? platform(plat.GOOS),
    arch: arch(stats?.machine) ?? arch(plat.GOOARCH) ?? arch(plat.machine),
    kernel: str(plat.kernel_release),
    cpuCores: num(cpu.cpu_logical_processors) ?? num(cpu.cpu_cores) ?? num(stats?.cpuCores),
    cpuModel: str(cpu.model_name) ?? str(stats?.processor),
    memoryTotalBytes: num(memory.total),
    ips: ips.length ? ips : undefined,
    agentVersion: str(p.agentVersion),
    cloud: provider || region || instanceType ? { provider, region, instanceType } : undefined,
  };
  return { name, source: 'datadog-agent', agent: true, tags, meta: hostMeta };
}

/** Inventory payloads (POST /api/v1/metadata): the host inventory in full, the agent inventory as a sighting. */
export function hostFromInventory(p: Obj): HostReport | null {
  const name = str(p.hostname);
  if (!name) return null;
  const host = obj(p.host_metadata);
  if (host) {
    const provider = str(host.cloud_provider)?.toLowerCase();
    const ips: string[] = [];
    pushIp(ips, host.ip_address);
    pushIp(ips, host.ipv6_address);
    const os = str(host.os_version);
    const m = os ? /^([A-Za-z][\w.-]*)\s+(\d[\w.]*)$/.exec(os) : null;
    const memoryKb = num(host.memory_total_kb);
    const hostMeta: HostMeta = {
      os: m ? distro(m[1]!, m[2]) : (os ?? str(host.os)),
      platform: platform(host.kernel_name),
      arch: arch(host.cpu_architecture),
      kernel: str(host.kernel_release),
      cpuCores: num(host.cpu_logical_processors) || num(host.cpu_cores) || undefined,
      cpuModel: str(host.cpu_model),
      memoryTotalBytes: memoryKb ? memoryKb * 1024 : undefined,
      ips: ips.length ? ips : undefined,
      agentVersion: str(host.agent_version),
      cloud: provider || str(host['instance-type']) ? { provider, instanceType: str(host['instance-type']) } : undefined,
    };
    return { name, source: 'datadog-agent', agent: true, meta: hostMeta };
  }
  const agent = obj(p.agent_metadata);
  if (agent) return { name, source: 'datadog-agent', agent: true, meta: { agentVersion: str(agent.agent_version) } };
  return null;
}

/** Host sightings from a Datadog Agent metadata payload; payloads without host information yield none. */
export function hostsFromDatadogMetadata(body: unknown): HostReport[] {
  const p = obj(body);
  if (!p) return [];
  const v5 = 'internalHostname' in p || 'systemStats' in p || 'host-tags' in p || 'gohai' in p;
  const report = v5 ? hostFromV5(p) : hostFromInventory(p);
  return report ? [report] : [];
}

/** A host's heartbeat is recorded at most this often (hosts stay up for 3 minutes after a sighting). */
const HEARTBEAT_EVERY_MS = 60_000;
const MAX_TRACKED_AGENTS = 50_000;
const heartbeats = new WeakMap<object, Map<string, number>>();

/**
 * Host sightings from the Agent's heartbeat in a check run payload (POST /api/v1/check_run): the
 * `datadog.agent.up` service check, at most one sighting per host a minute. `recorded` holds the
 * last sighting per host.
 */
export function agentHeartbeats(body: unknown, recorded: Map<string, number>, now = Date.now()): HostReport[] {
  const latest = new Map<string, number>();
  for (const run of Array.isArray(body) ? body : [body]) {
    const r = obj(run);
    const name = r && r.check === 'datadog.agent.up' ? str(r.host_name) : undefined;
    if (!name) continue;
    const ts = typeof r!.timestamp === 'number' && Number.isFinite(r!.timestamp) && r!.timestamp > 0 ? r!.timestamp * 1000 : now;
    const at = Math.min(now, ts);
    if (at > (latest.get(name) ?? 0)) latest.set(name, at);
  }
  const reports: HostReport[] = [];
  for (const [name, at] of latest) {
    const last = recorded.get(name);
    if (last !== undefined && at - last < HEARTBEAT_EVERY_MS) continue;
    if (recorded.size >= MAX_TRACKED_AGENTS) recorded.clear();
    recorded.set(name, at);
    reports.push({ name, source: 'datadog-agent', agent: true, seenAt: at });
  }
  return reports;
}

/** Records the Agent heartbeats in a check run payload. Best effort: the check runs are stored either way. */
export async function recordAgentHeartbeats(ctx: Ctx, body: unknown): Promise<void> {
  let recorded = heartbeats.get(ctx);
  if (!recorded) heartbeats.set(ctx, (recorded = new Map()));
  const reports = agentHeartbeats(body, recorded);
  if (!reports.length) return;
  try {
    await recordHosts(ctx, reports);
  } catch (err) {
    for (const r of reports) recorded.delete(r.name);
    ctx.log.warn(`could not record Datadog Agent heartbeats: ${errorMessage(err)}`);
  }
}
