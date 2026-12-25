// Inventory discovery: senders that don't speak OpAMP are found from what they send. SDK-instrumented
// services come from the span and log stream (an ingest tap) and the APM service catalog, Opsvorn
// runners from their locations, and host agents from host reports.
import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { rows } from '../api/helpers';
import { apmServices, fleetAgents, fleetSignalBuckets, hosts, locations } from '../db/schema';
import type { Ctx } from '../engine/context';
import { PUSH_LOCATION } from '../engine/heartbeat';
import { errorMessage } from '../lib/util';
import { platformService } from '../shared/apm';
import type { FleetSignals } from '../shared/fleet';
import { registerIngestTap, type LogTapBatch, type MetricTapBatch, type SpanTapBatch } from '../telemetry/taps';
import { VERSION } from '../version';
import { DATA_SILENT_MS, isConfigurable, recordEvents, type AgentRow, type EventInput } from './store';

export const SIGNAL_BUCKET_MS = 5 * 60_000;
export const SIGNAL_WINDOW_MS = 3600_000;
const BUCKET_RETENTION_MS = 2 * 3600_000;
/** Services and hosts not seen for this long are not (re)discovered. */
const DISCOVERY_WINDOW_MS = 24 * 3600_000;
const MAX_PENDING = 5000;
const MAX_SERVICES = 2000;

/** Inventory key of an SDK-instrumented service in one environment. */
export const sdkKey = (service: string, env: string | null | undefined) => `sdk:${service}|${env ?? ''}`;
export const runnerKey = (locationId: string) => `runner:${locationId}`;
export const shipperKey = (host: string, product: string) => `shipper:${host}|${product}`;

/** Host agents that report themselves (the Opsvorn agent on a runner host is the runner itself). */
const SHIPPER_SOURCES = ['opsvorn-agent', 'datadog-agent'];

const SDK_ATTRIBUTES = [
  'telemetry.sdk.name',
  'telemetry.sdk.language',
  'telemetry.sdk.version',
  'telemetry.distro.name',
  'telemetry.distro.version',
  'telemetry.auto.version',
  'service.version',
  'service.namespace',
  'process.runtime.name',
  'process.runtime.version',
];

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : typeof v === 'number' ? String(v) : null);

/** The SDK-describing resource attributes of a span or log. */
export function sdkAttributes(attrs: Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!attrs) return out;
  for (const k of SDK_ATTRIBUTES) {
    const v = str(attrs[k]);
    if (v) out[k] = v;
  }
  return out;
}

const ATTRIBUTE_TIEBREAK = (a: Record<string, string>) => Boolean(a['telemetry.sdk.name'] || a['telemetry.sdk.language']);

// ------------------------------------------------------------------------------ ingest tap

export interface Sighting {
  service: string;
  env: string;
  host: string | null;
  spans: number;
  logs: number;
  metrics: number;
  /** Epoch ms of the latest data. */
  at: number;
  attributes: Record<string, string>;
}

let tapSeq = 0;

/**
 * Watches the spans, logs and metrics being ingested and remembers which services sent them, with what SDK;
 * `flush` writes the sightings to the inventory and the per-agent signal counts.
 */
