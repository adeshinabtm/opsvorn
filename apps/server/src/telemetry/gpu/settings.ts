// GPU monitoring settings (prices, thresholds, paging), stored in `settings` under gpu.settings.
import { z } from 'zod';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import type { GpuSettings } from '../../shared/gpu';

export const SETTINGS_KEY = 'gpu.settings';

export const DEFAULT_GPU_SETTINGS: GpuSettings = {
  prices: {},
  currency: 'USD',
  idleUtilPct: 5,
  underusedSmPct: 30,
  stragglerPct: 30,
  ttftSloMs: 2000,
  alertServiceId: null,
  namespaceTeams: {},
};

const label = z.string().trim().min(1).max(100);

export const gpuSettingsSchema = z
  .object({
    prices: z.record(z.string().trim().min(1).max(60), z.number().min(0).max(1000)).refine((r) => Object.keys(r).length <= 100, 'At most 100 prices'),
    currency: z.string().trim().min(1).max(8),
    idleUtilPct: z.number().min(0).max(100),
    underusedSmPct: z.number().min(0).max(100),
    stragglerPct: z.number().min(1).max(95),
    ttftSloMs: z.number().min(1).max(600_000),
    alertServiceId: z.string().uuid().nullable(),
    namespaceTeams: z.record(label, label).refine((r) => Object.keys(r).length <= 500, 'At most 500 namespaces'),
  })
  .partial();

let cache: { db: unknown; at: number; value: GpuSettings } | null = null;

export async function loadGpuSettings(ctx: Pick<Ctx, 'db'>, fresh = false): Promise<GpuSettings> {
  if (!fresh && cache && cache.db === ctx.db && Date.now() - cache.at < 10_000) return cache.value;
  const stored = await getSetting<Partial<GpuSettings>>(ctx.db, SETTINGS_KEY, {});
  const value: GpuSettings = { ...DEFAULT_GPU_SETTINGS, ...stored };
  cache = { db: ctx.db, at: Date.now(), value };
  return value;
}

export async function saveGpuSettings(ctx: Pick<Ctx, 'db'>, patch: z.infer<typeof gpuSettingsSchema>): Promise<GpuSettings> {
  const current = await loadGpuSettings(ctx, true);
  const prices = patch.prices
    ? Object.fromEntries(Object.entries(patch.prices).map(([k, v]) => [k.trim().toLowerCase(), Math.round(v * 10_000) / 10_000]))
    : current.prices;
  const next: GpuSettings = { ...current, ...patch, prices };
  await setSetting(ctx.db, SETTINGS_KEY, next);
  cache = { db: ctx.db, at: Date.now(), value: next };
  return next;
}
