// Detection: which technologies are sending data. The leader runs this every minute (and on
// demand from the Refresh button); results are stored in pack_state, so page views never scan
// telemetry. "Detected" means a pack's data arrived in the last 24 hours through any signal:
// metrics (by name, in whichever naming scheme), logs (by source), traces (database and messaging
// systems seen on client spans, SDK languages, service names) or hosts (platform, agent).
import { sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { packState } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { PACK_DETECTION_WINDOW_MS, type NamingScheme, type PackDetection, type PackSignal } from '../../shared/packs';
import { metricIn, packSchemes, type PackDef } from './model';
import { listPacks } from './registry';

/** Stored in pack_state.detection. */
export type StoredDetection = Omit<PackDetection, 'checkedAt'>;

const LIST_CAP = 50;
const METRIC_CAP = 200;
/** Each incremental log scan reads at most this many rows (newest first). */
const LOG_SCAN_ROWS = 50_000;

const toMs = (v: unknown): number => (v instanceof Date ? v.getTime() : typeof v === 'string' || typeof v === 'number' ? new Date(v).getTime() : NaN);
const iso = (ms: number) => new Date(ms).toISOString();

// ---------------------------------------------------------------- telemetry snapshot

interface LogSourceSeen {
  lastSeen: number;
  count: number;
  hosts: Map<string, number>;
  services: Map<string, number>;
  envs: Map<string, number>;
}

/** Log sources accumulate across incremental scans (logs have no source index). */
interface LogState {
  scannedTo: number;
  sources: Map<string, LogSourceSeen>;
}
const logStates = new WeakMap<Ctx, LogState>();

export interface Snapshot {
  now: number;
  metrics: Map<string, number>;
  logs: Map<string, LogSourceSeen>;
  deps: Array<{ callee: string; type: string; caller: string; env: string; seen: number }>;
  services: Array<{ service: string; env: string; language: string | null; seen: number }>;
  hosts: Array<{ name: string; sources: string[]; platform: string | null; seen: number }>;
  cloud: Array<{ id: string; name: string; provider: string }>;
}

const bump = (m: Map<string, number>, k: string | null | undefined, at: number) => {
  if (!k) return;
  const prev = m.get(k);
  if (prev === undefined || prev < at) m.set(k, at);
};

async function scanLogs(ctx: Ctx, now: number): Promise<Map<string, LogSourceSeen>> {
  const windowStart = now - PACK_DETECTION_WINDOW_MS;
  let st = logStates.get(ctx);
  if (!st) logStates.set(ctx, (st = { scannedTo: windowStart, sources: new Map() }));
  // Overlap by a minute: late-arriving logs carry older timestamps.
  const from = Math.max(windowStart, st.scannedTo - 60_000);
  const res = await ctx.db.execute(sql`
    select source, host, service, env, max(ts) as seen, count(*)::int as n
    from (select source, host, service, env, ts from logs where ts > ${new Date(from)} and source is not null order by ts desc limit ${LOG_SCAN_ROWS}) t
    group by source, host, service, env
    limit 5000`);
  for (const r of rows<{ source: string; host: string | null; service: string | null; env: string | null; seen: unknown; n: number }>(res)) {
    const key = r.source.toLowerCase();
    const at = toMs(r.seen);
    let s = st.sources.get(key);
    if (!s) st.sources.set(key, (s = { lastSeen: at, count: 0, hosts: new Map(), services: new Map(), envs: new Map() }));
    s.lastSeen = Math.max(s.lastSeen, at);
    s.count += Number(r.n) || 0;
    bump(s.hosts, r.host, at);
    bump(s.services, r.service, at);
    bump(s.envs, r.env, at);
  }
  st.scannedTo = now;
  for (const [k, s] of st.sources) {
    if (s.lastSeen < windowStart) st.sources.delete(k);
    else for (const m of [s.hosts, s.services, s.envs]) for (const [v, at] of m) if (at < windowStart) m.delete(v);
  }
  return st.sources;
}

/** Forgets the accumulated log scan (tests seed old logs and expect a fresh look). */
export function resetLogScan(ctx: Ctx): void {
  logStates.delete(ctx);
}

export async function takeSnapshot(ctx: Ctx, now = Date.now()): Promise<Snapshot> {
  const since = new Date(now - PACK_DETECTION_WINDOW_MS);
  const [metricRes, deps, services, hosts, cloud] = await Promise.all([
    ctx.db.execute(sql`select name, max(last_seen_at) as seen from metric_series where last_seen_at > ${since} group by name limit 20000`),
    ctx.db.execute(sql`
      select callee, callee_type, caller, env, max(ts) as seen from apm_deps
      where res = 60 and ts > ${since} and kind = 'peer' and callee_type in ('db', 'cache', 'queue')
      group by callee, callee_type, caller, env limit 5000`),
    ctx.db.execute(sql`select service, env, language, last_seen_at as seen from apm_services where last_seen_at > ${since} limit 5000`),
    ctx.db.execute(sql`select name, sources, meta->>'platform' as platform, last_seen_at as seen from hosts where last_seen_at > ${since} limit 10000`),
    ctx.db.execute(sql`select id, name, provider from cloud_accounts where enabled`),
  ]);
  const metrics = new Map<string, number>();
  for (const r of rows<{ name: string; seen: unknown }>(metricRes)) metrics.set(r.name, toMs(r.seen));
  return {
    now,
    metrics,
    logs: await scanLogs(ctx, now),
    deps: rows<{ callee: string; callee_type: string; caller: string; env: string; seen: unknown }>(deps).map((r) => ({
      callee: r.callee,
      type: r.callee_type,
      caller: r.caller,
      env: r.env,
      seen: toMs(r.seen),
    })),
    services: rows<{ service: string; env: string; language: string | null; seen: unknown }>(services).map((r) => ({ ...r, seen: toMs(r.seen) })),
    hosts: rows<{ name: string; sources: string[] | string | null; platform: string | null; seen: unknown }>(hosts).map((r) => ({
      name: r.name,
      sources: Array.isArray(r.sources) ? r.sources : typeof r.sources === 'string' ? r.sources.replace(/^\{|\}$/g, '').split(',').filter(Boolean) : [],
      platform: r.platform,
      seen: toMs(r.seen),
    })),
    cloud: rows<{ id: string; name: string; provider: string }>(cloud),
  };
}

// ---------------------------------------------------------------- matching

const platformOf = (p: string | null) => (p === 'win32' ? 'windows' : p?.toLowerCase() ?? null);
const lower = (list: string[] | undefined) => new Set((list ?? []).map((s) => s.toLowerCase()));

/** Metric names a pack recognises, per scheme. */
export function packMetricNames(def: PackDef): Map<NamingScheme, Set<string>> {
  const out = new Map<NamingScheme, Set<string>>();
  for (const scheme of packSchemes(def)) {
    const names = new Set<string>();
    if (def.detection.byMetricNames !== false) for (const m of def.metrics) {
      if (m.shared) continue;
      const n = metricIn(def, m, scheme);
      if (n) names.add(n.name);
    }
    out.set(scheme, names);
  }
  return out;
}

interface Match {
  detection: StoredDetection;
  /** Metric names matched in the chosen scheme (for the host / env follow-up query). */
  metricNames: string[];
}

/** Matches one pack against a snapshot (pure; exported for tests). */
export function matchPack(def: PackDef, snap: Snapshot): Match {
  const signals = new Set<PackSignal>();
  const hostNames = new Map<string, number>();
  const serviceNames = new Map<string, number>();
  const envs = new Map<string, number>();
  let lastSeen = 0;
  const seen = (at: number) => {
    if (at > lastSeen) lastSeen = at;
  };

  // Metrics: exact names per scheme, then prefixes. The scheme with the most exact matches wins (a prefix such as
  // "mysql." fits the OpenTelemetry names as well as the Datadog ones), then the most matches, then the canonical one.
  const names = packMetricNames(def);
  const schemeCounts: Partial<Record<NamingScheme, number>> = {};
  const matchedByScheme = new Map<NamingScheme, Set<string>>();
  const exactCounts = new Map<NamingScheme, number>();
  for (const scheme of packSchemes(def)) {
    const matched = new Set<string>();
    for (const n of names.get(scheme) ?? []) if (snap.metrics.has(n)) matched.add(n);
    exactCounts.set(scheme, matched.size);
    const prefixes = def.detection.metricPrefixes?.[scheme] ?? [];
    if (prefixes.length) for (const n of snap.metrics.keys()) if (!matched.has(n) && prefixes.some((p) => n.startsWith(p))) matched.add(n);
    if (matched.size) {
      schemeCounts[scheme] = matched.size;
      matchedByScheme.set(scheme, matched);
    }
  }
  const rank = (s: NamingScheme) => [exactCounts.get(s) ?? 0, matchedByScheme.get(s)?.size ?? 0, s === def.canonical ? 1 : 0];
  const better = (a: number[], b: number[]) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
    return false;
  };
  let scheme: NamingScheme | null = null;
  for (const s of matchedByScheme.keys()) if (!scheme || better(rank(s), rank(scheme))) scheme = s;
  const metricNames = scheme ? [...matchedByScheme.get(scheme)!] : [];
  const allMatched = new Map<string, number>();
  for (const set of matchedByScheme.values()) for (const n of set) allMatched.set(n, snap.metrics.get(n)!);
  if (allMatched.size) {
    signals.add('metrics');
    for (const at of allMatched.values()) seen(at);
  }
  const metrics = [...allMatched]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, METRIC_CAP)
    .map(([name, at]) => ({ name, lastSeenAt: iso(at) }));

  // Logs by source.
  const logSources: StoredDetection['logSources'] = [];
  const wanted = lower([...(def.detection.logSources ?? []), ...def.logs.map((l) => l.source)]);
  for (const src of wanted) {
    const s = snap.logs.get(src);
    if (!s) continue;
    logSources.push({ source: src, lastSeenAt: iso(s.lastSeen), count: s.count });
    seen(s.lastSeen);
    for (const [h, at] of s.hosts) bump(hostNames, h, at);
    for (const [v, at] of s.services) bump(serviceNames, v, at);
    for (const [v, at] of s.envs) bump(envs, v, at);
  }
  if (logSources.length) signals.add('logs');

  // Traces: dependencies by db / messaging system, SDK languages, span service names.
  const spans = new Map<string, number>();
  const dbSystems = lower(def.detection.dbSystems);
  const msgSystems = lower(def.detection.messagingSystems);
  if (dbSystems.size || msgSystems.size) {
    for (const d of snap.deps) {
      const system = d.callee.split(':')[0]!.toLowerCase();
      const hit = d.type === 'queue' ? msgSystems.has(system) : dbSystems.has(system);
      if (!hit) continue;
      bump(spans, d.callee, d.seen);
      bump(serviceNames, d.caller, d.seen);
      if (d.env) bump(envs, d.env, d.seen);
      seen(d.seen);
    }
  }
  const languages = lower(def.detection.languages);
  const svcNames = lower(def.detection.services);
  if (languages.size || svcNames.size) {
    for (const s of snap.services) {
      const byLang = s.language !== null && languages.has(s.language.toLowerCase());
      const byName = svcNames.has(s.service.toLowerCase());
      if (!byLang && !byName) continue;
      bump(spans, byLang ? `${s.service} (${s.language})` : s.service, s.seen);
      bump(serviceNames, s.service, s.seen);
      if (s.env) bump(envs, s.env, s.seen);
      seen(s.seen);
    }
  }
  if (spans.size) signals.add('traces');

  // Hosts by platform or reporting agent.
  const platforms = lower(def.detection.hostPlatforms);
  const hostSources = lower(def.detection.hostSources);
  if (platforms.size || hostSources.size) {
    let any = false;
    for (const h of snap.hosts) {
      const p = platformOf(h.platform);
      if ((p && platforms.has(p)) || h.sources.some((s) => hostSources.has(s.toLowerCase()))) {
        any = true;
        bump(hostNames, h.name, h.seen);
        seen(h.seen);
      }
    }
    if (any) signals.add('hosts');
  }

  // Cloud accounts are context, not data: they never make a pack "detected" on their own.
  const cloudAccounts = def.detection.cloud ? snap.cloud.filter((c) => c.provider === def.detection.cloud) : [];
  const detected = signals.size > 0;
  if (cloudAccounts.length) signals.add('cloud');

  const top = (m: Map<string, number>) =>
    [...m]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, LIST_CAP)
      .map(([k]) => k);
  return {
    metricNames,
    detection: {
      detected,
      scheme,
      signals: [...signals],
      lastSeenAt: lastSeen ? iso(lastSeen) : null,
      hosts: hostNames.size,
      services: serviceNames.size,
      schemeCounts,
      metrics,
      hostNames: top(hostNames),
      serviceNames: top(serviceNames),
      envs: top(envs),
      logSources,
      spans: [...spans]
        .sort((a, b) => b[1] - a[1])
        .slice(0, LIST_CAP)
        .map(([name, at]) => ({ name, lastSeenAt: iso(at) })),
      cloudAccounts: cloudAccounts.map((c) => ({ id: c.id, name: c.name, provider: c.provider })),
    },
  };
}