export class FleetTap {
  private pending = new Map<string, Sighting>();
  /** SDK keys already in the inventory (logs alone only refresh known ones). */
  private known = new Set<string>();
  private unregister: (() => void) | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly ctx: Ctx) {}

  start(): void {
    this.unregister?.();
    this.unregister = registerIngestTap({
      name: `fleet:${++tapSeq}`,
      db: this.ctx.db,
      spans: (b) => this.onSpans(b),
      logs: (b) => this.onLogs(b),
      metrics: (b) => this.onMetrics(b),
    });
  }

  stop(): void {
    this.unregister?.();
    this.unregister = null;
  }

  get size(): number {
    return this.pending.size;
  }

  private sighting(service: string, env: string | null, now: number): Sighting | null {
    const key = sdkKey(service, env);
    let s = this.pending.get(key);
    if (!s) {
      if (this.pending.size >= MAX_PENDING) return null;
      s = { service: service.slice(0, 200), env: (env ?? '').slice(0, 100), host: null, spans: 0, logs: 0, metrics: 0, at: now, attributes: {} };
      this.pending.set(key, s);
    }
    s.at = Math.max(s.at, now);
    return s;
  }

  onSpans(b: SpanTapBatch, now = Date.now()): void {
    for (const { span } of b.spans) {
      if (!span.service || platformService(span.service)) continue;
      const s = this.sighting(span.service, span.env, now);
      if (!s) continue;
      s.spans += b.weight;
      if (span.host) s.host = span.host.slice(0, 255);
      if (!ATTRIBUTE_TIEBREAK(s.attributes)) Object.assign(s.attributes, sdkAttributes(span.resourceAttributes));
      if (span.language && !s.attributes['telemetry.sdk.language']) s.attributes['telemetry.sdk.language'] = span.language;
      if (span.version) s.attributes['service.version'] = span.version.slice(0, 100);
    }
  }

  onLogs(b: LogTapBatch, now = Date.now()): void {
    for (const l of b.logs) {
      if (!l.service || platformService(l.service)) continue;
      const key = sdkKey(l.service, l.env);
      const attrs = sdkAttributes(l.attributes);
      if (!this.pending.has(key) && !this.known.has(key) && !attrs['telemetry.sdk.name']) continue;
      const s = this.sighting(l.service, l.env, now);
      if (!s) continue;
      s.logs++;
      if (l.host && !s.host) s.host = l.host.slice(0, 255);
      if (!ATTRIBUTE_TIEBREAK(s.attributes)) Object.assign(s.attributes, attrs);
    }
  }

  /** Counts metrics of the services known from their spans or logs. */
  onMetrics(b: MetricTapBatch, now = Date.now()): void {
    for (const m of b.samples) {
      const service = m?.tags?.service;
      if (typeof service !== 'string' || !service || platformService(service)) continue;
      const env = typeof m.tags?.env === 'string' ? m.tags.env : null;
      const key = sdkKey(service, env);
      if (!this.pending.has(key) && !this.known.has(key)) continue;
      const s = this.sighting(service, env, now);
      if (s) s.metrics++;
    }
  }

  /** Writes what was seen since the last flush. */
  flush(now = Date.now()): Promise<void> {
    const batch = [...this.pending.values()];
    this.pending = new Map();
    this.writing = this.writing
      .then(async () => {
        if (batch.length) await recordSightings(this.ctx, batch, now);
        const keys = await this.ctx.db.select({ key: fleetAgents.key, service: fleetAgents.service, env: fleetAgents.env }).from(fleetAgents).where(eq(fleetAgents.kind, 'sdk'));
        this.known = new Set(keys.map((k) => (k.service ? sdkKey(k.service, k.env) : k.key)));
      })
      .catch((err: unknown) => this.ctx.log.warn(`fleet: recording ${batch.length} telemetry senders failed: ${errorMessage(err)}`));
    return this.writing;
  }
}

/** SDKs that speak OpAMP themselves are matched to their service so they aren't listed twice. */
async function opampSdks(ctx: Ctx): Promise<Map<string, AgentRow>> {
  const list = await ctx.db
    .select()
    .from(fleetAgents)
    .where(and(eq(fleetAgents.kind, 'sdk'), eq(fleetAgents.source, 'opamp')));
  return new Map(list.filter((a) => a.service).map((a) => [sdkKey(a.service!, a.env), a]));
}

/**
 * OpAMP agents and SDKs that recently polled their remote configuration report who they are;
 * telemetry from them then only refreshes their data counters.
 */
const describesItself = (row: AgentRow, now: number) => row.source === 'opamp' || (isConfigurable(row) && now - row.lastSeenAt.getTime() < DATA_SILENT_MS);

