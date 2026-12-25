// Cost settings (price books, Opsvorn infrastructure filter, anomaly thresholds) in the settings table.
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { COST_PRICE_LABELS, type CostPriceBook, type CostSettings, DEFAULT_COST_SETTINGS } from '../../shared/cost';

export const COST_SETTINGS_KEY = 'cost.settings';

function mergePrices(base: CostPriceBook, input: unknown): CostPriceBook {
  const out = { ...base };
  if (!input || typeof input !== 'object') return out;
  for (const key of Object.keys(COST_PRICE_LABELS) as (keyof CostPriceBook)[]) {
    const v = (input as Record<string, unknown>)[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[key] = v;
  }
  return out;
}

/** Stored settings merged over the defaults (new fields get their default values). */
export function mergeCostSettings(stored: Partial<CostSettings> | null | undefined): CostSettings {
  const s = stored ?? {};
  const anomaly = { ...DEFAULT_COST_SETTINGS.anomaly, ...(s.anomaly ?? {}) };
  return {
    datadogPrices: mergePrices(DEFAULT_COST_SETTINGS.datadogPrices, s.datadogPrices),
    opsvornInfraFilter: s.opsvornInfraFilter && typeof s.opsvornInfraFilter === 'object' ? s.opsvornInfraFilter : {},
    opsvornMonthlyCost: typeof s.opsvornMonthlyCost === 'number' && s.opsvornMonthlyCost >= 0 ? s.opsvornMonthlyCost : null,
    anomaly: { ...anomaly, channelIds: Array.isArray(anomaly.channelIds) ? anomaly.channelIds : [] },
  };
}

export async function loadCostSettings(ctx: Pick<Ctx, 'db'>): Promise<CostSettings> {
  return mergeCostSettings(await getSetting<Partial<CostSettings> | null>(ctx.db, COST_SETTINGS_KEY, null));
}

export async function saveCostSettings(ctx: Pick<Ctx, 'db'>, settings: CostSettings): Promise<CostSettings> {
  const merged = mergeCostSettings(settings);
  await setSetting(ctx.db, COST_SETTINGS_KEY, merged);
  return merged;
}