/** Hosts, services and envs of the series behind a pack's matched metrics. */
async function enrichFromSeries(ctx: Ctx, names: string[], since: Date, d: StoredDetection): Promise<void> {
  if (!names.length) return;
  const res = await ctx.db.execute(sql`
    select coalesce(host, tags->>'host', tags->>'instance') as host, tags->>'env' as env, tags->>'service' as service, max(last_seen_at) as seen
    from metric_series where name in (${sql.join(
      names.slice(0, 400).map((n) => sql`${n}`),
      sql`, `,
    )}) and last_seen_at > ${since}
    group by 1, 2, 3 order by 4 desc limit 500`);
  const hosts = new Set(d.hostNames);
  const services = new Set(d.serviceNames);
  const envs = new Set(d.envs);
  for (const r of rows<{ host: string | null; env: string | null; service: string | null }>(res)) {
    if (r.host && hosts.size < LIST_CAP) hosts.add(r.host);
    if (r.service && services.size < LIST_CAP) services.add(r.service);
    if (r.env && envs.size < LIST_CAP) envs.add(r.env);
  }
  d.hostNames = [...hosts];
  d.serviceNames = [...services];
  d.envs = [...envs];
  d.hosts = Math.max(d.hosts, hosts.size);
  d.services = Math.max(d.services, services.size);
}

