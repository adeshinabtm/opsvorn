// Nodes and pools: idle and underutilised nodes, bin-packing per pool (requested vs allocatable vs
// used), consolidation, and smaller, newer-generation or ARM instance suggestions. Pure.
import {
  HOURS_PER_MONTH,
  type NodeInfo,
  type NodePool,
  type NodeSuggestion,
  type Resources,
} from '../../shared/optimization';
import type { InstanceSpec, Pricer, PriceNode } from './pricing';
import { instanceSpec, parseInstanceType } from './pricing';
import { percentile, round } from './stats';
import type { InvNode, NodeUsage } from './types';

const GIB = 2 ** 30;

export interface NodeInput {
  node: InvNode;
  usage: NodeUsage | null;
  requested: Resources;
  pods: number;
  daemonOnly: boolean;
  /** Every workload scheduled on the node publishes arm64 images. */
  multiArch: boolean;
}

export interface NodeConfig {
  nodeIdleCpuPct: number;
  nodeIdleMemPct: number;
  targetPackingPct: number;
}

export type NodeDraft = Omit<NodeInfo, 'id'>;

const p95 = (samples: Array<[number, number]>) => percentile(samples.map((s) => s[1]).sort((a, b) => a - b), 95);
const pctText = (v: number | null) => (v === null ? '?' : `${Math.round(v * 100)}%`);
const money = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`;

export const priceNodeOf = (n: Pick<InvNode, 'name' | 'provider' | 'region' | 'instanceType' | 'capacity'>): PriceNode => ({
  name: n.name,
  provider: n.provider,
  region: n.region,
  instanceType: n.instanceType,
  cpu: n.capacity.cpu,
  memoryGib: n.capacity.memory === null ? null : n.capacity.memory / GIB,
});

/** Cheapest type of the same provider that holds `need` (and passes `filter`), if cheaper than `hourly`. */
function cheaperFit(catalog: InstanceSpec[], need: { cpu: number; memGib: number }, hourly: number, filter: (i: InstanceSpec) => boolean) {
  return catalog
    .filter((i) => filter(i) && i.vcpu >= need.cpu && i.memoryGib >= need.memGib && i.hourly < hourly - 1e-9)
    .sort((a, b) => a.hourly - b.hourly)[0];
}

function suggestFor(input: NodeInput, draft: NodeDraft, pricer: Pricer): NodeSuggestion | null {
  const monthly = draft.monthlyCost ?? 0;
  if (draft.state === 'idle') {
    return {
      kind: 'remove',
      instanceType: null,
      monthlySavings: round(monthly),
      message: `Drain and remove: p95 CPU ${pctText(draft.cpuUtil)} and memory ${pctText(draft.memUtil)}${input.daemonOnly ? ', only DaemonSet pods' : ''}.`,
    };
  }
  const spec = instanceSpec(draft.instanceType);
  const parsed = draft.instanceType ? parseInstanceType(draft.instanceType) : null;
  if (!spec || !parsed || draft.hourlyPrice === null) return null;
  // Bill prices include discounts: scale list prices of alternatives by the same factor.
  const factor = draft.hourlyPrice / spec.hourly;
  const catalog = pricer.catalog(spec.provider);
  const savingsOf = (alt: InstanceSpec) => round((spec.hourly - alt.hourly) * factor * HOURS_PER_MONTH);
  if (draft.state === 'underutilized') {
    const needCpu = Math.max(input.requested.cpu ?? 0, (draft.used.cpu ?? 0) * 1.3) * 1.1;
    const needMem = (Math.max(input.requested.memory ?? 0, (draft.used.memory ?? 0) * 1.3) * 1.1) / GIB;
    const alt = cheaperFit(catalog, { cpu: needCpu, memGib: needMem }, spec.hourly, (i) => i.family === spec.family);
    if (alt) {
      return {
        kind: 'downsize',
        instanceType: alt.type,
        monthlySavings: savingsOf(alt),
        message: `Requests and the p95 fit on ${alt.type} (${alt.vcpu} vCPU, ${alt.memoryGib} GiB): saves ${money(savingsOf(alt))}/mo.`,
      };
    }
  }
  if (input.multiArch && spec.arch === 'amd64') {
    const alt = cheaperFit(catalog, { cpu: spec.vcpu, memGib: spec.memoryGib }, spec.hourly, (i) => i.arch === 'arm64' && i.vcpu === spec.vcpu && i.memoryGib === spec.memoryGib);
    if (alt) {
      return {
        kind: 'arm',
        instanceType: alt.type,
        monthlySavings: savingsOf(alt),
        message: `Every image here is multi-arch: ${alt.type} (arm64) gives the same size for ${money(savingsOf(alt))}/mo less.`,
      };
    }
  }
  const newer = catalog
    .filter(
      (i) =>
        i.series === spec.series &&
        i.arch === spec.arch &&
        i.generation > spec.generation &&
        i.vcpu === spec.vcpu &&
        i.memoryGib === spec.memoryGib &&
        i.hourly <= spec.hourly + 1e-9,
    )
    .sort((a, b) => a.hourly - b.hourly || b.generation - a.generation)[0];
  if (newer) {
    const s = savingsOf(newer);
    return {
      kind: 'newer_generation',
      instanceType: newer.type,
      monthlySavings: s,
      message: s > 0 ? `${newer.type} is a newer generation for ${money(s)}/mo less.` : `${newer.type} is a newer generation at the same price.`,
    };
  }
  return null;
}

/** Analyses nodes and rolls them up into pools. */
export function analyzeNodes(inputs: NodeInput[], pricer: Pricer, cfg: NodeConfig): { nodes: NodeDraft[]; pools: NodePool[] } {
  const nodes: NodeDraft[] = [];
  for (const input of inputs) {
    const n = input.node;
    const usedCpu = input.usage?.cpu.length ? p95(input.usage.cpu) : null;
    const usedMem = input.usage?.memory.length ? p95(input.usage.memory) : null;
    const cpuUtil = usedCpu !== null && n.capacity.cpu ? round(usedCpu / n.capacity.cpu, 4) : null;
    const memUtil = usedMem !== null && n.capacity.memory ? round(usedMem / n.capacity.memory, 4) : null;
    const allocCpu = n.allocatable.cpu ?? n.capacity.cpu ?? 0;
    const reqShare = allocCpu > 0 ? (input.requested.cpu ?? 0) / allocCpu : 0;
    let state: NodeDraft['state'] = 'unknown';
    if (cpuUtil !== null && memUtil !== null) {
      const under = cpuUtil * 100 < cfg.nodeIdleCpuPct && memUtil * 100 < cfg.nodeIdleMemPct;
      const reqKnown = input.requested.cpu !== null;
      state = under ? (input.daemonOnly || (reqKnown && reqShare < 0.1) ? 'idle' : 'underutilized') : 'ok';
    }
    const quote = pricer.node(priceNodeOf(n));
    const draft: NodeDraft = {
      cluster: n.cluster,
      pool: n.pool,
      name: n.name,
      instanceType: n.instanceType,
      provider: n.provider,
      region: n.region,
      zone: n.zone,
      arch: n.arch,
      capacity: n.capacity,
      allocatable: n.allocatable,
      requested: input.requested,
      used: { cpu: usedCpu === null ? null : round(usedCpu, 3), memory: usedMem === null ? null : Math.round(usedMem) },
      pods: input.pods,
      cpuUtil,
      memUtil,
      state,
      hourlyPrice: quote ? round(quote.hourly, 4) : null,
      priceSource: quote?.origin ?? null,
      monthlyCost: quote ? round(quote.hourly * HOURS_PER_MONTH) : null,
      suggestion: null,
    };
    draft.suggestion = suggestFor(input, draft, pricer);
    nodes.push(draft);
  }
  return { nodes, pools: rollupPools(nodes, inputs, pricer, cfg) };
}

function rollupPools(nodes: NodeDraft[], inputs: NodeInput[], pricer: Pricer, cfg: NodeConfig): NodePool[] {
  const groups = new Map<string, NodeDraft[]>();
  for (const n of nodes) {
    const key = `${n.cluster}\u0000${n.pool}`;
    const list = groups.get(key) ?? [];
    list.push(n);
    groups.set(key, list);
  }
  const labelsOf = new Map(inputs.map((i) => [`${i.node.cluster}/${i.node.name}`, i.node.labels]));
  const pools: NodePool[] = [];
  for (const list of groups.values()) {
    const first = list[0]!;
    const sum = (sel: (n: NodeDraft) => number | null) => list.reduce((s, n) => s + (sel(n) ?? 0), 0);
    const allocatable = { cpu: round(sum((n) => n.allocatable.cpu ?? n.capacity.cpu), 3), memory: sum((n) => n.allocatable.memory ?? n.capacity.memory) };
    const requested = { cpu: round(sum((n) => n.requested.cpu), 3), memory: sum((n) => n.requested.memory) };
    const used = { cpu: round(sum((n) => n.used.cpu), 3), memory: sum((n) => n.used.memory) };
    const price = pricer.unit(priceNodeOf(first));
    const weight = (r: Resources) => (r.cpu ?? 0) * price.cpuHour + ((r.memory ?? 0) / GIB) * price.gibHour;
    const allocW = weight(allocatable);
    // Unknown placement (no pod-to-node data) is not an empty pool.
    const packing = allocW > 0 && list.some((n) => n.requested.cpu !== null) ? round(weight(requested) / allocW, 4) : null;
    const utilization = allocW > 0 && list.some((n) => n.used.cpu !== null) ? round(weight(used) / allocW, 4) : null;
    const monthlyCost = round(sum((n) => n.monthlyCost));
    const nodeSavings = round(sum((n) => n.suggestion?.monthlySavings ?? 0));
    const idleNodes = list.filter((n) => n.state === 'idle').length;
    const instanceTypes = [...new Set(list.map((n) => n.instanceType).filter((t): t is string => !!t))];

    let consolidation: NodePool['consolidation'] = null;
    const target = cfg.targetPackingPct / 100;
    if (list.length >= 2 && packing !== null && packing < target * 0.85) {
      const perCpu = allocatable.cpu / list.length;
      const perMem = allocatable.memory / list.length;
      // The node count follows whichever resource binds; the message names it so the arithmetic adds up.
      const bounds = [
        { nodes: requested.cpu / (perCpu * target), why: `CPU requests fill ${pctText(requested.cpu / allocatable.cpu)} of the pool` },
        { nodes: requested.memory / (perMem * target), why: `Memory requests fill ${pctText(requested.memory / allocatable.memory)} of the pool` },
        { nodes: (used.cpu * 1.2) / perCpu, why: `CPU use reaches ${pctText(used.cpu / allocatable.cpu)} of the pool` },
        { nodes: (used.memory * 1.2) / perMem, why: `Memory use reaches ${pctText(used.memory / allocatable.memory)} of the pool` },
      ];
      const binding = bounds.reduce((a, b) => (b.nodes > a.nodes ? b : a));
      const byUsage = binding === bounds[2] || binding === bounds[3];
      const floor = list.length >= 3 ? 2 : 1;
      const needed = Math.max(floor, Math.ceil(Math.max(...bounds.map((b) => b.nodes)) - 1e-9));
      if (needed < list.length) {
        const avgMonthly = monthlyCost / list.length;
        const savings = round((list.length - needed) * avgMonthly);
        const karpenter = list.some((n) => Object.keys(labelsOf.get(`${n.cluster}/${n.name}`) ?? {}).some((k) => k.startsWith('karpenter.sh/')));
        const hint = karpenter
          ? 'Set consolidationPolicy: WhenEmptyOrUnderutilized on the Karpenter NodePool.'
          : 'Let the cluster autoscaler scale down (--scale-down-utilization-threshold=0.5) or cordon and drain the emptiest nodes.';
        consolidation = {
          nodes: needed,
          instanceType: instanceTypes.length === 1 ? instanceTypes[0]! : null,
          monthlySavings: savings,
          message: `${binding.why}: ${needed} of ${list.length} nodes ${byUsage ? 'carry it with 20% headroom' : `hold them at ${cfg.targetPackingPct}% packing`}, saving ${money(savings)}/mo. ${hint}`,
        };
      }
    }
    pools.push({
      cluster: first.cluster,
      pool: first.pool,
      nodes: list.length,
      instanceTypes,
      allocatable,
      requested,
      used,
      packing,
      utilization,
      idleNodes,
      monthlyCost,
      savings: Math.max(consolidation?.monthlySavings ?? 0, nodeSavings),
      consolidation,
    });
  }
  return pools.sort((a, b) => b.savings - a.savings || a.pool.localeCompare(b.pool));
}
