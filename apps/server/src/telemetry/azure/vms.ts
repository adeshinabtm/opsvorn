// Azure virtual machines (and the instances of uniform scale sets) → the host inventory, with power
// state, size, OS, IP addresses and tags. Running VMs are seen now; stopped and deallocated ones
// are reported in the past so they show as down.
import type { HostReport } from '../../shared/infrastructure';
import { type AzureApi, armList, normalizeLocation } from './metrics';
import { parseResourceId } from './resource-id';

const COMPUTE_API_VERSION = '2024-03-01';
const NETWORK_API_VERSION = '2023-09-01';
const MAX_HOSTS = 20_000;
const MAX_SCALE_SETS = 50;
const MAX_TAGS = 50;
/** Stopped VMs without a stop time are reported this long ago (past the "down" threshold). */
const STOPPED_AGE_MS = 31 * 60_000;
const DOWN_STATES = new Set(['stopped', 'deallocated', 'deallocating']);

interface RawStatus {
  code?: string;
  time?: string;
}

interface RawVm {
  id?: string;
  name?: string;
  location?: string;
  zones?: string[];
  tags?: Record<string, string> | null;
  instanceId?: string;
  sku?: { name?: string };
  properties?: {
    vmId?: string;
    hardwareProfile?: { vmSize?: string };
    storageProfile?: { osDisk?: { osType?: string }; imageReference?: { publisher?: string; offer?: string; sku?: string } };
    osProfile?: { computerName?: string };
    networkProfile?: { networkInterfaces?: Array<{ id?: string }> };
    instanceView?: { statuses?: RawStatus[]; computerName?: string; osName?: string; osVersion?: string };
    virtualMachineScaleSet?: { id?: string };
    orchestrationMode?: string;
    timeCreated?: string;
  };
}

interface RawNic {
  id?: string;
  properties?: {
    virtualMachine?: { id?: string };
    ipConfigurations?: Array<{ properties?: { privateIPAddress?: string; publicIPAddress?: { id?: string } } }>;
  };
}

/** vCPUs of a VM size when it follows the usual naming ("Standard_D4s_v5" → 4, "Standard_E64-16ds_v4" → 16). */
export function vmSizeCores(size: string | undefined): number | undefined {
  const m = /^(?:standard|basic)_[a-z]+?(\d+)(?:-(\d+))?/i.exec(size ?? '');
  if (!m) return undefined;
  const n = Number(m[2] ?? m[1]);
  return n > 0 && n <= 1024 ? n : undefined;
}

/** "PowerState/deallocated" → "deallocated" (null when the list carried no instance view). */
export function powerState(statuses: RawStatus[] | undefined): string | null {
  const s = statuses?.find((x) => x.code?.toLowerCase().startsWith('powerstate/'));
  return s?.code ? s.code.slice('powerstate/'.length).toLowerCase() : null;
}

function osOf(vm: RawVm): { os?: string; platform?: string } {
  const p = vm.properties;
  const type = p?.storageProfile?.osDisk?.osType?.toLowerCase();
  const platform = type === 'windows' ? 'win32' : type === 'linux' ? 'linux' : undefined;
  const view = p?.instanceView;
  const image = p?.storageProfile?.imageReference;
  const os = view?.osName ? [view.osName, view.osVersion].filter(Boolean).join(' ') : image?.offer ? [image.offer, image.sku].filter(Boolean).join(' ') : undefined;
  return { ...(os && { os }), ...(platform && { platform }) };
}

/** The host report of a VM or scale set instance (null without a name). */
export function vmHost(
  vm: RawVm,
  opts: { accountTags: Record<string, string>; ips?: string[]; scaleSet?: string | null; uniformInstance?: boolean; now?: number },
): HostReport | null {
  const now = opts.now ?? Date.now();
  const ref = parseResourceId(vm.id);
  // VMs are named like their metrics' host (the VM name); instances of uniform scale sets, which
  // have no metrics of their own, after their computer name, as an agent on them would be.
  const name = (opts.uniformInstance ? (vm.properties?.osProfile?.computerName ?? vm.properties?.instanceView?.computerName) : null) ?? vm.name;
  if (!name) return null;
  const region = normalizeLocation(vm.location) || undefined;
  const size = vm.properties?.hardwareProfile?.vmSize ?? vm.sku?.name;
  const state = powerState(vm.properties?.instanceView?.statuses);
  const tags: Record<string, string> = {};
  const add = (k: string, v: string | undefined | null) => {
    if (v !== undefined && v !== null && v !== '' && Object.keys(tags).length < MAX_TAGS) tags[k] = String(v).slice(0, 200);
  };
  add('subscription_id', ref?.subscriptionId);
  add('resource_group', ref?.resourceGroup);
  add('region', region);
  add('zone', vm.zones?.[0]);
  add('vm_id', vm.properties?.vmId);
  add('instance_type', size);
  add('power_state', state);
  if (opts.scaleSet) {
    add('scale_set', opts.scaleSet);
    add('instance_id', vm.instanceId);
  }
  if (vm.name && vm.name !== name) add('vm_name', vm.name);
  const computer = vm.properties?.osProfile?.computerName ?? vm.properties?.instanceView?.computerName;
  if (computer && computer !== name) add('computer_name', computer);
  for (const [k, v] of Object.entries(vm.tags ?? {})) {
    const key = k.toLowerCase().replace(/[^a-z0-9_.\-/]+/g, '_').slice(0, 100);
    if (key && !(key in tags)) add(key, v);
  }
  for (const [k, v] of Object.entries(opts.accountTags)) if (!(k in tags)) add(k, v);

  let seenAt = now;
  if (state && DOWN_STATES.has(state)) {
    const changed = Math.max(...(vm.properties?.instanceView?.statuses ?? []).map((s) => Date.parse(s.time ?? '')).filter(Number.isFinite), -Infinity);
    seenAt = Number.isFinite(changed) ? Math.min(changed, now - STOPPED_AGE_MS) : now - STOPPED_AGE_MS;
  }
  const cores = vmSizeCores(size);
  return {
    name,
    source: 'azure',
    tags,
    seenAt,
    agent: false,
    meta: {
      ...osOf(vm),
      ...(cores && { cpuCores: cores }),
      ...(opts.ips?.length && { ips: opts.ips }),
      cloud: { provider: 'azure', region, instanceType: size || undefined },
    },
  };
}

