// Prices for rightsizing. A PriceSource turns nodes into hourly prices and pod requests into
// per-vCPU-hour and per-GiB-hour prices. The default reads what the bill says each node costs
// (Cloud Cost Management's cost_items) and falls back to a bundled table of approximate on-demand
// list prices, clearly labelled as estimates.
import { sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { PriceOrigin } from '../../shared/optimization';
import { addDays } from '../../shared/cost';
import { costBounds } from '../cost/data';
import { resourceNames } from '../cost/recommendations';
import type { UnitPrice } from './recommend';

export type Provider = 'aws' | 'gcp' | 'azure';

export interface InstanceSpec {
  type: string;
  provider: Provider;
  vcpu: number;
  memoryGib: number;
  /** Approximate on-demand USD per hour (us-east-1, us-central1, eastus). */
  hourly: number;
  arch: 'amd64' | 'arm64';
  /** Family without the size ("m6i", "n2-standard", "Ds_v5"). */
  family: string;
  /** Series letters ("m", "n", "D") and generation, for newer-generation suggestions. */
  series: string;
  generation: number;
}

export interface PriceNode {
  name: string;
  provider: string | null;
  region: string | null;
  instanceType: string | null;
  cpu: number | null;
  memoryGib: number | null;
}

export interface PriceQuote {
  hourly: number;
  origin: PriceOrigin;
}

/** Prices for one run, prepared once so bill lookups take a single query. */
export interface Pricer {
  currency: string;
  node(node: PriceNode): PriceQuote | null;
  /** Price of requests on nodes like this one (or a generic estimate without a node). */
  unit(node: PriceNode | null): UnitPrice;
  /** Instance types of a provider, for smaller, newer-generation and ARM suggestions. */
  catalog(provider: string | null): InstanceSpec[];
}

export interface PriceSource {
  readonly name: string;
  prepare(ctx: Ctx, nodes: PriceNode[]): Promise<Pricer>;
}

/** vCPU-hour costs about 7.5 GiB-hours (the GCP custom machine ratio). */
export const CPU_TO_GIB = 7.5;

// [type, vCPU, GiB, USD/hour]: approximate on-demand list prices, Linux, us-east-1 / us-central1 / eastus.
const AWS: Array<[string, number, number, number]> = [
  ['t3.medium', 2, 4, 0.0416], ['t3.large', 2, 8, 0.0832], ['t3.xlarge', 4, 16, 0.1664],
  ['t4g.medium', 2, 4, 0.0336], ['t4g.large', 2, 8, 0.0672],
  ['m5.large', 2, 8, 0.096], ['m5.xlarge', 4, 16, 0.192], ['m5.2xlarge', 8, 32, 0.384], ['m5.4xlarge', 16, 64, 0.768],
  ['m6i.large', 2, 8, 0.096], ['m6i.xlarge', 4, 16, 0.192], ['m6i.2xlarge', 8, 32, 0.384], ['m6i.4xlarge', 16, 64, 0.768], ['m6i.8xlarge', 32, 128, 1.536],
  ['m7i.large', 2, 8, 0.1008], ['m7i.xlarge', 4, 16, 0.2016], ['m7i.2xlarge', 8, 32, 0.4032], ['m7i.4xlarge', 16, 64, 0.8064], ['m7i.8xlarge', 32, 128, 1.6128],
  ['m6g.large', 2, 8, 0.077], ['m6g.xlarge', 4, 16, 0.154], ['m6g.2xlarge', 8, 32, 0.308],
  ['m7g.large', 2, 8, 0.0816], ['m7g.xlarge', 4, 16, 0.1632], ['m7g.2xlarge', 8, 32, 0.3264], ['m7g.4xlarge', 16, 64, 0.6528], ['m7g.8xlarge', 32, 128, 1.3056],
  ['c6i.large', 2, 4, 0.085], ['c6i.xlarge', 4, 8, 0.17], ['c6i.2xlarge', 8, 16, 0.34], ['c6i.4xlarge', 16, 32, 0.68],
  ['c7g.large', 2, 4, 0.0725], ['c7g.xlarge', 4, 8, 0.145], ['c7g.2xlarge', 8, 16, 0.29],
  ['r6i.large', 2, 16, 0.126], ['r6i.xlarge', 4, 32, 0.252], ['r6i.2xlarge', 8, 64, 0.504],
  ['r7g.large', 2, 16, 0.1071], ['r7g.xlarge', 4, 32, 0.2142], ['r7g.2xlarge', 8, 64, 0.4284],
];
const GCP: Array<[string, number, number, number]> = [
  ['e2-standard-2', 2, 8, 0.067], ['e2-standard-4', 4, 16, 0.134], ['e2-standard-8', 8, 32, 0.268], ['e2-standard-16', 16, 64, 0.536],
  ['n2-standard-2', 2, 8, 0.0971], ['n2-standard-4', 4, 16, 0.1942], ['n2-standard-8', 8, 32, 0.3885], ['n2-standard-16', 16, 64, 0.7769],
  ['n2d-standard-4', 4, 16, 0.169], ['n2d-standard-8', 8, 32, 0.338],
  ['t2a-standard-4', 4, 16, 0.154], ['t2a-standard-8', 8, 32, 0.308],
  ['c3-standard-4', 4, 16, 0.2016], ['c3-standard-8', 8, 32, 0.4032],
];
const AZURE: Array<[string, number, number, number]> = [
  ['Standard_B2s', 2, 4, 0.0416],
  ['Standard_D2s_v5', 2, 8, 0.096], ['Standard_D4s_v5', 4, 16, 0.192], ['Standard_D8s_v5', 8, 32, 0.384], ['Standard_D16s_v5', 16, 64, 0.768],
  ['Standard_D4ps_v5', 4, 16, 0.154], ['Standard_D8ps_v5', 8, 32, 0.308],
  ['Standard_D4s_v3', 4, 16, 0.192], ['Standard_D8s_v3', 8, 32, 0.384],
  ['Standard_E4s_v5', 4, 32, 0.252], ['Standard_E8s_v5', 8, 64, 0.504],
  ['Standard_F4s_v2', 4, 8, 0.169],
];

/** Family, series, generation and architecture from an instance type name. */
export function parseInstanceType(type: string): Pick<InstanceSpec, 'provider' | 'family' | 'series' | 'generation' | 'arch'> | null {
  let m = /^([a-z]+)(\d+)([a-z-]*)\.([0-9a-z]+)$/.exec(type);
  if (m) {
    const attrs = m[3]!;
    return { provider: 'aws', family: `${m[1]}${m[2]}${attrs}`, series: m[1]!, generation: Number(m[2]), arch: attrs.includes('g') ? 'arm64' : 'amd64' };
  }
  m = /^([a-z]+)(\d+)([a-z]*)-([a-z]+)-(\d+)$/.exec(type);
  if (m) {
    const arm = (m[1] === 't' || m[1] === 'c') && m[3] === 'a';
    return { provider: 'gcp', family: `${m[1]}${m[2]}${m[3]}-${m[4]}`, series: m[1]!, generation: Number(m[2]), arch: arm ? 'arm64' : 'amd64' };
  }
  m = /^Standard_([A-Z]+)(\d+)([a-z]*)(?:_v(\d+))?$/.exec(type);
  if (m) {
    const attrs = m[3]!;
    return { provider: 'azure', family: `${m[1]}${attrs}_v${m[4] ?? 1}`, series: m[1]!, generation: Number(m[4] ?? 1), arch: attrs.includes('p') ? 'arm64' : 'amd64' };
  }
  return null;
}

function build(provider: Provider, list: Array<[string, number, number, number]>): InstanceSpec[] {
  return list.map(([type, vcpu, memoryGib, hourly]) => {
    const p = parseInstanceType(type)!;
    return { type, provider, vcpu, memoryGib, hourly, arch: p.arch, family: p.family, series: p.series, generation: p.generation };
  });
}

export const INSTANCE_TYPES: InstanceSpec[] = [...build('aws', AWS), ...build('gcp', GCP), ...build('azure', AZURE)];
const BY_TYPE = new Map(INSTANCE_TYPES.map((i) => [i.type, i]));

export const instanceSpec = (type: string | null | undefined) => (type ? (BY_TYPE.get(type) ?? null) : null);

export function normalizeProvider(p: string | null | undefined): Provider | null {
  const v = (p ?? '').toLowerCase();
  if (v.startsWith('aws') || v === 'amazon' || v === 'eks') return 'aws';
  if (v.startsWith('gcp') || v.startsWith('google') || v === 'gke') return 'gcp';
  if (v.startsWith('azure') || v === 'aks' || v === 'microsoft') return 'azure';
  return null;
}

/** Splits an hourly node price into the price of a vCPU-hour and a GiB-hour. */
export function splitHourly(hourly: number, vcpu: number, memoryGib: number): { cpuHour: number; gibHour: number } {
  const units = vcpu + memoryGib / CPU_TO_GIB;
  const cpuHour = units > 0 ? hourly / units : 0;
  return { cpuHour, gibHour: cpuHour / CPU_TO_GIB };
}

/** Generic estimate when nothing is known about the node: an m6i.xlarge-like general purpose VM. */
export const GENERIC_UNIT: UnitPrice = { ...splitHourly(0.192, 4, 16), origin: 'estimate' };

/** Static table only: list prices as estimates. */
export function staticPricer(bill: Map<string, PriceQuote> = new Map()): Pricer {
  const lookup = (node: PriceNode): PriceQuote | null => {
    const billed = bill.get(node.name.toLowerCase());
    if (billed) return billed;
    const spec = instanceSpec(node.instanceType);
    return spec ? { hourly: spec.hourly, origin: 'estimate' } : null;
  };
  return {
    currency: 'USD',
    node: lookup,
    unit(node) {
      if (!node) return GENERIC_UNIT;
      const quote = lookup(node);
      const spec = instanceSpec(node.instanceType);
      const vcpu = node.cpu ?? spec?.vcpu ?? null;
      const gib = node.memoryGib ?? spec?.memoryGib ?? null;
      if (!quote || !vcpu || !gib) return GENERIC_UNIT;
      return { ...splitHourly(quote.hourly, vcpu, gib), origin: quote.origin === 'bill' ? 'bill' : 'estimate' };
    },
    catalog(provider) {
      const p = normalizeProvider(provider);
      return p ? INSTANCE_TYPES.filter((i) => i.provider === p) : INSTANCE_TYPES;
    },
  };
}

const BILL_DAYS = 7;

/** Hourly cost of each billed compute resource over the last week of the bill, keyed by name and id. */
export async function billedNodePrices(ctx: Ctx): Promise<Map<string, PriceQuote>> {
  const out = new Map<string, PriceQuote>();
  const { last } = await costBounds(ctx);
  if (!last) return out;
  const from = addDays(last, -(BILL_DAYS - 1));
  const res = rows<{ resource: string; tag_name: string; cost: number | string; days: number }>(
    await ctx.db.execute(sql`
      select ci.resource_id as resource,
        coalesce(max(coalesce(ci.tags->>'Name', ci.tags->>'name', ci.tags->>'host', ci.tags->>'hostname')), '') as tag_name,
        sum(ci.effective_cost) as cost, count(distinct ci.day)::int as days
      from cost_items ci join cost_imports imp on imp.id = ci.import_id and imp.status = 'ok'
      where ci.day between ${from}::date and ${last}::date and ci.service_category = 'Compute'
        and ci.resource_id <> '' and ci.charge_category = 'Usage'
      group by 1 having sum(ci.effective_cost) > 0 limit 5000`),
  );
  for (const r of res) {
    const hourly = Number(r.cost) / (Math.max(1, r.days) * 24);
    if (!(hourly > 0)) continue;
    for (const name of resourceNames(r.resource, r.tag_name)) out.set(name, { hourly, origin: 'bill' });
  }
  return out;
}

/** The default: bill-backed node prices where the bill names the node, list estimates otherwise. */
export const defaultPriceSource: PriceSource = {
  name: 'cost+estimates',
  async prepare(ctx) {
    let bill = new Map<string, PriceQuote>();
    try {
      bill = await billedNodePrices(ctx);
    } catch (err) {
      ctx.log.debug(`rightsizing: bill prices unavailable: ${errorMessage(err)}`);
    }
    return staticPricer(bill);
  },
};

let priceSource: PriceSource = defaultPriceSource;

/** Replaces the price source (null restores the default). */
export function setPriceSource(source: PriceSource | null) {
  priceSource = source ?? defaultPriceSource;
}

export const currentPriceSource = () => priceSource;
