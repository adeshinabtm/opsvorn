// Integration health: is an installed pack's data still arriving? Pure helpers shared by the API,
// the installation presenter and the no-data check (nodata.ts).
import { NAMING_SCHEMES, PACK_NO_DATA_DEFAULT_MINUTES, PACK_NO_DATA_MAX_MINUTES, PACK_NO_DATA_MIN_MINUTES, PACK_RECENT_MS } from '../../shared/packs';
import type { PackHealthState, PackNoDataSettings } from '../../shared/packs';
import type { Severity } from '../../shared/types';
import type { PackDef } from './model';

const CLOUD = new Set(['aws', 'gcp', 'azure']);
const SEVERITIES: Severity[] = ['critical', 'high', 'warning', 'info'];

/** Cloud metrics are polled every few minutes and arrive late, so they get more slack. */
export const staleAfterMs = (def: Pick<PackDef, 'category'>) => (CLOUD.has(def.category) ? 45 * 60_000 : PACK_RECENT_MS);

export function healthOf(def: Pick<PackDef, 'category'>, lastSeenAt: Date | null, now = Date.now()): PackHealthState {
  if (!lastSeenAt) return 'waiting';
  return now - lastSeenAt.getTime() <= staleAfterMs(def) ? 'healthy' : 'stale';
}

export const defaultNoDataMinutes = (def: Pick<PackDef, 'category'>) => (CLOUD.has(def.category) ? 60 : PACK_NO_DATA_DEFAULT_MINUTES);

/** Stored settings (possibly empty or partial) with defaults filled in. */
export function resolveNoData(def: Pick<PackDef, 'category'>, raw: Record<string, unknown> | null | undefined, fallbackServiceId: string | null = null): PackNoDataSettings {
  const r = raw ?? {};
  const minutes = Number(r.minutes);
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
    minutes: Number.isFinite(minutes) ? Math.min(PACK_NO_DATA_MAX_MINUTES, Math.max(PACK_NO_DATA_MIN_MINUTES, Math.round(minutes))) : defaultNoDataMinutes(def),
    serviceId: typeof r.serviceId === 'string' ? r.serviceId : r.serviceId === null ? null : fallbackServiceId,
    severity: SEVERITIES.includes(r.severity as Severity) ? (r.severity as Severity) : 'high',
  };
}

/** The pack has no saved no-data settings yet (fresh install). */
export const noDataUnset = (raw: Record<string, unknown> | null | undefined) => !raw || Object.keys(raw).length === 0;

export const isScheme = (s: unknown): s is (typeof NAMING_SCHEMES)[number] => typeof s === 'string' && (NAMING_SCHEMES as readonly string[]).includes(s);
