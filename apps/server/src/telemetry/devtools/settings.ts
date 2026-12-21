import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { DEFAULT_CI_SETTINGS, DEFAULT_DORA_SETTINGS, type CiSettings, type DoraSettings, type DoraThresholds } from '../../shared/devtools';

const DORA_KEY = 'devtools.dora';
const CI_KEY = 'devtools.ci';

function mergeThresholds(t: Partial<DoraThresholds> | undefined): DoraThresholds {
  const d = DEFAULT_DORA_SETTINGS.thresholds;
  return {
    frequencyPerDay: { ...d.frequencyPerDay, ...(t?.frequencyPerDay ?? {}) },
    leadTimeHours: { ...d.leadTimeHours, ...(t?.leadTimeHours ?? {}) },
    changeFailurePct: { ...d.changeFailurePct, ...(t?.changeFailurePct ?? {}) },
    recoveryHours: { ...d.recoveryHours, ...(t?.recoveryHours ?? {}) },
  };
}

export async function doraSettings(ctx: Ctx): Promise<DoraSettings> {
  const stored = await getSetting<Partial<DoraSettings>>(ctx.db, DORA_KEY, {});
  return { ...DEFAULT_DORA_SETTINGS, ...stored, thresholds: mergeThresholds(stored.thresholds) };
}

export async function saveDoraSettings(ctx: Ctx, patch: Partial<DoraSettings>): Promise<DoraSettings> {
  const current = await doraSettings(ctx);
  const next: DoraSettings = { ...current, ...patch, thresholds: mergeThresholds({ ...current.thresholds, ...(patch.thresholds ?? {}) }) };
  await setSetting(ctx.db, DORA_KEY, next);
  return next;
}

export async function ciSettings(ctx: Ctx): Promise<CiSettings> {
  const stored = await getSetting<Partial<CiSettings>>(ctx.db, CI_KEY, {});
  return { ...DEFAULT_CI_SETTINGS, ...stored };
}

export async function saveCiSettings(ctx: Ctx, patch: Partial<CiSettings>): Promise<CiSettings> {
  const next = { ...(await ciSettings(ctx)), ...patch };
  await setSetting(ctx.db, CI_KEY, next);
  return next;
}