// ---------------------------------------------------------------- the run

const inflight = new WeakMap<Ctx, Promise<number>>();

/** Runs detection for every pack and stores the results; concurrent callers share one run. Returns the number of packs detected. */
export function runDetection(ctx: Ctx): Promise<number> {
  const running = inflight.get(ctx);
  if (running) return running;
  const p = detectAll(ctx).finally(() => inflight.delete(ctx));
  inflight.set(ctx, p);
  return p;
}

async function detectAll(ctx: Ctx): Promise<number> {
  const snap = await takeSnapshot(ctx);
  const since = new Date(snap.now - PACK_DETECTION_WINDOW_MS);
  const packs = (await listPacks(ctx)).filter((p) => p.def.kind === 'pack');
  const checkedAt = new Date(snap.now);
  const values: Array<typeof packState.$inferInsert> = [];
  let detected = 0;
  for (const { def } of packs) {
    const m = matchPack(def, snap);
    if (m.detection.detected) {
      detected++;
      try {
        await enrichFromSeries(ctx, m.metricNames, since, m.detection);
      } catch (e) {
        ctx.log.warn(`Pack detection: ${def.id}: ${errorMessage(e)}`);
      }
    }
    values.push({
      packId: def.id,
      detection: m.detection.detected || m.detection.cloudAccounts.length ? (m.detection as unknown as Record<string, unknown>) : null,
      lastSeenAt: m.detection.lastSeenAt ? new Date(m.detection.lastSeenAt) : null,
      checkedAt,
      updatedAt: checkedAt,
    });
  }
  if (values.length) {
    await ctx.db
      .insert(packState)
      .values(values)
      .onConflictDoUpdate({
        target: packState.packId,
        set: {
          detection: sql`excluded.detection`,
          // Keep the newest sighting: detection only looks back 24 hours, health remembers longer.
          lastSeenAt: sql`greatest(${packState.lastSeenAt}, excluded.last_seen_at)`,
          checkedAt: sql`excluded.checked_at`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  }
  return detected;
}
