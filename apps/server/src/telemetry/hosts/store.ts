// The host inventory: hosts reported by agents (the Opsvorn agent in runners, the server's own
// collector, other teams' intake paths) or discovered from metric series, with the latest metric
// values for the host list and host map.
import { eq, sql, type SQL } from 'drizzle-orm';
import { hosts, locations, monitorLocationState, monitors } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import {
  AGENT_SOURCES,
  EMPTY_SNAPSHOT,
  HOST_DOWN_MS,
  HOST_FILLS,
  MAX_HOST_NAME,
  compileHostFilter,
  fillValue,
  hostStatus,
  hostStatusRank,
  platformLabel,
  type HostDetailResponse,
  type HostFill,
  type HostListResponse,
  type HostLocationInfo,
  type HostMapGroup,
  type HostMapResponse,
  type HostMeta,
  type HostMetricsSnapshot,
  type HostReport,
  type HostRow,
  type HostSort,
  type HostStatus,
  type HostStatusCounts,
  type HostSummaryResponse,
  type HostTagsResponse,
} from '../../shared/infrastructure';
import type { MetricQueryResult } from '../../shared/metrics';
import { formatTagValue } from '../../shared/metrics-query';
import { queryMetricSeries } from '../metrics/query';

export type HostsDb = Pick<Ctx, 'db'>;
type HostRecord = typeof hosts.$inferSelect;

/** Muted "until unmuted" is stored as this far-future timestamp. */
const MUTED_FOREVER = new Date('9999-12-31T00:00:00.000Z');
const MAX_TAGS = 50;
const MAX_IPS = 16;
const RECORD_CHUNK = 500;

async function exec<T>(ctx: HostsDb, statement: SQL): Promise<T[]> {
  const res = (await ctx.db.execute(statement)) as unknown as { rows?: T[] };
  return res.rows ?? [];
}

const toDate = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));

// ---------------------------------------------------------------- recording

/** Trimmed host name, or null when empty or longer than 255 characters. */
export function cleanHostName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  return name && name.length <= MAX_HOST_NAME && !/[\u0000-\u001f]/.test(name) ? name : null;
}

function cleanTags(raw: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  let n = 0;
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key || key.length > 100 || key === 'host' || (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')) continue;
    out[key] = String(v).slice(0, 200);
    if (++n >= MAX_TAGS) break;
  }
  return out;
}

