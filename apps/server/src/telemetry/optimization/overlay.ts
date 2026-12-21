// Puts synthetic fleets over the inventory and usage seams: their clusters come from formulas,
// every other cluster from the sources that were in place.
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { workloadKey } from '../../shared/optimization';
import { currentInventorySource, setWorkloadInventorySource } from './inventory';
import { fleetInventory, nodeUsage, synthHealth, workloadUsage, type SynthFleet } from './synthetic';
import { nodeKey, type HealthSignals, type NodeUsage, type UsageSource, type WorkloadInventorySource, type WorkloadUsage } from './types';
import { currentUsageSource, setUsageSource } from './usage';

const EMPTY_HEALTH: HealthSignals = { ooms: null, restarts: null, throttling: null, latencyP95Ms: null, errorRate: null, cpuP95: null, memoryMax: null, coverage: 0 };

export interface SourcePair {
  inventory: WorkloadInventorySource;
  usage: UsageSource;
}

/**
 * The fleets' clusters come from the formulas; every other cluster still comes from `base`
 * (by default the sources in use now), whose failures become warnings.
 */
export function overlaySources(fleets: SynthFleet[], base: SourcePair = { inventory: currentInventorySource(), usage: currentUsageSource() }): SourcePair {
  const clusters = () => new Set(fleets.map((f) => f.cluster));
  const find = (w: { cluster: string; namespace: string; kind: string; name: string }) => {
    const fleet = fleets.find((f) => f.cluster === w.cluster);
    const sw = fleet?.workloads.find((x) => x.namespace === w.namespace && x.kind === w.kind && x.name === w.name);
    return fleet && sw ? { fleet, sw } : null;
  };
  const inventory: WorkloadInventorySource = {
    name: `synthetic+${base.inventory.name}`,
    async inventory(ctx, range) {
      const own = fleetInventory(fleets);
      const mine = clusters();
      try {
        const other = await base.inventory.inventory(ctx, range);
        own.workloads.push(...other.workloads.filter((w) => !mine.has(w.cluster)));
        own.nodes.push(...other.nodes.filter((n) => !mine.has(n.cluster)));
        own.sources.push(...other.sources.filter((s) => s !== 'synthetic'));
        own.warnings.push(...other.warnings);
      } catch (err) {
        own.warnings.push(`inventory: ${errorMessage(err)}`);
      }
      return own;
    },
  };
  const usage: UsageSource = {
    name: `synthetic+${base.usage.name}`,
    async workloads(ctx, workloads, range) {
      const mine = clusters();
      const out = new Map<string, WorkloadUsage>();
      const warnings: string[] = [];
      for (const w of workloads) {
        const hit = mine.has(w.cluster) ? find(w) : null;
        if (hit) out.set(workloadKey(w), workloadUsage(hit.sw, range));
      }
      const rest = workloads.filter((w) => !mine.has(w.cluster));
      if (rest.length) {
        try {
          const res = await base.usage.workloads(ctx, rest, range);
          for (const [k, v] of res.usage) out.set(k, v);
          warnings.push(...res.warnings);
        } catch (err) {
          warnings.push(`usage: ${errorMessage(err)}`);
        }
      }
      return { usage: out, warnings };
    },
    async nodes(ctx, nodes, range) {
      const mine = clusters();
      const out = new Map<string, NodeUsage>();
      for (const f of fleets) {
        for (const n of f.nodes) if (nodes.some((x) => x.cluster === f.cluster && x.name === n.name)) out.set(nodeKey({ cluster: f.cluster, name: n.name }), nodeUsage(f, n, range));
      }
      const rest = nodes.filter((n) => !mine.has(n.cluster));
      if (rest.length) {
        try {
          for (const [k, v] of await base.usage.nodes(ctx, rest, range)) out.set(k, v);
        } catch (err) {
          ctx.log.debug(`rightsizing: node usage unavailable: ${errorMessage(err)}`);
        }
      }
      return out;
    },
    async health(ctx: Ctx, workload, range) {
      if (!clusters().has(workload.cluster)) return base.usage.health(ctx, workload, range);
      const hit = find(workload);
      return hit ? synthHealth(hit.sw, range.from, range.to) : EMPTY_HEALTH;
    },
  };
  return { inventory, usage };
}

/** Puts the fleets over the current sources; the returned function restores the previous ones. */
export function installSyntheticFleets(fleets: SynthFleet[]): () => void {
  const previous = { inventory: currentInventorySource(), usage: currentUsageSource() };
  const overlay = overlaySources(fleets, previous);
  setWorkloadInventorySource(overlay.inventory);
  setUsageSource(overlay.usage);
  return () => {
    setWorkloadInventorySource(previous.inventory);
    setUsageSource(previous.usage);
  };
}