/** Upserts SDK senders seen in telemetry and adds their span and log counts. */
export async function recordSightings(ctx: Ctx, list: Sighting[], now = Date.now()): Promise<number> {
  if (!list.length) return 0;
  const at = new Date(now);
  const bucket = new Date(Math.floor(now / SIGNAL_BUCKET_MS) * SIGNAL_BUCKET_MS);
  const keys = list.map((s) => sdkKey(s.service, s.env));
  const existing = new Map<string, AgentRow>();
  for (let i = 0; i < keys.length; i += 500) {
    for (const r of await ctx.db
      .select()
      .from(fleetAgents)
      .where(inArray(fleetAgents.key, keys.slice(i, i + 500)))) {
      existing.set(r.key, r);
    }
  }
  const opamp = await opampSdks(ctx);
  const events: EventInput[] = [];
  let created = 0;
  for (const s of list) {
    const key = sdkKey(s.service, s.env);
    const lastDataAt = new Date(s.at);
    const sdkVersion = s.attributes['telemetry.sdk.version'] ?? null;
    const row = opamp.get(key) ?? existing.get(key);
    let bucketKey = key;
    if (row) {
      bucketKey = row.key;
      const patch: Partial<typeof fleetAgents.$inferInsert> = {
        lastDataAt: row.lastDataAt && row.lastDataAt > lastDataAt ? row.lastDataAt : lastDataAt,
        updatedAt: at,
      };
      if (!describesItself(row, now)) {
        if (s.host && s.host !== row.host) patch.host = s.host;
        if (Object.entries(s.attributes).some(([k, v]) => row.attributes[k] !== v)) patch.attributes = { ...row.attributes, ...s.attributes };
        if (sdkVersion && sdkVersion !== row.version) {
          patch.version = sdkVersion;
          if (row.version) {
            events.push({
              agentId: row.id,
              type: 'version_changed',
              message: `${row.name} moved from SDK ${row.version} to ${sdkVersion}`,
              meta: { from: row.version, to: sdkVersion },
              at,
            });
          }
        }
      }
      await ctx.db.update(fleetAgents).set(patch).where(eq(fleetAgents.id, row.id));
    } else {
      const [inserted] = await ctx.db
        .insert(fleetAgents)
        .values({
          key,
          kind: 'sdk',
          source: 'telemetry',
          name: s.service,
          service: s.service,
          env: s.env || null,
          host: s.host,
          version: sdkVersion,
          attributes: s.attributes,
          lastDataAt,
          firstSeenAt: at,
          lastSeenAt: at,
          healthState: 'healthy',
          healthChangedAt: at,
        })
        .onConflictDoUpdate({ target: fleetAgents.key, set: { lastDataAt: sql`greatest(${fleetAgents.lastDataAt}, excluded.last_data_at)`, updatedAt: at } })
        .returning();
      if (inserted && inserted.firstSeenAt.getTime() === at.getTime()) {
        created++;
        events.push({ agentId: inserted.id, type: 'discovered', message: discoveredMessage(s), meta: { key }, at });
      }
    }
    if (s.spans || s.logs || s.metrics) {
      await ctx.db
        .insert(fleetSignalBuckets)
        .values({ key: bucketKey, bucket, spans: Math.round(s.spans), logs: s.logs, metrics: s.metrics })
        .onConflictDoUpdate({
          target: [fleetSignalBuckets.key, fleetSignalBuckets.bucket],
          set: {
            spans: sql`${fleetSignalBuckets.spans} + excluded.spans`,
            logs: sql`${fleetSignalBuckets.logs} + excluded.logs`,
            metrics: sql`${fleetSignalBuckets.metrics} + excluded.metrics`,
          },
        });
    }
  }
  await recordEvents(ctx, events);
  return created;
}

function discoveredMessage(s: Sighting): string {
  const sdk = s.attributes['telemetry.sdk.name'];
  const lang = s.attributes['telemetry.sdk.language'];
  const what = sdk ? `${sdk}${s.attributes['telemetry.sdk.version'] ? ` ${s.attributes['telemetry.sdk.version']}` : ''}` : lang ? `a ${lang} SDK` : 'an SDK';
  const from = s.spans && s.logs ? 'traces and logs' : s.spans ? 'traces' : 'logs';
  return `Discovered ${s.service}${s.env ? ` (${s.env})` : ''} sending ${from} with ${what}`;
}

// ------------------------------------------------------------------------------ discovery pass

export interface DiscoveryResult {
  sdks: number;
  runners: number;
  shippers: number;
}