const str = (v: unknown, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const posNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Keeps the known meta fields with sane values (unknown or empty fields are dropped). */
export function cleanMeta(raw: HostMeta | undefined): HostMeta {
  if (!raw || typeof raw !== 'object') return {};
  const meta: HostMeta = {
    os: str(raw.os),
    platform: str(raw.platform, 40),
    arch: str(raw.arch, 40),
    kernel: str(raw.kernel),
    cpuCores: posNum(raw.cpuCores),
    cpuModel: str(raw.cpuModel),
    memoryTotalBytes: posNum(raw.memoryTotalBytes),
    bootTime: str(raw.bootTime, 40) && !Number.isNaN(Date.parse(raw.bootTime!)) ? new Date(raw.bootTime!).toISOString() : undefined,
    ips: Array.isArray(raw.ips) ? raw.ips.filter((ip): ip is string => typeof ip === 'string' && ip.length <= 64).slice(0, MAX_IPS) : undefined,
    agentVersion: str(raw.agentVersion, 60),
    locationId: str(raw.locationId, 100),
  };
  if (raw.cloud && typeof raw.cloud === 'object') {
    const cloud = { provider: str(raw.cloud.provider, 60), region: str(raw.cloud.region, 60), instanceType: str(raw.cloud.instanceType, 60) };
    if (cloud.provider || cloud.region || cloud.instanceType) meta.cloud = cloud;
  }
  for (const k of Object.keys(meta) as Array<keyof HostMeta>) if (meta[k] === undefined) delete meta[k];
  return meta;
}

interface PendingHost {
  name: string;
  tags: Record<string, string>;
  meta: HostMeta;
  sources: Set<string>;
  seen: number;
  report: number | null;
}

/**
 * Records sightings of hosts: creates unknown hosts, merges tags and meta (new values win per key),
 * unions sources and moves lastSeenAt (and lastReportAt for agent reports) forward. Invalid names
 * are skipped. Returns the number of hosts written.
 */
export async function recordHosts(ctx: HostsDb, reports: HostReport[], now = Date.now()): Promise<number> {
  const merged = new Map<string, PendingHost>();
  for (const r of reports) {
    const name = cleanHostName(r?.name);
    const source = typeof r?.source === 'string' ? r.source.trim().slice(0, 40) : '';
    if (!name || !source) continue;
    const seen = Math.min(now, typeof r.seenAt === 'number' && Number.isFinite(r.seenAt) ? r.seenAt : now);
    const agent = r.agent ?? AGENT_SOURCES.has(source);
    const prev = merged.get(name);
    if (!prev) {
      merged.set(name, { name, tags: cleanTags(r.tags), meta: cleanMeta(r.meta), sources: new Set([source]), seen, report: agent ? seen : null });
      continue;
    }
    Object.assign(prev.tags, cleanTags(r.tags));
    Object.assign(prev.meta, cleanMeta(r.meta));
    prev.sources.add(source);
    prev.seen = Math.max(prev.seen, seen);
    if (agent) prev.report = Math.max(prev.report ?? 0, seen);
  }
  const all = [...merged.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  for (let i = 0; i < all.length; i += RECORD_CHUNK) {
    const json = JSON.stringify(
      all.slice(i, i + RECORD_CHUNK).map((h) => ({
        name: h.name,
        tags: h.tags,
        meta: h.meta,
        sources: [...h.sources].sort(),
        seen: new Date(h.seen).toISOString(),
        report: h.report === null ? null : new Date(h.report).toISOString(),
      })),
    );
    await ctx.db.execute(sql`
      insert into hosts (name, tags, meta, sources, first_seen_at, last_seen_at, last_report_at)
      select r.name, r.tags, r.meta, array(select jsonb_array_elements_text(r.sources)), r.seen, r.seen, r.report
      from jsonb_to_recordset(${json}::jsonb) as r(name text, tags jsonb, meta jsonb, sources jsonb, seen timestamptz, report timestamptz)
      on conflict (name) do update set
        tags = hosts.tags || excluded.tags,
        meta = hosts.meta || excluded.meta,
        sources = array(select distinct s from unnest(hosts.sources || excluded.sources) as s order by s),
        first_seen_at = least(hosts.first_seen_at, excluded.first_seen_at),
        last_seen_at = greatest(hosts.last_seen_at, excluded.last_seen_at),
        last_report_at = greatest(hosts.last_report_at, excluded.last_report_at)`);
  }
  return all.length;
}

/** Metric series refresh their last_seen_at at most every 5 minutes; younger counts as "now". */
const SERIES_FRESH_MS = 6 * 60_000;
/** Series seen within this window are scanned by discovery. */
const DISCOVERY_WINDOW_MS = 15 * 60_000;
/** Hosts whose own agent reported within this window are left to the agent. */
const AGENT_QUIET_MS = 15 * 60_000;
const MAX_DISCOVERED = 20_000;

/**
 * Series that name something being watched in `host`, not a machine that reports to us: TLS
 * endpoints, third-party hosts loaded by browsers, and databases monitored over a connection.
 */
const TARGET_SERIES = sql`(name like 'certs.%' or name like 'rum.%' or (name like 'postgresql.%' and host in (select host from dbm_instances)))`;

/**
 * Adds the hosts that send metrics (any series with a host tag, except `TARGET_SERIES`) to the
 * inventory, with the tags common to all their recent series. Hosts with a recently reporting agent
 * are left alone.
 */
export async function discoverHosts(ctx: HostsDb, now = Date.now()): Promise<number> {
  const found = await exec<{ name: string; seen: unknown; tags: Record<string, string> | null }>(
    ctx,
    sql`
      with s as (
        select host as name, tags, last_seen_at from metric_series
        where host is not null and host <> '' and last_seen_at > ${new Date(now - DISCOVERY_WINDOW_MS).toISOString()}::timestamptz
          and not ${TARGET_SERIES}
      ), totals as (
        select name, count(*) as n, max(last_seen_at) as seen from s group by name
      ), pairs as (
        select s.name, t.key, t.value, count(*) as c
        from s cross join lateral jsonb_each_text(s.tags) as t(key, value)
        where t.key <> 'host'
        group by s.name, t.key, t.value
      )
      select totals.name, totals.seen, jsonb_object_agg(p.key, p.value) filter (where p.key is not null) as tags
      from totals left join pairs p on p.name = totals.name and p.c = totals.n
      group by totals.name, totals.seen
      order by totals.name
      limit ${MAX_DISCOVERED}`,
  );
  const rows = found
    .map((r) => {
      const name = cleanHostName(r.name);
      const seenAt = toDate(r.seen)?.getTime() ?? now;
      return name ? { name, tags: cleanTags(r.tags ?? {}), seen: new Date(now - seenAt < SERIES_FRESH_MS ? now : seenAt).toISOString() } : null;
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);
  const quietSince = new Date(now - AGENT_QUIET_MS).toISOString();
  for (let i = 0; i < rows.length; i += RECORD_CHUNK) {
    const json = JSON.stringify(rows.slice(i, i + RECORD_CHUNK));
    await ctx.db.execute(sql`
      insert into hosts (name, tags, sources, first_seen_at, last_seen_at)
      select r.name, r.tags, array['metrics'], r.seen, r.seen
      from jsonb_to_recordset(${json}::jsonb) as r(name text, tags jsonb, seen timestamptz)
      on conflict (name) do update set
        tags = excluded.tags || hosts.tags,
        sources = case when 'metrics' = any(hosts.sources) then hosts.sources else array(select distinct s from unnest(hosts.sources || array['metrics']) as s order by s) end,
        last_seen_at = greatest(hosts.last_seen_at, excluded.last_seen_at)
      where hosts.last_report_at is null or hosts.last_report_at < ${quietSince}::timestamptz`);
  }
  return rows.length;
}

/**
 * Removes hosts not seen for `days` days, and entries discovered from metrics when every series
 * naming them describes a watched target.
 */
export async function pruneHosts(ctx: HostsDb, days: number, now = Date.now()): Promise<number> {
  const cutoff = new Date(now - days * 86_400_000).toISOString();
  const gone = await exec<{ name: string }>(
    ctx,
    sql`delete from hosts where last_seen_at < ${cutoff}::timestamptz
        or (sources = array['metrics'] and name in (select host from metric_series where host is not null group by host having bool_and${TARGET_SERIES}))
        returning name`,
  );
  return gone.length;
}

// ---------------------------------------------------------------- muting

export function isHostMuted(host: { mutedUntil: Date | string | null }, now = Date.now()): boolean {
  const until = toDate(host.mutedUntil);
  return !!until && until.getTime() > now;
}

/** Names of the hosts muted right now (for suppressing host-scoped notifications). */
export async function mutedHosts(ctx: HostsDb, now = Date.now()): Promise<Set<string>> {
  const found = await exec<{ name: string }>(ctx, sql`select name from hosts where muted_until > ${new Date(now).toISOString()}::timestamptz`);
  return new Set(found.map((r) => r.name));
}

/** Mutes a host for `minutes`, or until unmuted. Returns false for unknown hosts. */
export async function muteHost(ctx: HostsDb, name: string, opts: { minutes?: number | null; reason?: string | null }, now = Date.now()): Promise<boolean> {
  const until = opts.minutes ? new Date(now + opts.minutes * 60_000) : MUTED_FOREVER;
  const updated = await ctx.db
    .update(hosts)
    .set({ mutedUntil: until, mutedReason: opts.reason?.trim() || null })
    .where(eq(hosts.name, name))
    .returning({ name: hosts.name });
  return updated.length > 0;
}

export async function unmuteHost(ctx: HostsDb, name: string): Promise<boolean> {
  const updated = await ctx.db.update(hosts).set({ mutedUntil: null, mutedReason: null }).where(eq(hosts.name, name)).returning({ name: hosts.name });
  return updated.length > 0;
}

export async function deleteHost(ctx: HostsDb, name: string): Promise<boolean> {
  const deleted = await ctx.db.delete(hosts).where(eq(hosts.name, name)).returning({ name: hosts.name });
  return deleted.length > 0;
}

// ---------------------------------------------------------------- latest metric values

type SnapshotPart = 'idle' | 'user' | 'system' | 'usable' | 'load' | 'loadNorm' | 'disk' | 'netIn' | 'netOut' | 'cloudCpu';

const SNAPSHOT_QUERIES: Array<[SnapshotPart, string]> = [
  ['idle', 'avg:system.cpu.idle'],
  ['user', 'avg:system.cpu.user'],
  ['system', 'avg:system.cpu.system'],
  ['usable', 'avg:system.mem.pct_usable'],
  ['load', 'avg:system.load.1'],
  ['loadNorm', 'avg:system.load.norm.1'],
  ['disk', 'max:system.disk.in_use'],
  ['netIn', 'sum:system.net.bytes_rcvd'],
  ['netOut', 'sum:system.net.bytes_sent'],
];

/**
 * Agentless cloud VMs (found by the AWS, Azure and Google Cloud integrations) send no system.*
 * metrics; their provider's CPU utilization stands in, as a percentage (`scale` converts fractions).
 */
const CLOUD_CPU_QUERIES: Array<{ metric: string; scale: number }> = [
  { metric: 'avg:aws.ec2.cpuutilization', scale: 1 },
  { metric: 'avg:azure.vm.percentage_cpu', scale: 1 },
  { metric: 'avg:gcp.gce.instance.cpu.utilization', scale: 100 },
];
const CLOUD_SOURCES = new Set(['aws', 'azure', 'gcp']);
/** Cloud metrics arrive minutes late and CloudWatch's basic monitoring has 5-minute periods. */
const CLOUD_WINDOW_MS = 30 * 60_000;

const SNAPSHOT_WINDOW_MS = 10 * 60_000;
const SNAPSHOT_STEP_MS = 60_000;
const SNAPSHOT_TTL_MS = 10_000;
const MAX_SERIES = 500;
const FILTER_BUDGET = 3500;
const FILTER_HOSTS = 300;
const MAX_FOLLOW_UPS = 10;

interface SnapshotCache {
  at: number;
  value: Promise<Map<string, HostMetricsSnapshot>>;
}
const snapshotCaches = new WeakMap<object, SnapshotCache>();

/** Forgets cached metric values (tests). */
export function resetHostCaches(ctx: HostsDb) {
  snapshotCaches.delete(ctx.db);
}

async function latestByHost(ctx: HostsDb, metric: string, wanted: string[], from: number, to: number, scope: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const take = (res: MetricQueryResult) => {
    for (const s of res.series) {
      const host = s.group.host;
      if (host !== undefined && s.stats.last !== null && Number.isFinite(s.stats.last)) out.set(host, s.stats.last);
    }
    return res.series.length;
  };
  const run = (filter: string) => queryMetricSeries(ctx, { query: `${metric}{${filter}} by {host}`, from, to, step: SNAPSHOT_STEP_MS, maxSeries: MAX_SERIES });
  if (take(await run(scope)) < MAX_SERIES) return out;
  // Truncated to the largest series: ask again for the hosts that are missing, in batches.
  let batch: string[] = [];
  let length = 0;
  let rounds = 0;
  for (const host of wanted) {
    if (out.has(host)) continue;
    const v = formatTagValue(host);
    batch.push(v);
    length += v.length + 2;
    if (length >= FILTER_BUDGET || batch.length >= FILTER_HOSTS) {
      take(await run(`host IN (${batch.join(', ')})`));
      batch = [];
      length = 0;
      if (++rounds >= MAX_FOLLOW_UPS) return out;
    }
  }
  if (batch.length) take(await run(`host IN (${batch.join(', ')})`));
  return out;
}

/** Latest provider CPU percentage of the cloud hosts in `wanted`. */
async function cloudCpuByHost(ctx: HostsDb, wanted: string[], now: number, scope: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!wanted.length) return out;
  const found = await Promise.all(
    CLOUD_CPU_QUERIES.map(({ metric }) => latestByHost(ctx, metric, wanted, now - CLOUD_WINDOW_MS, now, scope).catch(() => new Map<string, number>())),
  );
  found.forEach((values, i) => {
    for (const [host, v] of values) if (!out.has(host)) out.set(host, v * CLOUD_CPU_QUERIES[i]!.scale);
  });
  return out;
}

async function computeSnapshot(ctx: HostsDb, wanted: string[], now: number, scope = '*', cloud: string[] = []): Promise<Map<string, HostMetricsSnapshot>> {
  const from = now - SNAPSHOT_WINDOW_MS;
  const parts = await Promise.all([
    ...SNAPSHOT_QUERIES.map(async ([part, metric]) => {
      try {
        return [part, await latestByHost(ctx, metric, wanted, from, now, scope)] as const;
      } catch {
        return [part, new Map<string, number>()] as const;
      }
    }),
    cloudCpuByHost(ctx, cloud, now, scope).then((m) => ['cloudCpu', m] as const),
  ]);
  const byPart = Object.fromEntries(parts) as Record<SnapshotPart, Map<string, number>>;
  const names = new Set<string>();
  for (const m of Object.values(byPart)) for (const h of m.keys()) names.add(h);
  const out = new Map<string, HostMetricsSnapshot>();
  const clampPct = (v: number) => Math.min(100, Math.max(0, v));
  for (const h of names) {
    const get = (p: SnapshotPart) => byPart[p].get(h) ?? null;
    const idle = get('idle');
    const user = get('user');
    const system = get('system');
    const usable = get('usable');
    const disk = get('disk');
    out.set(h, {
      cpu: idle !== null ? clampPct(100 - idle) : user !== null && system !== null ? clampPct(user + system) : get('cloudCpu') !== null ? clampPct(get('cloudCpu')!) : null,
      mem: usable !== null ? clampPct((1 - usable) * 100) : null,
      load: get('load'),
      loadNorm: get('loadNorm'),
      disk: disk !== null ? clampPct(disk * 100) : null,
      netIn: get('netIn'),
      netOut: get('netOut'),
    });
  }
  return out;
}

/** Latest CPU, memory, load, disk and network values per host (cached for 10 seconds). */
export function hostMetricSnapshot(ctx: HostsDb, records: HostRecord[], now = Date.now()): Promise<Map<string, HostMetricsSnapshot>> {
  const cached = snapshotCaches.get(ctx.db);
  if (cached && now - cached.at < SNAPSHOT_TTL_MS && now >= cached.at) return cached.value;
  // Hosts silent for longer than the window have no recent values; don't look them up one by one.
  const recent = records.filter((r) => now - r.lastSeenAt.getTime() < HOST_DOWN_MS);
  const wanted = recent.map((r) => r.name);
  const cloud = recent.filter(isCloudHost).map((r) => r.name);
  const value = computeSnapshot(ctx, wanted, now, '*', cloud);
  snapshotCaches.set(ctx.db, { at: now, value });
  value.catch(() => snapshotCaches.delete(ctx.db));
  return value;
}

/** Found by a cloud integration (AWS, Azure, Google Cloud). */
const isCloudHost = (r: Pick<HostRecord, 'sources'>) => (r.sources ?? []).some((s) => CLOUD_SOURCES.has(s));

/** Latest values of one host: from the shared snapshot when it is fresh, else queried directly. */
async function oneHostSnapshot(ctx: HostsDb, record: HostRecord, now: number): Promise<HostMetricsSnapshot | undefined> {
  const name = record.name;
  const cached = snapshotCaches.get(ctx.db);
  if (cached && now - cached.at < SNAPSHOT_TTL_MS && now >= cached.at) {
    const found = (await cached.value.catch(() => null))?.get(name);
    if (found) return found;
  }
  return (await computeSnapshot(ctx, [name], now, `host:${formatTagValue(name)}`, isCloudHost(record) ? [name] : [])).get(name);
}

// ---------------------------------------------------------------- reading

function toRow(r: HostRecord, metrics: HostMetricsSnapshot | undefined, now: number): HostRow {
  const muted = isHostMuted(r, now);
  return {
    name: r.name,
    status: hostStatus(r.lastSeenAt, now),
    muted,
    mutedUntil: muted && r.mutedUntil && r.mutedUntil.getTime() < MUTED_FOREVER.getTime() ? r.mutedUntil.toISOString() : null,
    mutedReason: muted ? r.mutedReason : null,
    tags: r.tags ?? {},
    meta: r.meta ?? {},
    sources: [...(r.sources ?? [])],
    firstSeenAt: r.firstSeenAt.toISOString(),
    lastSeenAt: r.lastSeenAt.toISOString(),
    lastReportAt: r.lastReportAt ? r.lastReportAt.toISOString() : null,
    metrics: { ...EMPTY_SNAPSHOT, ...metrics },
  };
}

/** Every host with its latest metric values. */
export async function loadHostRows(ctx: HostsDb, now = Date.now()): Promise<HostRow[]> {
  const records = await ctx.db.select().from(hosts);
  const snapshot = records.length ? await hostMetricSnapshot(ctx, records, now) : new Map<string, HostMetricsSnapshot>();
  return records.map((r) => toRow(r, snapshot.get(r.name), now));
}

export interface HostQuery {
  q?: string;
  status?: HostStatus[];
}

/** Applies the search and the status filter; `counts` ignores the status filter. */
export function filterHosts(rows: HostRow[], query: HostQuery): { hosts: HostRow[]; counts: HostStatusCounts } {
  const match = query.q?.trim() ? compileHostFilter(query.q) : null;
  const searched = match ? rows.filter(match) : rows;
  const counts: HostStatusCounts = { up: 0, stale: 0, down: 0, muted: 0 };
  for (const h of searched) {
    counts[h.status]++;
    if (h.muted) counts.muted++;
  }
  const statuses = query.status?.length ? new Set(query.status) : null;
  return { hosts: statuses ? searched.filter((h) => statuses.has(h.status)) : searched, counts };
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

const SORT_VALUE: Record<HostSort, (h: HostRow) => number | string | null> = {
  name: (h) => h.name,
  status: (h) => hostStatusRank(h.status),
  cpu: (h) => h.metrics.cpu,
  mem: (h) => h.metrics.mem,
  load: (h) => h.metrics.loadNorm ?? h.metrics.load,
  disk: (h) => h.metrics.disk,
  net_in: (h) => h.metrics.netIn,
  net_out: (h) => h.metrics.netOut,
  os: (h) => h.meta.os ?? platformLabel(h.meta.platform) ?? null,
  last_seen: (h) => Date.parse(h.lastSeenAt),
  first_seen: (h) => Date.parse(h.firstSeenAt),
};

/** Text-like sorts default to ascending, measurements and times to descending (largest first). */
export function defaultOrder(sort: HostSort): 'asc' | 'desc' {
  return sort === 'name' || sort === 'os' || sort === 'status' ? 'asc' : 'desc';
}

/** Sorts in place; missing values go last in both directions and ties are broken by name. */
export function sortHosts(rows: HostRow[], sort: HostSort, order: 'asc' | 'desc' = defaultOrder(sort)): HostRow[] {
  const value = SORT_VALUE[sort];
  const dir = order === 'asc' ? 1 : -1;
  return rows.sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    if (va !== vb) {
      if (va === null) return 1;
      if (vb === null) return -1;
      const c = typeof va === 'string' || typeof vb === 'string' ? collator.compare(String(va), String(vb)) : va - vb;
      if (c) return c * dir;
    }
    return collator.compare(a.name, b.name);
  });
}

export interface HostListParams extends HostQuery {
  sort?: HostSort;
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export async function listHosts(ctx: HostsDb, params: HostListParams, now = Date.now()): Promise<HostListResponse> {
  const { hosts: matched, counts } = filterHosts(await loadHostRows(ctx, now), params);
  sortHosts(matched, params.sort ?? 'name', params.order);
  const offset = params.offset ?? 0;
  return { hosts: matched.slice(offset, offset + (params.limit ?? 100)), total: matched.length, counts };
}

const groupKeyString = (key: Record<string, string | null>, group: string[]) => JSON.stringify(group.map((g) => key[g]));

export async function hostMap(ctx: HostsDb, params: HostQuery & { fill?: HostFill; group?: string[] }, now = Date.now()): Promise<HostMapResponse> {
  const fill = params.fill ?? 'cpu';
  const group = params.group ?? [];
  const { hosts: matched, counts } = filterHosts(await loadHostRows(ctx, now), params);
  const groups = new Map<string, HostMapGroup>();
  let min: number | null = null;
  let max: number | null = null;
  for (const h of matched) {
    const value = fillValue(h.metrics, fill);
    if (value !== null) {
      if (min === null || value < min) min = value;
      if (max === null || value > max) max = value;
    }
    const key = Object.fromEntries(group.map((g) => [g, Object.prototype.hasOwnProperty.call(h.tags, g) ? h.tags[g]! : null]));
    const id = groupKeyString(key, group);
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { key, hosts: [] }));
    g.hosts.push({ name: h.name, status: h.status, muted: h.muted, value, tags: h.tags });
  }
  const sorted = [...groups.values()].sort((a, b) => {
    if (b.hosts.length !== a.hosts.length) return b.hosts.length - a.hosts.length;
    for (const g of group) {
      const va = a.key[g] ?? null;
      const vb = b.key[g] ?? null;
      if (va === vb) continue;
      if (va === null) return 1;
      if (vb === null) return -1;
      return collator.compare(va, vb);
    }
    return 0;
  });
  for (const g of sorted) g.hosts.sort((a, b) => collator.compare(a.name, b.name));
  return { fill, unit: HOST_FILLS[fill].unit, min, max, group, total: matched.length, counts, groups: sorted };
}

