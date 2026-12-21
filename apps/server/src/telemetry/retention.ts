import type { Ctx } from '../engine/context';
import { getSetting, setSetting } from '../engine/context';
import { DEFAULT_TELEMETRY_RETENTION, type TelemetryRetention } from '../shared/telemetry';

const KEY = 'telemetry.retention';
const LIMITS: Record<keyof TelemetryRetention, [number, number]> = {
  metricsRawDays: [1, 30],
  metricsRollupDays: [1, 800],
  logsDays: [1, 400],
  spansDays: [1, 400],
  profilesDays: [1, 90],
  llmDays: [1, 400],
};

function clamp(input: Partial<Record<keyof TelemetryRetention, unknown>>): TelemetryRetention {
  const out = { ...DEFAULT_TELEMETRY_RETENTION };
  for (const key of Object.keys(LIMITS) as Array<keyof TelemetryRetention>) {
    const v = Number(input[key]);
    if (input[key] === undefined || !Number.isFinite(v)) continue;
    const [min, max] = LIMITS[key];
    out[key] = Math.min(max, Math.max(min, Math.round(v)));
  }
  return out;
}

/** Effective telemetry retention: the saved setting merged over the defaults. */
export async function getTelemetryRetention(ctx: Pick<Ctx, 'db'>): Promise<TelemetryRetention> {
  return clamp(await getSetting<Partial<TelemetryRetention>>(ctx.db, KEY, {}));
}

export async function setTelemetryRetention(ctx: Pick<Ctx, 'db'>, patch: Partial<TelemetryRetention>): Promise<TelemetryRetention> {
  const next = clamp({ ...(await getTelemetryRetention(ctx)), ...patch });
  await setSetting(ctx.db, KEY, next);
  return next;
}

export const TELEMETRY_RETENTION_LIMITS = LIMITS;
