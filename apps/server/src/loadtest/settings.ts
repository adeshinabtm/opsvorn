// Instance-wide load testing limits (owner-editable). Every run is checked against them before it
// is queued, and the engine enforces the VU and request-rate caps while it runs.
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { DEFAULT_SETTINGS, type LoadTestSettings } from '../shared/loadtest';

const KEY = 'loadtest.settings';

/** Hard ceilings: even an owner cannot raise the limits past these. */
export const SETTINGS_CEILING = {
  maxVus: 20_000,
  maxRps: 100_000,
  maxDurationSec: 24 * 3600,
  maxConcurrentRuns: 20,
};

function clampNum(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
}

export function normalizeSettings(input: Partial<LoadTestSettings> | null | undefined): LoadTestSettings {
  const s = { ...DEFAULT_SETTINGS, ...(input ?? {}) };
  const rate = s.defaultMaxErrorRate;
  return {
    maxVus: clampNum(s.maxVus, DEFAULT_SETTINGS.maxVus, 1, SETTINGS_CEILING.maxVus),
    maxRps: clampNum(s.maxRps, DEFAULT_SETTINGS.maxRps, 1, SETTINGS_CEILING.maxRps),
    maxDurationSec: clampNum(s.maxDurationSec, DEFAULT_SETTINGS.maxDurationSec, 10, SETTINGS_CEILING.maxDurationSec),
    maxConcurrentRuns: clampNum(s.maxConcurrentRuns, DEFAULT_SETTINGS.maxConcurrentRuns, 1, SETTINGS_CEILING.maxConcurrentRuns),
    defaultMaxErrorRate: rate === null || rate === undefined ? null : Math.min(100, Math.max(1, Number(rate) || DEFAULT_SETTINGS.defaultMaxErrorRate!)),
    allowScriptsOnServer: Boolean(s.allowScriptsOnServer),
  };
}

export async function loadSettings(ctx: Ctx): Promise<LoadTestSettings> {
  const settings = normalizeSettings(await getSetting<Partial<LoadTestSettings>>(ctx.db, KEY, DEFAULT_SETTINGS));
  // Hosted organizations share Opsvorn's infrastructure, so their scripts always run on their own private locations.
  return ctx.config.organization ? { ...settings, allowScriptsOnServer: false } : settings;
}

export async function saveSettings(ctx: Ctx, patch: Partial<LoadTestSettings>): Promise<LoadTestSettings> {
  const next = normalizeSettings({ ...(await loadSettings(ctx)), ...patch });
  await setSetting(ctx.db, KEY, next);
  return loadSettings(ctx);
}