export async function hostSummary(ctx: HostsDb, now = Date.now()): Promise<HostSummaryResponse> {
  const records = await ctx.db.select().from(hosts);
  const byStatus: Record<HostStatus, number> = { up: 0, stale: 0, down: 0 };
  const byOs = new Map<string, number>();
  const bySource = new Map<string, number>();
  let muted = 0;
  for (const r of records) {
    byStatus[hostStatus(r.lastSeenAt, now)]++;
    if (isHostMuted(r, now)) muted++;
    const os = r.meta?.os ?? platformLabel(r.meta?.platform) ?? 'Unknown';
    byOs.set(os, (byOs.get(os) ?? 0) + 1);
    for (const s of r.sources ?? []) bySource.set(s, (bySource.get(s) ?? 0) + 1);
  }
  const ranked = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]));
  return {
    total: records.length,
    byStatus,
    muted,
    byOs: ranked(byOs).map(([os, count]) => ({ os, count })),
    bySource: ranked(bySource).map(([source, count]) => ({ source, count })),
  };
}

const MAX_TAG_VALUES = 100;

/** Tag keys and values across all hosts, most common first (search autocomplete). */
export async function hostTags(ctx: HostsDb): Promise<HostTagsResponse> {
  const records = await ctx.db.select({ tags: hosts.tags }).from(hosts);
  const keys = new Map<string, { count: number; values: Map<string, number> }>();
  for (const r of records) {
    for (const [k, v] of Object.entries(r.tags ?? {})) {
      let e = keys.get(k);
      if (!e) keys.set(k, (e = { count: 0, values: new Map() }));
      e.count++;
      e.values.set(v, (e.values.get(v) ?? 0) + 1);
    }
  }
  return {
    tags: [...keys]
      .sort((a, b) => b[1].count - a[1].count || collator.compare(a[0], b[0]))
      .map(([key, e]) => ({
        key,
        count: e.count,
        values: [...e.values]
          .sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]))
          .slice(0, MAX_TAG_VALUES)
          .map(([value, count]) => ({ value, count })),
      })),
  };
}

