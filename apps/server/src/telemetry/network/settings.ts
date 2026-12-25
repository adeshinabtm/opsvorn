// Network settings (collectors, trap filtering, enrichment, retention): stored in the settings table
// under `network.settings`, with collector ports that environment variables can force on.
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { SECRET_MASK } from '../../shared/intake';
import {
  COLLECTOR_KINDS,
  DEFAULT_COLLECTOR_PORTS,
  type CollectorKind,
  type CollectorSettings,
  type NetworkSettings,
  type NetworkSettingsView,
} from '../../shared/network';
import { openValue, sealValue } from '../intake/secrets';

export const NETWORK_SETTINGS_KEY = 'network.settings';
export const MAX_TRAP_COMMUNITIES = 20;

export const DEFAULT_NETWORK_SETTINGS: NetworkSettings = {
  listenHost: '0.0.0.0',
  collectors: {
    netflow: { enabled: false, port: DEFAULT_COLLECTOR_PORTS.netflow },
    ipfix: { enabled: false, port: DEFAULT_COLLECTOR_PORTS.ipfix },
    sflow: { enabled: false, port: DEFAULT_COLLECTOR_PORTS.sflow },
    traps: { enabled: false, port: DEFAULT_COLLECTOR_PORTS.traps },
  },
  trapCommunities: [],
  trapEvents: 'warning',
  reverseDns: false,
  topConversations: 5000,
  retention: { flowsMinuteHours: 48, flowsHourlyDays: 30, trapsDays: 30, pathRunsDays: 14 },
};

export const COLLECTOR_ENV: Record<CollectorKind, string> = {
  netflow: 'OPSVORN_NETFLOW_PORT',
  ipfix: 'OPSVORN_IPFIX_PORT',
  sflow: 'OPSVORN_SFLOW_PORT',
  traps: 'OPSVORN_SNMP_TRAP_PORT',
};

export interface NetworkEnv {
  collectors: Partial<Record<CollectorKind, { variable: string; port: number }>>;
  listenHost: string | null;
}

/** Collector ports forced by OPSVORN_NETFLOW_PORT, OPSVORN_IPFIX_PORT, OPSVORN_SFLOW_PORT, OPSVORN_SNMP_TRAP_PORT. */
export function networkEnv(env: NodeJS.ProcessEnv = process.env): NetworkEnv {
  const collectors: NetworkEnv['collectors'] = {};
  for (const kind of COLLECTOR_KINDS) {
    const variable = COLLECTOR_ENV[kind];
    const raw = env[variable]?.trim();
    if (!raw) continue;
    const port = Number(raw);
    if (Number.isInteger(port) && port >= 0 && port <= 65535) collectors[kind] = { variable, port };
  }
  return { collectors, listenHost: env.OPSVORN_NETWORK_LISTEN_HOST?.trim() || null };
}

export interface EffectiveCollector {
  kind: CollectorKind;
  enabled: boolean;
  port: number;
  host: string;
  source: 'settings' | 'env';
}

export function effectiveCollectors(settings: NetworkSettings, env: NetworkEnv = networkEnv()): EffectiveCollector[] {
  const host = env.listenHost ?? settings.listenHost;
  return COLLECTOR_KINDS.map((kind) => {
    const forced = env.collectors[kind];
    if (forced) return { kind, enabled: true, port: forced.port, host, source: 'env' as const };
    const c = settings.collectors[kind];
    return { kind, enabled: c.enabled, port: c.port, host, source: 'settings' as const };
  });
}

const int = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;