/**
 * Finds senders from what Opsvorn already stores (APM services, runner locations, host reports) and
 * refreshes per-agent signal counts. Leader-only; the tap covers live SDK data on every instance.
 */
export async function discoverFleet(ctx: Ctx, now = Date.now()): Promise<DiscoveryResult> {
  const result: DiscoveryResult = { sdks: 0, runners: 0, shippers: 0 };
  const events: EventInput[] = [];
  const at = new Date(now);
  const all = await ctx.db.select().from(fleetAgents);
  const byKey = new Map(all.map((a) => [a.key, a]));
  const opamp = new Map(all.filter((a) => a.kind === 'sdk' && a.source === 'opamp' && a.service).map((a) => [sdkKey(a.service!, a.env), a]));

  // Checks, CI runs and robots have no SDK to manage; earlier versions listed them.
  const own = all.filter((a) => a.kind === 'sdk' && a.source === 'telemetry' && platformService(a.service)).map((a) => a.id);
  if (own.length) await ctx.db.delete(fleetAgents).where(inArray(fleetAgents.id, own));

  // SDK-instrumented services from the APM catalog.
  const services = await ctx.db
    .select()
    .from(apmServices)
    .where(gte(apmServices.lastSeenAt, new Date(now - DISCOVERY_WINDOW_MS)))
    .limit(MAX_SERVICES);
  for (const svc of services) {
    if (platformService(svc.service)) continue;
    const key = sdkKey(svc.service, svc.env);
    const row = opamp.get(key) ?? byKey.get(key);
    if (row) {
      if (!row.lastDataAt || row.lastDataAt < svc.lastSeenAt) {
        await ctx.db.update(fleetAgents).set({ lastDataAt: svc.lastSeenAt }).where(eq(fleetAgents.id, row.id));
      }
      continue;
    }
    const [latest] = rows<{ host: string | null; resource_attributes: Record<string, unknown> | null }>(
      await ctx.db.execute(sql`
        select host, resource_attributes from spans
        where service = ${svc.service} and coalesce(env, '') = ${svc.env} and start_time >= ${new Date(svc.lastSeenAt.getTime() - SIGNAL_WINDOW_MS)}
        order by start_time desc limit 1`),
    );
    const attributes = sdkAttributes(latest?.resource_attributes);
    if (svc.language && !attributes['telemetry.sdk.language']) attributes['telemetry.sdk.language'] = svc.language;
    const [inserted] = await ctx.db
      .insert(fleetAgents)
      .values({
        key,
        kind: 'sdk',
        source: 'telemetry',
        name: svc.service,
        service: svc.service,
        env: svc.env || null,
        host: latest?.host ?? null,
        version: attributes['telemetry.sdk.version'] ?? null,
        attributes,
        lastDataAt: svc.lastSeenAt,
        firstSeenAt: at,
        lastSeenAt: svc.lastSeenAt,
      })
      .onConflictDoNothing({ target: fleetAgents.key })
      .returning();
    if (inserted) {
      result.sdks++;
      byKey.set(key, inserted);
      events.push({
        agentId: inserted.id,
        type: 'discovered',
        message: `Discovered ${svc.service}${svc.env ? ` (${svc.env})` : ''} from its traces`,
        meta: { key },
        at,
      });
    }
  }

  // Opsvorn runners: the built-in one in this server and every private location. A runner that
  // reports host metrics names its host.
  const runnerHosts = new Map(
    (
      await ctx.db
        .select({ name: hosts.name, meta: hosts.meta })
        .from(hosts)
        .where(sql`${hosts.meta} ->> 'locationId' is not null`)
        .limit(10_000)
    ).map((h) => [h.meta.locationId!, h]),
  );
  const locs = await ctx.db.select().from(locations);
  const locIds = new Set(locs.map((l) => l.id));
  for (const a of all) {
    if (a.kind !== 'runner' || a.source !== 'runner' || !a.key.startsWith('runner:') || locIds.has(a.key.slice(7))) continue;
    await ctx.db.delete(fleetAgents).where(eq(fleetAgents.id, a.id));
    byKey.delete(a.key);
    events.push({ type: 'removed', message: `Removed runner ${a.name} (its private location was deleted)`, meta: { key: a.key }, at });
  }
  for (const l of locs) {
    if (l.id === PUSH_LOCATION) continue;
    const key = runnerKey(l.id);
    const builtin = l.id === ctx.config.locationId || l.kind === 'builtin';
    const seen = builtin ? at : (l.lastSeenAt ?? l.createdAt);
    const version = builtin ? VERSION : l.version;
    const attributes = { 'opsvorn.location.id': l.id, 'opsvorn.location.kind': l.kind, ...(l.region ? { 'opsvorn.location.region': l.region } : {}) };
    const host = builtin ? { name: ctx.config.hostName, meta: { os: process.platform as string, arch: process.arch as string } } : runnerHosts.get(l.id);
    const row = byKey.get(key);
    if (!row) {
      const [inserted] = await ctx.db
        .insert(fleetAgents)
        .values({
          key,
          kind: 'runner',
          source: 'runner',
          name: l.name,
          version,
          host: host?.name ?? null,
          os: host?.meta.os ?? null,
          arch: host?.meta.arch ?? null,
          attributes,
          firstSeenAt: at,
          lastSeenAt: seen,
          connected: true,
        })
        .onConflictDoNothing({ target: fleetAgents.key })
        .returning();
      if (inserted) {
        result.runners++;
        byKey.set(key, inserted);
        events.push({
          agentId: inserted.id,
          type: 'discovered',
          message: builtin ? `Discovered the built-in runner (${l.name})` : `Discovered runner ${l.name} (private location)`,
          meta: { key },
          at,
        });
      }
      continue;
    }
    const patch: Partial<typeof fleetAgents.$inferInsert> = {};
    if (row.name !== l.name) patch.name = l.name;
    if (seen > row.lastSeenAt) patch.lastSeenAt = seen;
    if (row.source === 'runner') {
      if (version && version !== row.version) {
        if (row.version) {
          events.push({ agentId: row.id, type: 'version_changed', message: `${l.name} upgraded from ${row.version} to ${version}`, meta: { from: row.version, to: version }, at });
        }
        patch.version = version;
      }
      if (Object.entries(attributes).some(([k, v]) => row.attributes[k] !== v)) patch.attributes = { ...row.attributes, ...attributes };
      if (host && host.name !== row.host) Object.assign(patch, { host: host.name, os: host.meta.os ?? row.os, arch: host.meta.arch ?? row.arch });
    }
    if (Object.keys(patch).length) await ctx.db.update(fleetAgents).set({ ...patch, updatedAt: at }).where(eq(fleetAgents.id, row.id));
  }

  // Host agents (Datadog agents, Opsvorn agents outside a runner) from host reports.
  const hostRows = await ctx.db
    .select()
    .from(hosts)
    .where(and(gte(hosts.lastSeenAt, new Date(now - DISCOVERY_WINDOW_MS)), sql`${hosts.sources} && ${sql.raw(`array['${SHIPPER_SOURCES.join("','")}']::text[]`)}`))
    .limit(10_000);
  for (const h of hostRows) {
    for (const product of h.sources.filter((s) => SHIPPER_SOURCES.includes(s))) {
      if (product === 'opsvorn-agent' && h.meta.locationId) continue;
      const key = shipperKey(h.name, product);
      const seen = h.lastReportAt ?? h.lastSeenAt;
      const version = h.meta.agentVersion ?? null;
      const row = byKey.get(key);
      if (!row) {
        const [inserted] = await ctx.db
          .insert(fleetAgents)
          .values({
            key,
            kind: 'shipper',
            source: 'host',
            name: h.name,
            version,
            host: h.name,
            os: h.meta.os ?? null,
            arch: h.meta.arch ?? null,
            env: h.tags.env ?? null,
            tags: {},
            attributes: { shipper: product },
            lastDataAt: h.lastSeenAt,
            firstSeenAt: at,
            lastSeenAt: seen,
          })
          .onConflictDoNothing({ target: fleetAgents.key })
          .returning();
        if (inserted) {
          result.shippers++;
          byKey.set(key, inserted);
          events.push({ agentId: inserted.id, type: 'discovered', message: `Discovered the ${product === 'datadog-agent' ? 'Datadog' : 'Opsvorn'} agent on ${h.name}`, meta: { key }, at });
        }
        continue;
      }
      const patch: Partial<typeof fleetAgents.$inferInsert> = {};
      if (seen > row.lastSeenAt) patch.lastSeenAt = seen;
      if (!row.lastDataAt || h.lastSeenAt > row.lastDataAt) patch.lastDataAt = h.lastSeenAt;
      if (version && version !== row.version) {
        if (row.version) events.push({ agentId: row.id, type: 'version_changed', message: `${row.name} upgraded from ${row.version} to ${version}`, meta: { from: row.version, to: version }, at });
        patch.version = version;
      }
      if (Object.keys(patch).length) await ctx.db.update(fleetAgents).set({ ...patch, updatedAt: at }).where(eq(fleetAgents.id, row.id));
    }
  }

  // OpAMP agents send data under their host name.
  const opampHosts = all.filter((a) => a.source === 'opamp' && a.host && a.kind !== 'sdk');
  const names = [...new Set(opampHosts.map((a) => a.host!))];
  if (names.length) {
    const seen = new Map<string, Date>();
    for (let i = 0; i < names.length; i += 1000) {
      for (const h of await ctx.db
        .select({ name: hosts.name, lastSeenAt: hosts.lastSeenAt })
        .from(hosts)
        .where(inArray(hosts.name, names.slice(i, i + 1000)))) {
        seen.set(h.name, h.lastSeenAt);
      }
    }
    for (const a of opampHosts) {
      const last = seen.get(a.host!);
      if (last && (!a.lastDataAt || last > a.lastDataAt)) await ctx.db.update(fleetAgents).set({ lastDataAt: last }).where(eq(fleetAgents.id, a.id));
    }
  }

  await refreshSignals(ctx, now);
  await recordEvents(ctx, events);
  return result;
}

