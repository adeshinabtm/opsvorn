import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { DEFAULT_LICENSE_DENY } from './licenses';
import type { AppsecSettings } from './types';

export const SETTINGS_KEY = 'appsec_settings';
export const SCAN_STATE_KEY = 'appsec_scan_state';
export const OSV_STATE_KEY = 'appsec_osv_state';
export const DIGEST_STATE_KEY = 'appsec_digest_state';

export const DEFAULT_OSV_URL = 'https://api.osv.dev';

export const DEFAULT_SETTINGS: AppsecSettings = {
  osvMode: 'online',
  osvUrl: DEFAULT_OSV_URL,
  osvCacheHours: 24,
  licenseDeny: DEFAULT_LICENSE_DENY,
  pagingServiceId: null,
  pageSeverity: 'high',
  detection: {
    enabled: true,
    logs: true,
    windowMinutes: 10,
    bruteForceThreshold: 20,
    credentialStuffingUsers: 10,
    autoResolveHours: 24,
    allowlist: [],
  },
  denylist: {
    enabled: false,
    autoBlock: false,
    autoBlockSeverity: 'critical',
    autoBlockMinutes: 24 * 60,
  },
  cveNotices: { enabled: false, minSeverity: 'high', keywords: [], channelIds: [] },
  digest: {
    enabled: false,
    channelIds: [],
    dayOfWeek: 1,
    hour: 9,
  },
};

/** Settings merged over the defaults, so fields added later get their default values. */
export async function appsecSettings(ctx: Ctx): Promise<AppsecSettings> {
  const stored = await getSetting<Partial<AppsecSettings>>(ctx.db, SETTINGS_KEY, {});
  return mergeSettings(stored);
}

export function mergeSettings(stored: Partial<AppsecSettings> | null | undefined): AppsecSettings {
  const s = stored ?? {};
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    detection: { ...DEFAULT_SETTINGS.detection, ...(s.detection ?? {}) },
    denylist: { ...DEFAULT_SETTINGS.denylist, ...(s.denylist ?? {}) },
    cveNotices: { ...DEFAULT_SETTINGS.cveNotices, ...(s.cveNotices ?? {}) },
    digest: { ...DEFAULT_SETTINGS.digest, ...(s.digest ?? {}) },
  };
}

export async function saveAppsecSettings(ctx: Ctx, patch: Partial<AppsecSettings>): Promise<AppsecSettings> {
  const current = await appsecSettings(ctx);
  const next = mergeSettings({
    ...current,
    ...patch,
    detection: { ...current.detection, ...(patch.detection ?? {}) },
    denylist: { ...current.denylist, ...(patch.denylist ?? {}) },
    cveNotices: { ...current.cveNotices, ...(patch.cveNotices ?? {}) },
    digest: { ...current.digest, ...(patch.digest ?? {}) },
  });
  next.osvUrl = next.osvUrl.replace(/\/+$/, '') || DEFAULT_OSV_URL;
  await setSetting(ctx.db, SETTINGS_KEY, next);
  return next;
}

export interface OsvState {
  lastSyncAt: string | null;
  lastError: string | null;
}

export interface ScanState {
  /** start_time::text, trace_id, span_id of the last span scanned. */
  spans: { ts: string; traceId: string; spanId: string } | null;
  /** Last log id scanned. */
  logs: number | null;
  /** Highest log id seen by the previous run: the next run scans up to it (rows below it have committed). */
  logsSettled?: number | null;
  lastRunAt: string | null;
  lastError: string | null;
}

export const getOsvState = (ctx: Ctx) => getSetting<OsvState>(ctx.db, OSV_STATE_KEY, { lastSyncAt: null, lastError: null });
export const setOsvState = (ctx: Ctx, s: OsvState) => setSetting(ctx.db, OSV_STATE_KEY, s);
export const getScanState = (ctx: Ctx) => getSetting<ScanState>(ctx.db, SCAN_STATE_KEY, { spans: null, logs: null, lastRunAt: null, lastError: null });
export const setScanState = (ctx: Ctx, s: ScanState) => setSetting(ctx.db, SCAN_STATE_KEY, s);

/** Severity order helpers shared by the services. */
export const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0, unknown: 0 };
export const atLeast = (severity: string, min: string) => (SEVERITY_RANK[severity] ?? 0) >= (SEVERITY_RANK[min] ?? 0);