/** Fills in defaults and clamps a stored (or partial) settings object. Communities are kept as stored. */
export function normalizeNetworkSettings(raw: unknown): NetworkSettings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<NetworkSettings>;
  const d = DEFAULT_NETWORK_SETTINGS;
  const collectors = {} as Record<CollectorKind, CollectorSettings>;
  for (const kind of COLLECTOR_KINDS) {
    const c = (s.collectors?.[kind] ?? {}) as Partial<CollectorSettings>;
    collectors[kind] = { enabled: typeof c.enabled === 'boolean' ? c.enabled : d.collectors[kind].enabled, port: int(c.port, 0, 65535, d.collectors[kind].port) };
  }
  const r = (s.retention ?? {}) as Partial<NetworkSettings['retention']>;
  return {
    listenHost: typeof s.listenHost === 'string' && s.listenHost.trim() ? s.listenHost.trim() : d.listenHost,
    collectors,
    trapCommunities: Array.isArray(s.trapCommunities) ? s.trapCommunities.filter((c): c is string => typeof c === 'string' && c.length > 0).slice(0, MAX_TRAP_COMMUNITIES) : [],
    trapEvents: s.trapEvents === 'critical' || s.trapEvents === 'warning' || s.trapEvents === 'ok' || s.trapEvents === 'none' ? s.trapEvents : d.trapEvents,
    reverseDns: typeof s.reverseDns === 'boolean' ? s.reverseDns : d.reverseDns,
    topConversations: int(s.topConversations, 100, 100_000, d.topConversations),
    retention: {
      flowsMinuteHours: int(r.flowsMinuteHours, 1, 24 * 14, d.retention.flowsMinuteHours),
      flowsHourlyDays: int(r.flowsHourlyDays, 1, 400, d.retention.flowsHourlyDays),
      trapsDays: int(r.trapsDays, 1, 400, d.retention.trapsDays),
      pathRunsDays: int(r.pathRunsDays, 1, 400, d.retention.pathRunsDays),
    },
  };
}

const cache = new WeakMap<Ctx, NetworkSettings>();

/** Settings with trap communities in clear text (for the collectors). */
export async function loadNetworkSettings(ctx: Ctx): Promise<NetworkSettings> {
  const stored = normalizeNetworkSettings(await getSetting<unknown>(ctx.db, NETWORK_SETTINGS_KEY, null));
  const settings = { ...stored, trapCommunities: stored.trapCommunities.map((c) => openValue(ctx.secret, c)) };
  cache.set(ctx, settings);
  return settings;
}

/** The last loaded settings (defaults before the first load). */
export function cachedNetworkSettings(ctx: Ctx): NetworkSettings {
  return cache.get(ctx) ?? DEFAULT_NETWORK_SETTINGS;
}

export type NetworkSettingsPatch = Partial<Omit<NetworkSettings, 'collectors' | 'retention'>> & {
  collectors?: Partial<Record<CollectorKind, Partial<CollectorSettings>>>;
  retention?: Partial<NetworkSettings['retention']>;
};

/**
 * Applies a patch. Trap communities equal to the mask keep the stored value at the same position,
 * so a client can send back the list it was given; an empty string drops the one at its position.
 */
export async function updateNetworkSettings(ctx: Ctx, patch: NetworkSettingsPatch): Promise<NetworkSettings> {
  const current = await loadNetworkSettings(ctx);
  const collectors = { ...current.collectors };
  for (const kind of COLLECTOR_KINDS) {
    const p = patch.collectors?.[kind];
    if (p) collectors[kind] = { ...collectors[kind], ...p };
  }
  let communities = current.trapCommunities;
  if (patch.trapCommunities) {
    communities = patch.trapCommunities
      .map((c, i) => (c === SECRET_MASK ? current.trapCommunities[i] : c.trim()))
      .filter((c): c is string => !!c);
    communities = [...new Set(communities)];
    if (communities.length > MAX_TRAP_COMMUNITIES) throw badRequest(`At most ${MAX_TRAP_COMMUNITIES} trap communities`);
  }
  const next = normalizeNetworkSettings({
    ...current,
    ...patch,
    collectors,
    retention: { ...current.retention, ...patch.retention },
    trapCommunities: communities,
  });
  await setSetting(ctx.db, NETWORK_SETTINGS_KEY, { ...next, trapCommunities: next.trapCommunities.map((c) => sealValue(ctx.secret, c)) });
  cache.set(ctx, next);
  return next;
}

export function networkSettingsView(settings: NetworkSettings, env: NetworkEnv = networkEnv()): NetworkSettingsView {
  return {
    settings: { ...settings, trapCommunities: settings.trapCommunities.map(() => SECRET_MASK) },
    envOverrides: env.collectors,
    listenHostOverride: env.listenHost,
  };
}