/** Per-agent signal counts over the last hour, from the tap's buckets and runner check results. */
export async function refreshSignals(ctx: Ctx, now = Date.now()): Promise<void> {
  const since = new Date(now - SIGNAL_WINDOW_MS);
  const sums = rows<{ key: string; spans: number; logs: number; metrics: number }>(
    await ctx.db.execute(sql`select key, sum(spans)::float8 as spans, sum(logs)::float8 as logs, sum(metrics)::float8 as metrics from fleet_signal_buckets where bucket >= ${since} group by key`),
  );
  const byKey = new Map(sums.map((s) => [s.key, s]));
  const checks = new Map(
    rows<{ location_id: string; n: number }>(
      await ctx.db.execute(sql`
        select r.location_id, count(*)::int as n from monitors m
        cross join lateral (select c.location_id from check_results c where c.monitor_id = m.id and c.created_at >= ${since}) r
        group by 1`),
    ).map((r) => [r.location_id, Number(r.n)]),
  );
  const agents = await ctx.db.select({ id: fleetAgents.id, key: fleetAgents.key, kind: fleetAgents.kind, signals: fleetAgents.signals, attributes: fleetAgents.attributes }).from(fleetAgents);
  for (const a of agents) {
    let next: FleetSignals | null = null;
    const s = byKey.get(a.key);
    if (a.kind === 'runner') {
      const loc = a.attributes['opsvorn.location.id'] ?? (a.key.startsWith('runner:') ? a.key.slice(7) : '');
      next = { checks: checks.get(loc) ?? 0 };
    } else if (a.kind === 'sdk' || s) {
      next = { spans: Math.round(Number(s?.spans ?? 0)), logs: Math.round(Number(s?.logs ?? 0)), metrics: Math.round(Number(s?.metrics ?? 0)) };
    }
    if (next && JSON.stringify(next) !== JSON.stringify(a.signals)) await ctx.db.update(fleetAgents).set({ signals: next }).where(eq(fleetAgents.id, a.id));
  }
  await ctx.db.delete(fleetSignalBuckets).where(lt(fleetSignalBuckets.bucket, new Date(now - BUCKET_RETENTION_MS)));
}