const LOCATION_ONLINE_MS = 60_000;

export async function hostDetail(ctx: HostsDb, name: string, now = Date.now()): Promise<HostDetailResponse | null> {
  const [record] = await ctx.db.select().from(hosts).where(eq(hosts.name, name));
  if (!record) return null;
  const host = toRow(record, await oneHostSnapshot(ctx, record, now), now);
  return { host, location: record.meta?.locationId ? await locationInfo(ctx, record.meta.locationId, now) : null };
}

async function locationInfo(ctx: HostsDb, id: string, now: number): Promise<HostLocationInfo | null> {
  const [loc] = await ctx.db.select().from(locations).where(eq(locations.id, id));
  if (!loc) return null;
  const found = await ctx.db
    .select({
      id: monitors.id,
      name: monitors.name,
      type: monitors.type,
      status: monitors.status,
      enabled: monitors.enabled,
      locationStatus: monitorLocationState.status,
      lastResultAt: monitorLocationState.lastResultAt,
      lastLatencyMs: monitorLocationState.lastLatencyMs,
      lastMessage: monitorLocationState.lastMessage,
    })
    .from(monitors)
    .leftJoin(monitorLocationState, sql`${monitorLocationState.monitorId} = ${monitors.id} and ${monitorLocationState.locationId} = ${id}`)
    .where(sql`${monitors.locations} @> ${JSON.stringify([id])}::jsonb or ${monitorLocationState.locationId} is not null`);
  return {
    id: loc.id,
    name: loc.name,
    region: loc.region,
    online: !!loc.lastSeenAt && now - loc.lastSeenAt.getTime() < LOCATION_ONLINE_MS,
    lastSeenAt: loc.lastSeenAt ? loc.lastSeenAt.toISOString() : null,
    version: loc.version,
    monitors: found
      .map((m) => ({
        id: m.id,
        name: m.name,
        type: m.type,
        status: m.enabled ? m.status : 'paused',
        locationStatus: m.locationStatus ?? null,
        lastResultAt: m.lastResultAt ? m.lastResultAt.toISOString() : null,
        lastLatencyMs: m.lastLatencyMs ?? null,
        lastMessage: m.lastMessage ?? null,
      }))
      .sort((a, b) => collator.compare(a.name, b.name)),
  };
}
