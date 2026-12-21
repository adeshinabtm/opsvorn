// Extension points for other modules: usage sources (products metered outside the built-in
// collectors, such as load-test VU-minutes or RPA runs) and team resolvers (service -> owning team).
//
//   registerUsageSource({
//     product: 'loadtest_vu_minutes',
//     unit: 'VU-minutes',
//     collect: async (ctx, hourStart, hourEnd) => [{ quantity: 1200, service: 'checkout', team: 'payments' }],
//   });
//
// `collect` returns the usage of [hourStart, hourEnd): a plain number (unattributed) or rows with
// optional service, env, team, ingest key and attribution tags. It is called every few minutes for
// the current and the previous hour and its answer replaces what was stored for that hour, so it
// must be idempotent (count, don't increment). Products missing from the catalog are added with
// the metadata given here (label, block size, default price...).
import type { Ctx } from '../../engine/context';
import { USAGE_PRODUCTS, type UsageAggregation, type UsageGroup, type UsageProduct } from '../../shared/metering';

export interface UsageSourceRow {
  quantity: number;
  service?: string | null;
  env?: string | null;
  team?: string | null;
  /** Ingest key id. */
  ingestKey?: string | null;
  /** Attribution tag values (for example `{ 'cost-center': 'cc-42' }`). */
  tags?: Record<string, string>;
}

export interface UsageSource {
  product: string;
  unit: string;
  collect(ctx: Ctx, hourStart: Date, hourEnd: Date): Promise<number | UsageSourceRow[]> | number | UsageSourceRow[];
  label?: string;
  description?: string;
  aggregation?: UsageAggregation;
  blockSize?: number;
  blockLabel?: string;
  defaultPrice?: number;
  group?: UsageGroup;
}

/** Maps a service name to its owning team (null when unknown). */
export type TeamResolver = (ctx: Ctx, service: string) => Promise<string | null> | string | null;

const sources = new Map<string, UsageSource>();
const teamResolvers: TeamResolver[] = [];

const PRODUCT_RE = /^[a-z][a-z0-9_]{1,63}$/;

/** Registers (or replaces) the collector of a product. Returns a function that unregisters it. */
export function registerUsageSource(source: UsageSource): () => void {
  if (!PRODUCT_RE.test(source.product)) throw new Error(`Invalid usage product id "${source.product}"`);
  sources.set(source.product, source);
  return () => {
    if (sources.get(source.product) === source) sources.delete(source.product);
  };
}

export function usageSources(): UsageSource[] {
  return [...sources.values()];
}

/** Adds a team resolver, consulted after team tags, service definitions and catalog owners. */
export function registerTeamResolver(resolver: TeamResolver): () => void {
  teamResolvers.push(resolver);
  return () => {
    const i = teamResolvers.indexOf(resolver);
    if (i >= 0) teamResolvers.splice(i, 1);
  };
}

export function registeredTeamResolvers(): readonly TeamResolver[] {
  return teamResolvers;
}

/** The product catalog: built-in products plus products only known from registered sources. */
export function productCatalog(): UsageProduct[] {
  const out = USAGE_PRODUCTS.slice();
  for (const s of sources.values()) {
    if (out.some((p) => p.id === s.product)) continue;
    out.push({
      id: s.product,
      label: s.label ?? s.product.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()),
      unit: s.unit,
      blockSize: s.blockSize && s.blockSize > 0 ? s.blockSize : 1,
      blockLabel: s.blockLabel ?? `per ${s.blockSize && s.blockSize > 1 ? `${s.blockSize.toLocaleString('en-US')} ` : ''}${s.unit}`,
      aggregation: s.aggregation ?? 'sum',
      defaultPrice: s.defaultPrice ?? 0,
      group: s.group ?? 'other',
      description: s.description ?? '',
      external: true,
    });
  }
  return out;
}

export function catalogProduct(id: string): UsageProduct | undefined {
  return productCatalog().find((p) => p.id === id);
}