export interface VmListOptions extends AzureApi {
  accountTags: Record<string, string>;
  resourceGroups: string[];
}

export interface VmListResult {
  hosts: HostReport[];
  running: number;
  scaleSets: number;
  calls: number;
  /** Problems that didn't stop the inventory (IP addresses or scale set instances not readable). */
  warnings: string[];
}

async function listAll<T>(opts: VmListOptions, path: string, what: string, out: VmListResult): Promise<T[]> {
  const { items, calls } = await armList<T>(opts, path, what);
  out.calls += calls;
  return items;
}

/** Lists the subscription's VMs (with power state), their IP addresses and scale set instances. */
export async function listVirtualMachines(opts: VmListOptions): Promise<VmListResult> {
  const out: VmListResult = { hosts: [], running: 0, scaleSets: 0, calls: 0, warnings: [] };
  const now = Date.now();
  const sub = `/subscriptions/${encodeURIComponent(opts.subscriptionId)}`;
  const groups = new Set(opts.resourceGroups.map((g) => g.toLowerCase()));
  const inScope = (id: string | undefined) => !groups.size || groups.has(parseResourceId(id)?.resourceGroup ?? '');

  const vms = (await listAll<RawVm>(opts, `${sub}/providers/Microsoft.Compute/virtualMachines?api-version=${COMPUTE_API_VERSION}&statusOnly=true`, 'list virtual machines', out)).filter((vm) => inScope(vm.id));

  // IP addresses: network interfaces point at their VM and public IP resources.
  const ipsByVm = new Map<string, string[]>();
  try {
    const [nics, publics] = await Promise.all([
      listAll<RawNic>(opts, `${sub}/providers/Microsoft.Network/networkInterfaces?api-version=${NETWORK_API_VERSION}`, 'list network interfaces', out),
      listAll<{ id?: string; properties?: { ipAddress?: string } }>(opts, `${sub}/providers/Microsoft.Network/publicIPAddresses?api-version=${NETWORK_API_VERSION}`, 'list public IP addresses', out),
    ]);
    const publicIp = new Map(publics.filter((p) => p.id && p.properties?.ipAddress).map((p) => [p.id!.toLowerCase(), p.properties!.ipAddress!]));
    for (const nic of nics) {
      const vmId = nic.properties?.virtualMachine?.id?.toLowerCase();
      if (!vmId) continue;
      const list = ipsByVm.get(vmId) ?? [];
      for (const c of nic.properties?.ipConfigurations ?? []) {
        if (c.properties?.privateIPAddress) list.push(c.properties.privateIPAddress);
        const pub = c.properties?.publicIPAddress?.id && publicIp.get(c.properties.publicIPAddress.id.toLowerCase());
        if (pub) list.push(pub);
      }
      ipsByVm.set(vmId, list);
    }
  } catch (err) {
    if (opts.signal.aborted) throw err;
    out.warnings.push(`IP addresses skipped: ${(err as Error).message}`);
  }

  for (const vm of vms) {
    if (out.hosts.length >= MAX_HOSTS) break;
    const scaleSetId = vm.properties?.virtualMachineScaleSet?.id;
    const host = vmHost(vm, { accountTags: opts.accountTags, ips: ipsByVm.get(vm.id?.toLowerCase() ?? ''), scaleSet: scaleSetId ? (parseResourceId(scaleSetId)?.name ?? null) : null, now });
    if (!host) continue;
    out.hosts.push(host);
    if ((host.seenAt ?? now) >= now) out.running++;
  }

  // Instances of uniform scale sets are only listed under their scale set.
  try {
    // Flexible scale sets' VMs are in the VM list already.
    const sets = (await listAll<RawVm>(opts, `${sub}/providers/Microsoft.Compute/virtualMachineScaleSets?api-version=${COMPUTE_API_VERSION}`, 'list scale sets', out))
      .filter((s) => s.id && inScope(s.id) && s.properties?.orchestrationMode?.toLowerCase() !== 'flexible')
      .slice(0, MAX_SCALE_SETS);
    out.scaleSets = sets.length;
    for (const set of sets) {
      if (opts.signal.aborted || out.hosts.length >= MAX_HOSTS) break;
      const instances = await listAll<RawVm>(opts, `${encodeURI(set.id!)}/virtualMachines?api-version=${COMPUTE_API_VERSION}&$expand=instanceView`, `list the instances of ${set.name}`, out);
      for (const vm of instances) {
        if (out.hosts.length >= MAX_HOSTS) break;
        const host = vmHost({ ...vm, location: vm.location ?? set.location }, { accountTags: opts.accountTags, scaleSet: set.name ?? null, uniformInstance: true, now });
        if (!host) continue;
        out.hosts.push(host);
        if ((host.seenAt ?? now) >= now) out.running++;
      }
    }
  } catch (err) {
    if (opts.signal.aborted) throw err;
    out.warnings.push(`Scale set instances skipped: ${(err as Error).message}`);
  }
  return out;
}
