// Metering settings, the price list (what an admin set; everything else is zero) and the
// Metrics without Limits rules handed to the write and query hooks.
import { eq, sql } from 'drizzle-orm';
import { metricSeriesCaps, metricTagConfigs, usagePrices, usageSettings } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import {
  DEFAULT_METERING_SETTINGS,
  type MeteringSettings,
  type SeriesCapPolicy,
  type SeriesCapScope,
  type MetricTagMode,
  type UsagePrice,
  type UsagePriceRow,
  type UsageProduct,
} from '../../shared/metering';
import { setWriteRules } from './hooks';
import { productCatalog } from './sources';

type Db = Pick<Ctx, 'db'> & { config?: Pick<Ctx['config'], 'organization'> };

const SETTINGS_KEY = 'settings';
const TAG_KEY_RE = /^[A-Za-z][A-Za-z0-9_.\-/]{0,99}$/;

function cleanTags(list: unknown): string[] {
  if (!Array.isArray(list)) return DEFAULT_METERING_SETTINGS.attributionTags;
  return [...new Set(list.filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter((t) => TAG_KEY_RE.test(t)))].slice(0, 10);
}

/** Stored settings merged over the defaults. */
export function mergeSettings(stored: Partial<MeteringSettings> | null | undefined): MeteringSettings {
  const s = stored ?? {};
  const pos = (v: unknown, def: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : def);
  return {
    attributionTags: s.attributionTags === undefined ? DEFAULT_METERING_SETTINGS.attributionTags : cleanTags(s.attributionTags),
    currency: typeof s.currency === 'string' && /^[A-Z]{3}$/.test(s.currency) ? s.currency : DEFAULT_METERING_SETTINGS.currency,
    cardinalitySpikeFactor: Math.max(1.1, pos(s.cardinalitySpikeFactor, DEFAULT_METERING_SETTINGS.cardinalitySpikeFactor)),
    cardinalitySpikeMinSeries: Math.round(pos(s.cardinalitySpikeMinSeries, DEFAULT_METERING_SETTINGS.cardinalitySpikeMinSeries)),
    cardinalityChannelIds: Array.isArray(s.cardinalityChannelIds) ? s.cardinalityChannelIds.filter((c): c is string => typeof c === 'string') : [],
    cardinalityPageServiceId: typeof s.cardinalityPageServiceId === 'string' && s.cardinalityPageServiceId ? s.cardinalityPageServiceId : null,
    hourlyRetentionDays: Math.min(400, Math.max(35, Math.round(pos(s.hourlyRetentionDays, DEFAULT_METERING_SETTINGS.hourlyRetentionDays)))),
  };
}

export async function getSettings(ctx: Db): Promise<MeteringSettings> {
  const [row] = await ctx.db.select({ value: usageSettings.value }).from(usageSettings).where(eq(usageSettings.key, SETTINGS_KEY));
  return mergeSettings((row?.value as Partial<MeteringSettings> | undefined) ?? null);
}

export async function saveSettings(ctx: Db, patch: Partial<MeteringSettings>): Promise<MeteringSettings> {
  const merged = mergeSettings({ ...(await getSettings(ctx)), ...patch });
  await ctx.db
    .insert(usageSettings)
    .values({ key: SETTINGS_KEY, value: merged, updatedAt: new Date() })
    .onConflictDoUpdate({ target: usageSettings.key, set: { value: merged, updatedAt: new Date() } });
  return merged;
}

// ---------------------------------------------------------------- prices

/** The price list: every catalog product, at zero until an admin sets its price. */
export async function listPrices(ctx: Db): Promise<UsagePriceRow[]> {
  const stored = new Map((await ctx.db.select().from(usagePrices)).map((r) => [r.product, r]));
  return productCatalog().map((p) => {
    const s = stored.get(p.id);
    return {
      product: p.id,
      label: p.label,
      unit: p.unit,
      blockLabel: p.blockLabel,
      blockSize: p.blockSize,
      group: p.group,
      aggregation: p.aggregation,
      external: !!p.external,
      unitPrice: s ? s.unitPrice : 0,
      onDemandPrice: s ? s.onDemandPrice : null,
      committed: s ? s.committed : 0,
      custom: !!s,
    };
  });
}

export async function priceMap(ctx: Db): Promise<Map<string, UsagePrice>> {
  return new Map((await listPrices(ctx)).map((p) => [p.product, { product: p.product, unitPrice: p.unitPrice, onDemandPrice: p.onDemandPrice, committed: p.committed }]));
}

export async function setPrice(ctx: Db, product: string, input: { unitPrice: number; onDemandPrice: number | null; committed: number }, userId: string | null): Promise<void> {
  const values = { unitPrice: input.unitPrice, onDemandPrice: input.onDemandPrice, committed: input.committed, updatedBy: userId, updatedAt: new Date() };
  await ctx.db
    .insert(usagePrices)
    .values({ product, ...values })
    .onConflictDoUpdate({ target: usagePrices.product, set: values });
}

export async function resetPrice(ctx: Db, product: string): Promise<boolean> {
  const res = await ctx.db.delete(usagePrices).where(eq(usagePrices.product, product)).returning({ product: usagePrices.product });
  return res.length > 0;
}

// ---------------------------------------------------------------- write rules

/** Loads the enabled tag configurations and series caps into the hooks. */
export async function refreshWriteRules(ctx: Db): Promise<{ configs: number; caps: number }> {
  const [configs, caps] = await Promise.all([
    ctx.db.select().from(metricTagConfigs).where(eq(metricTagConfigs.enabled, true)),
    ctx.db.select().from(metricSeriesCaps).where(sql`${metricSeriesCaps.enabled} and ${metricSeriesCaps.maxSeries} > 0`),
  ]);
  setWriteRules(
    ctx.db,
    configs.map((c) => ({ metric: c.metric, mode: c.mode as MetricTagMode, tags: c.tags, percentiles: c.percentiles })),
    caps.map((c) => ({ id: c.id, scope: c.scope as SeriesCapScope, target: c.target, maxSeries: c.maxSeries, policy: c.policy as SeriesCapPolicy })),
  );
  return { configs: configs.length, caps: caps.length };
}
