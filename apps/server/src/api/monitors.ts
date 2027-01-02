import { and, asc, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import YAML from 'yaml';
import { z } from 'zod';
import { hasRole, requireRole, type AuthUser } from '../auth';
import { runCheck, validateConfig } from '../checks';
import { callLocation, chosenLocation } from '../runner/calls';
import { SCRIPT_REFUSED } from '../checks/browser';
import { imageExt } from '../checks/mobile/screen';
import { redactProtocolSecrets, restoreProtocolSecrets } from '../checks/secrets';
import { redactTestConfig, restoreMasked } from '../telemetry/synthetics/secrets';
import {
  channels,
  checkResults,
  locations,
  maintenanceWindows,
  monitorEvents,
  monitorLocationState,
  monitors,
  services,
  slos,
  statusPages,
} from '../db/schema';
import { resolveMonitorAlerts, resolveMonitorGroupAlerts } from '../engine/alerts';
import type { Ctx } from '../engine/context';
import { staleAfterMs } from '../engine/evaluator';
import { monitorLocations, type Monitor } from '../engine/ingest';
import { Semaphore } from '../engine/pool';
import { listMonitorGroups, previewMonitor, resetMonitorGroups } from '../engine/querymonitor';
import { randomToken } from '../lib/crypto';
import { badRequest, conflict, errorMessage, forbidden, notFound } from '../lib/util';
import { findCompositeCycle, isQueryMonitorType, isTelemetryMonitorType, MONITOR_WAIT_NOTICE_MS, QUERY_LOCATION_ID, validateCompositeConfig, type CompositeMonitorConfig, type GroupStatus } from '../shared/monitorquery';
import { convertKumaBackup, isKumaBackup, type KumaImportSummary } from '../shared/kuma';
import { validateProviderConfig } from '../notify/providers';
import { isSyntheticTestType, MONITOR_TYPES, type MonitorStatus, type MonitorType } from '../shared/types';
import { audit, clampInt, parse, pid, rows, zId, zSeverity, type Deps, type Routes } from './helpers';

const monitorFields = {
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  intervalSeconds: z.number().int().min(1).max(86_400).optional(),
  timeoutMs: z.number().int().min(500).max(300_000).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  locations: z.array(z.string().min(1).max(64)).max(50).optional(),
  failureThreshold: z.number().int().min(1).max(100).optional(),
  recoveryThreshold: z.number().int().min(1).max(100).optional(),
  minFailingLocations: z.number().int().min(1).max(50).optional(),
  retryIntervalSeconds: z.number().int().min(1).max(86_400).nullable().optional(),
  degradedThresholdMs: z.number().int().min(1).max(600_000).nullable().optional(),
  serviceId: zId.nullable().optional(),
  severity: zSeverity.optional(),
  channelIds: z.array(zId).max(50).optional(),
  renotifyMinutes: z.number().int().min(1).max(10_080).nullable().optional(),
  dependsOn: z.array(zId).max(50).optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(30).optional(),
  runbookUrl: z.url().max(2000).nullable().optional(),
  autoResolve: z.boolean().optional(),
};

export const createMonitorSchema = z.object({ type: z.enum(MONITOR_TYPES), enabled: z.boolean().optional(), ...monitorFields });
const updateMonitorSchema = z.object(monitorFields).partial();
type MonitorInput = z.infer<typeof updateMonitorSchema>;

const DEFAULT_TIMEOUT: Partial<Record<MonitorType, number>> = { browser: 60_000, api: 30_000, mobile: 180_000 };
const SIMPLE_FIELDS = [
  'name',
  'description',
  'failureThreshold',
  'recoveryThreshold',
  'minFailingLocations',
  'retryIntervalSeconds',
  'degradedThresholdMs',
  'severity',
  'renotifyMinutes',
  'tags',
  'runbookUrl',
  'autoResolve',
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Epoch milliseconds or an ISO date. */
const zTime = z.union([z.number().finite(), z.string().min(1).max(64)]).transform((v, zctx) => {
  const ms = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(ms)) {
    zctx.addIssue({ code: 'custom', message: 'Expected epoch milliseconds or an ISO date' });
    return z.NEVER;
  }
  return ms;
});

/** The parts of a telemetry monitor's config that decide which groups exist. */
const groupShape = (type: string, config: unknown): string | null => {
  const c = (config ?? {}) as Record<string, unknown>;
  if (type === 'error_tracking') return JSON.stringify([c.query ?? '']);
  if (isQueryMonitorType(type)) {
    const queries = Array.isArray(c.queries) ? (c.queries as Array<Record<string, unknown>>) : [];
    return JSON.stringify([queries.map((q) => [q.name, q.source, q.query, q.groupBy ?? [], q.measure ?? null, q.entryOnly ?? false, q.hidden ?? false]), c.formula ?? '']);
  }
  return null;
};

const compositeRefIds = (config: unknown): string[] => {
  const list = (config as { monitors?: unknown } | null)?.monitors;
  return Array.isArray(list) ? list.map((r) => String((r as { monitorId?: unknown })?.monitorId ?? '')) : [];
};

const MASK = '••••••••';
const SECRET_HEADER = /authorization|cookie|token|secret|key|password/i;

function redactHeaders(h: unknown) {
  if (!h || typeof h !== 'object') return h;
  return Object.fromEntries(Object.entries(h as Record<string, string>).map(([k, v]) => [k, SECRET_HEADER.test(k) ? MASK : v]));
}

/** Synthetic monitors carry credentials in their steps and, for mobile, in their device-cloud config. */
const isSyntheticTest = isSyntheticTestType;

/** Hides credentials embedded in monitor configs from read-only users. */
function redactConfig(config: Record<string, any>, type: string): Record<string, unknown> {
  const c = structuredClone(config);
  if (c.basicAuth) c.basicAuth = { username: c.basicAuth.username, password: MASK };
  if (c.headers) c.headers = redactHeaders(c.headers);
  if (Array.isArray(c.steps)) c.steps = c.steps.map((s: any) => (s && typeof s === 'object' && s.headers ? { ...s, headers: redactHeaders(s.headers) } : s));
  if (c.variables) c.variables = Object.fromEntries(Object.keys(c.variables).map((k) => [k, MASK]));
  redactProtocolSecrets(c, MASK);
  return isSyntheticTest(type) ? redactTestConfig(c, 'all') : c;
}

/** Restores masked values that the client sent back unchanged. */
function unmaskMonitorConfig(next: Record<string, any>, prev: Record<string, any>, type: string): Record<string, unknown> {
  if (isSyntheticTest(type)) return restoreMasked(structuredClone(next), prev);
  const c = structuredClone(next);
  if (c.basicAuth?.password === MASK) c.basicAuth.password = prev.basicAuth?.password ?? '';
  const fixHeaders = (h: Record<string, string> | undefined, p: Record<string, string> | undefined) => {
    if (!h) return h;
    for (const k of Object.keys(h)) if (h[k] === MASK) h[k] = p?.[k] ?? '';
    return h;
  };
  c.headers = fixHeaders(c.headers, prev.headers);
  if (Array.isArray(c.steps)) c.steps.forEach((s: any, i: number) => s && fixHeaders(s.headers, prev.steps?.[i]?.headers));
  if (c.variables) for (const k of Object.keys(c.variables)) if (c.variables[k] === MASK) c.variables[k] = prev.variables?.[k] ?? '';
  restoreProtocolSecrets(c, prev, MASK);
  if (c.headers === undefined) delete c.headers;
  return c;
}

export function createMonitorService(ctx: Ctx) {
  const load = async (id: string) => {
    const [m] = await ctx.db.select().from(monitors).where(eq(monitors.id, id));
    if (!m) throw notFound('Monitor');
    return m;
  };

  const present = (m: Monitor, user: AuthUser | null) => {
    const responder = hasRole(user, 'responder');
    return {
      ...m,
      config: responder ? m.config : redactConfig(m.config, m.type),
      heartbeatToken: responder ? m.heartbeatToken : null,
      pushUrl: responder && m.heartbeatToken ? `${ctx.config.baseUrl}/api/v1/hb/${m.heartbeatToken}` : null,
    };
  };

  /** Composites that reference `monitorId`. */
  const compositesUsing = async (monitorId: string) => {
    const ref = JSON.stringify([{ monitorId }]);
    return ctx.db
      .select({ id: monitors.id, name: monitors.name })
      .from(monitors)
      .where(and(eq(monitors.type, 'composite'), sql`${monitors.config}->'monitors' @> ${ref}::jsonb`));
  };

  /** Checks a composite's references: they exist and do not form a cycle through `selfId`. */
  async function checkCompositeRefs(c: CompositeMonitorConfig, selfId: string | null) {
    const issues = validateCompositeConfig(c, selfId);
    if (issues.length) throw badRequest(`Invalid composite config: ${issues.map((i) => i.message).join('; ')}`);
    const ids = [...new Set(c.monitors.map((r) => r.monitorId).filter((id) => UUID_RE.test(id)))];
    const found = new Set(ids.length ? (await ctx.db.select({ id: monitors.id }).from(monitors).where(inArray(monitors.id, ids))).map((r) => r.id) : []);
    const missing = c.monitors.filter((r) => !found.has(r.monitorId));
    if (missing.length) throw badRequest(`Unknown monitor for ${missing.map((r) => r.ref).join(', ')} in the composite`);
    if (!selfId) return;
    const composites = await ctx.db.select({ id: monitors.id, name: monitors.name, config: monitors.config }).from(monitors).where(eq(monitors.type, 'composite'));
    const graph = new Map(composites.map((x) => [x.id, compositeRefIds(x.config)]));
    graph.set(selfId, c.monitors.map((r) => r.monitorId));
    const cycle = findCompositeCycle(selfId, (id) => graph.get(id));
    if (cycle) {
      const names = new Map(composites.map((x) => [x.id, x.name]));
      throw badRequest(`Composite monitors cannot form a cycle: ${cycle.map((id) => names.get(id) ?? id).join(' → ')}`);
    }
  }

  /** Validates input against the type and database, returning column values to write. */
  async function prepare(user: AuthUser, type: MonitorType, input: MonitorInput, existing: Monitor | null) {
    const out: Partial<typeof monitors.$inferInsert> = {};
    const telemetry = isTelemetryMonitorType(type);
    for (const key of SIMPLE_FIELDS) if (input[key] !== undefined) (out as Record<string, unknown>)[key] = input[key];

    if (input.config !== undefined || !existing) {
      const raw = existing && input.config ? unmaskMonitorConfig(input.config, existing.config, type) : (input.config ?? {});
      const v = validateConfig(type, raw);
      if (!v.ok) throw badRequest(`Invalid ${type} config: ${v.error}`);
      if (type === 'browser') {
        const script = String(v.config.script ?? '').trim();
        const prevScript = String((existing?.config as { script?: string } | undefined)?.script ?? '').trim();
        if (script && script !== prevScript && !hasRole(user, 'admin')) {
          throw forbidden('Only admins can save scripted browser monitors because scripts run arbitrary code. Use steps instead.');
        }
      }
      if (type === 'composite') await checkCompositeRefs(v.config as unknown as CompositeMonitorConfig, existing?.id ?? null);
      out.config = v.config;
    }

    if (input.intervalSeconds !== undefined) {
      out.intervalSeconds = type === 'heartbeat' ? input.intervalSeconds : Math.max(input.intervalSeconds, ctx.config.minIntervalSeconds);
    } else if (!existing && type !== 'heartbeat') {
      out.intervalSeconds = Math.max(type === 'mobile' ? 300 : 60, ctx.config.minIntervalSeconds);
    }
    if (input.timeoutMs !== undefined) out.timeoutMs = input.timeoutMs;
    else if (!existing) out.timeoutMs = DEFAULT_TIMEOUT[type] ?? 10_000;

    if (type === 'heartbeat') {
      out.locations = [];
      if (!existing) {
        out.heartbeatToken = randomToken(18);
        if (input.failureThreshold === undefined) out.failureThreshold = 1;
      }
    } else if (telemetry) {
      // Telemetry monitors are evaluated by the engine, not probed from locations; the window already smooths.
      out.locations = [];
      if (!existing) {
        if (input.failureThreshold === undefined) out.failureThreshold = 1;
        if (input.recoveryThreshold === undefined) out.recoveryThreshold = 1;
      }
    } else if (input.locations !== undefined) {
      const ids = [...new Set(input.locations)];
      if (ids.length) {
        const found = await ctx.db.select({ id: locations.id }).from(locations).where(inArray(locations.id, ids));
        const missing = ids.filter((id) => !found.some((f) => f.id === id));
        if (missing.length) throw badRequest(`Unknown location(s): ${missing.join(', ')}`);
      }
      out.locations = ids;
    }
    if (type === 'browser' && ctx.config.organization) {
      const { script } = (out.config ?? existing?.config ?? {}) as { script?: string };
      const active = monitorLocations({ type, locations: out.locations ?? existing?.locations ?? [] }, ctx.config.locationId);
      if (script?.trim() && active.includes(ctx.config.locationId)) throw badRequest(SCRIPT_REFUSED);
    }

    if (input.serviceId) {
      const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, input.serviceId));
      if (!s) throw badRequest('Service not found');
    }
    if (input.serviceId !== undefined) out.serviceId = input.serviceId;

    if (input.channelIds !== undefined) {
      const ids = [...new Set(input.channelIds)];
      if (ids.length) {
        const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, ids));
        if (found.length !== ids.length) throw badRequest('One or more notification channels do not exist');
      }
      out.channelIds = ids;
    }

    if (input.dependsOn !== undefined) {
      const ids = [...new Set(input.dependsOn)];
      if (existing && ids.includes(existing.id)) throw badRequest('A monitor cannot depend on itself');
      if (ids.length) {
        const found = await ctx.db.select({ id: monitors.id }).from(monitors).where(inArray(monitors.id, ids));
        if (found.length !== ids.length) throw badRequest('One or more dependency monitors do not exist');
      }
      out.dependsOn = ids;
    }
    return out;
  }

  async function create(user: AuthUser, body: z.infer<typeof createMonitorSchema>) {
    const values = await prepare(user, body.type, body, null);
    const enabled = body.enabled ?? true;
    const [m] = await ctx.db
      .insert(monitors)
      .values({ ...values, name: body.name, type: body.type, enabled, status: enabled ? 'pending' : 'paused', nextRunAt: new Date() })
      .returning();
    if (enabled) ctx.wake.scheduler();
    return m!;
  }

  async function update(user: AuthUser, existing: Monitor, body: MonitorInput) {
    const patch = await prepare(user, existing.type as MonitorType, body, existing);
    const now = new Date();
    const [m] = await ctx.db
      .update(monitors)
      .set({ ...patch, updatedAt: now, ...(existing.enabled ? { nextRunAt: now } : {}) })
      .where(eq(monitors.id, existing.id))
      .returning();
    const active = monitorLocations(m!, ctx.config.locationId);
    const states = await ctx.db.select({ locationId: monitorLocationState.locationId }).from(monitorLocationState).where(eq(monitorLocationState.monitorId, m!.id));
    const stale = states.map((s) => s.locationId).filter((l) => !active.includes(l));
    if (stale.length) {
      await ctx.db.delete(monitorLocationState).where(and(eq(monitorLocationState.monitorId, m!.id), inArray(monitorLocationState.locationId, stale)));
    }
    // A new query means new groups: start them over rather than carrying states (and alerts) of groups that may no longer exist.
    if (isTelemetryMonitorType(m!.type) && patch.config && groupShape(m!.type, existing.config) !== groupShape(m!.type, m!.config)) {
      await resetMonitorGroups(ctx, m!.id, 'monitor query changed');
    }
    if (m!.enabled) ctx.wake.scheduler();
    return m!;
  }

  async function setStatus(m: Monitor, status: MonitorStatus, message: string, extra: Partial<typeof monitors.$inferInsert>) {
    const now = new Date();
    await ctx.mutex.run(`monitor:${m.id}`, async () => {
      await ctx.db
        .update(monitors)
        .set({ ...extra, status, statusChangedAt: now, updatedAt: now })
        .where(eq(monitors.id, m.id));
      if (m.status !== status) await ctx.db.insert(monitorEvents).values({ monitorId: m.id, fromStatus: m.status, toStatus: status, message });
    });
    ctx.bus.emit({ type: 'monitor', monitorId: m.id, status, previous: m.status as MonitorStatus, message, at: now.toISOString() });
  }

  async function pause(m: Monitor, by: string) {
    if (!m.enabled) return;
    await setStatus(m, 'paused', `Paused by ${by}`, { enabled: false, nextRunAt: null });
    await resolveMonitorAlerts(ctx, m.id, 'monitor paused');
    if (isTelemetryMonitorType(m.type)) await resolveMonitorGroupAlerts(ctx, m.id, 'monitor paused');
  }

  async function resume(m: Monitor, by: string) {
    if (m.enabled) return;
    await ctx.db.delete(monitorLocationState).where(eq(monitorLocationState.monitorId, m.id));
    if (isTelemetryMonitorType(m.type)) await resetMonitorGroups(ctx, m.id, 'monitor resumed');
    const now = new Date();
    await setStatus(m, 'pending', `Resumed by ${by}`, {
      enabled: true,
      nextRunAt: now,
      lastNotifiedAt: null,
      ...(m.type === 'heartbeat' ? { lastHeartbeatAt: now } : {}),
    });
    ctx.wake.scheduler();
  }

  /** Refuses to delete monitors that composites (other than ones deleted with them) still use. */
  async function assertRemovable(list: Monitor[]) {
    const deleting = new Set(list.map((m) => m.id));
    for (const m of list) {
      const users = (await compositesUsing(m.id)).filter((c) => !deleting.has(c.id));
      if (users.length) {
        throw conflict(`"${m.name}" is used by composite monitor${users.length > 1 ? 's' : ''} ${users.map((c) => `"${c.name}"`).join(', ')}; remove it from ${users.length > 1 ? 'them' : 'it'} first`);
      }
    }
  }

  async function remove(m: Monitor) {
    await resolveMonitorAlerts(ctx, m.id, 'monitor deleted');
    if (isTelemetryMonitorType(m.type)) await resolveMonitorGroupAlerts(ctx, m.id, 'monitor deleted');
    await ctx.db.delete(monitors).where(eq(monitors.id, m.id));
    const ref = sql`jsonb_build_array(${m.id}::text)`;
    await ctx.db.update(monitors).set({ dependsOn: sql`${monitors.dependsOn} - ${m.id}::text` }).where(sql`${monitors.dependsOn} @> ${ref}`);
    await ctx.db.update(slos).set({ monitorIds: sql`${slos.monitorIds} - ${m.id}::text` }).where(sql`${slos.monitorIds} @> ${ref}`);
    await ctx.db
      .update(maintenanceWindows)
      .set({ monitorIds: sql`${maintenanceWindows.monitorIds} - ${m.id}::text` })
      .where(sql`${maintenanceWindows.monitorIds} @> ${ref}`);
    for (const page of await ctx.db.select().from(statusPages)) {
      if (!page.components.some((c) => c.monitorIds.includes(m.id))) continue;
      const components = page.components.map((c) => ({ ...c, monitorIds: c.monitorIds.filter((id) => id !== m.id) }));
      await ctx.db.update(statusPages).set({ components }).where(eq(statusPages.id, page.id));
    }
  }

  return { load, present, prepare, create, update, pause, resume, remove, assertRemovable };
}

const TIMESERIES: Record<string, { ms: number; bucket: string }> = {
  '1h': { ms: 3_600_000, bucket: '1 minute' },
  '6h': { ms: 6 * 3_600_000, bucket: '5 minutes' },
  '24h': { ms: 86_400_000, bucket: '15 minutes' },
  '7d': { ms: 7 * 86_400_000, bucket: '2 hours' },
  '30d': { ms: 30 * 86_400_000, bucket: '6 hours' },
};

const dayString = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().slice(0, 10);

interface ExportedMonitor extends Record<string, unknown> {
  name: string;
  type: string;
}

/** JSON (an Uptime Kuma backup) is parsed strictly first, as YAML rejects some valid JSON such as duplicate keys. */
function parseImportDocument(text: string): unknown {
  if (text.trimStart().startsWith('{')) {
    try {
      return JSON.parse(text);
    } catch {
      // Not strict JSON: a YAML flow mapping.
    }
  }
  return YAML.parse(text);
}

/** Converts a Kuma backup into import items and decides, per notification, whether to link, create or skip a channel. */
function planKumaImport(doc: Parameters<typeof convertKumaBackup>[0], existingChannels: Array<{ name: string }>, canCreateChannels: boolean) {
  const conv = convertKumaBackup(doc);
  const byLower = new Map(existingChannels.map((c) => [c.name.toLowerCase(), c.name]));
  const summary: KumaImportSummary = { version: conv.version, mapped: [], skipped: [...conv.skipped], channels: [] };
  const target = new Map<string, string | null>();
  const createChannels: Array<{ name: string; type: string; config: Record<string, unknown> }> = [];
  for (const nf of conv.notifications) {
    if (!nf.monitors) continue;
    const existing = byLower.get(nf.name.toLowerCase());
    if (existing) {
      target.set(nf.name, existing);
      summary.channels.push({ name: nf.name, from: nf.from, action: 'link', to: existing });
      continue;
    }
    const problem = !nf.type
      ? (nf.reason ?? 'No Opsvorn equivalent')
      : !canCreateChannels
        ? 'Only admins can create channels: add one with this name under Channels, then import again'
        : validateProviderConfig(nf.type, nf.config);
    if (problem) {
      target.set(nf.name, null);
      summary.channels.push({ name: nf.name, from: nf.from, action: 'skip', reason: problem });
      continue;
    }
    target.set(nf.name, nf.name);
    createChannels.push({ name: nf.name, type: nf.type!, config: nf.config });
    summary.channels.push({ name: nf.name, from: nf.from, action: 'create', to: nf.type! });
  }
  const items = conv.monitors.map(({ item }) => {
    const linked = (item.channels ?? []).map((c) => target.get(c)).filter((c): c is string => Boolean(c));
    const { channels: _channels, ...rest } = item;
    return { ...rest, ...(linked.length ? { channels: linked } : {}) } as Record<string, unknown>;
  });
  return {
    items,
    summary,
    createChannels,
    from: new Map(conv.monitors.map((m) => [m.item.name, m.from])),
    notes: new Map(conv.monitors.map((m) => [m.item.name, m.notes])),
  };
}

function lastEvaluation(e: { value: number | null; unit: string | null; level: GroupStatus | null; wait_ms: number | null } | undefined) {
  if (!e?.level) return null;
  return { value: e.value === null ? null : Number(e.value), unit: e.unit, level: e.level, ...(e.wait_ms != null && Number(e.wait_ms) >= MONITOR_WAIT_NOTICE_MS ? { waitMs: Number(e.wait_ms) } : {}) };
}

export const monitorRoutes: Routes = (app, { ctx, engine }: Deps) => {
  const svc = createMonitorService(ctx);
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const testPool = new Semaphore(4);
  const browserTestPool = new Semaphore(Math.max(1, ctx.config.maxConcurrentBrowsers));
  const mobileTestPool = new Semaphore(Math.max(1, Math.min(2, ctx.config.maxConcurrentBrowsers)));

  app.get('/monitors', viewer, async (req) => {
    const list = await ctx.db.select().from(monitors).orderBy(asc(monitors.name));
    const since24h = new Date(Date.now() - 86_400_000);
    const stats24 = rows<{ monitor_id: string; total: number; up: number; avg_latency: number | null }>(
      await ctx.db.execute(sql`
        select monitor_id, count(*)::int as total, count(*) filter (where status = 'up')::int as up, avg(latency_ms)::float8 as avg_latency
        from check_results where created_at >= ${since24h} group by monitor_id`),
    );
    const stats30 = rows<{ monitor_id: string; total: number; up: number }>(
      await ctx.db.execute(sql`
        select monitor_id, sum(total)::int as total, sum(up)::int as up
        from monitor_daily_stats where day >= ${dayString(29 * 86_400_000)} group by monitor_id`),
    );
    const recent = rows<{ monitor_id: string; status: string; latency_ms: number; created_at: string }>(
      await ctx.db.execute(sql`
        select monitor_id, status, latency_ms, created_at from (
          select monitor_id, status, latency_ms, created_at,
                 row_number() over (partition by monitor_id order by created_at desc) as rn
          from check_results where created_at >= ${since24h}
        ) t where rn <= 40 order by created_at asc`),
    );
    // Telemetry monitors show their latest evaluated value instead of a latency.
    const evaluations = list.some((m) => isTelemetryMonitorType(m.type))
      ? rows<{ monitor_id: string; value: number | null; unit: string | null; level: GroupStatus | null; wait_ms: number | null }>(
          await ctx.db.execute(sql`
            select distinct on (monitor_id) monitor_id, (details->'query'->>'value')::float8 as value,
                   details->'query'->>'unit' as unit, details->'query'->>'level' as level,
                   (details->'query'->>'waitMs')::int as wait_ms
            from check_results where location_id = ${QUERY_LOCATION_ID} and created_at >= ${since24h}
            order by monitor_id, created_at desc, id desc`),
        )
      : [];
    const evaluationBy = new Map(evaluations.map((e) => [e.monitor_id, e]));
    const svcNames = new Map((await ctx.db.select({ id: services.id, name: services.name }).from(services)).map((s) => [s.id, s.name]));
    const by24 = new Map(stats24.map((s) => [s.monitor_id, s]));
    const by30 = new Map(stats30.map((s) => [s.monitor_id, s]));
    const recentBy = new Map<string, Array<{ status: string; latencyMs: number; at: string }>>();
    for (const r of recent) {
      const arr = recentBy.get(r.monitor_id) ?? [];
      arr.push({ status: r.status, latencyMs: r.latency_ms, at: new Date(r.created_at).toISOString() });
      recentBy.set(r.monitor_id, arr);
    }
    return list.map((m) => {
      const s24 = by24.get(m.id);
      const s30 = by30.get(m.id);
      return {
        ...svc.present(m, req.user),
        serviceName: m.serviceId ? (svcNames.get(m.serviceId) ?? null) : null,
        uptime24h: s24?.total ? (s24.up / s24.total) * 100 : null,
        uptime30d: s30?.total ? (s30.up / s30.total) * 100 : null,
        avgLatency24h: s24?.avg_latency ?? null,
        recent: recentBy.get(m.id) ?? [],
        lastEvaluation: lastEvaluation(evaluationBy.get(m.id)),
      };
    });
  });

  app.get('/monitors/export', viewer, async (req, reply) => {
    const q = req.query as { ids?: string };
    const ids = q.ids?.split(',').filter(Boolean);
    const all = await ctx.db.select().from(monitors).orderBy(asc(monitors.name));
    const list = ids?.length ? all.filter((m) => ids.includes(m.id)) : all;
    const svcNames = new Map((await ctx.db.select().from(services)).map((s) => [s.id, s.name]));
    const chNames = new Map((await ctx.db.select().from(channels)).map((c) => [c.id, c.name]));
    const monNames = new Map(all.map((m) => [m.id, m.name]));
    const canSeeSecrets = hasRole(req.user, 'responder');
    const out: ExportedMonitor[] = list.map((m) => ({
      name: m.name,
      type: m.type,
      ...(m.description ? { description: m.description } : {}),
      enabled: m.enabled,
      intervalSeconds: m.intervalSeconds,
      ...(m.type === 'heartbeat' ? {} : { timeoutMs: m.timeoutMs }),
      config: canSeeSecrets ? m.config : redactConfig(m.config, m.type),
      ...(m.locations.length ? { locations: m.locations } : {}),
      failureThreshold: m.failureThreshold,
      recoveryThreshold: m.recoveryThreshold,
      ...(m.minFailingLocations > 1 ? { minFailingLocations: m.minFailingLocations } : {}),
      ...(m.retryIntervalSeconds ? { retryIntervalSeconds: m.retryIntervalSeconds } : {}),
      ...(m.degradedThresholdMs ? { degradedThresholdMs: m.degradedThresholdMs } : {}),
      ...(m.serviceId && svcNames.has(m.serviceId) ? { service: svcNames.get(m.serviceId) } : {}),
      severity: m.severity,
      ...(m.channelIds.length ? { channels: m.channelIds.map((id) => chNames.get(id)).filter(Boolean) } : {}),
      ...(m.renotifyMinutes ? { renotifyMinutes: m.renotifyMinutes } : {}),
      ...(m.dependsOn.length ? { dependsOn: m.dependsOn.map((id) => monNames.get(id)).filter(Boolean) } : {}),
      ...(m.tags.length ? { tags: m.tags } : {}),
      ...(m.runbookUrl ? { runbookUrl: m.runbookUrl } : {}),
      autoResolve: m.autoResolve,
    }));
    reply.type('application/yaml; charset=utf-8');
    reply.header('content-disposition', 'attachment; filename="opsvorn-monitors.yaml"');
    return YAML.stringify({ version: 1, monitors: out });
  });

  app.post('/monitors/import', responder, async (req) => {
    const body = parse(z.object({ yaml: z.string().min(1).max(2_000_000), dryRun: z.boolean().default(false) }), req.body);
    let doc: unknown;
    try {
      doc = parseImportDocument(body.yaml);
    } catch (err) {
      throw badRequest(`Invalid YAML: ${errorMessage(err)}`);
    }
    const existingChannels = await ctx.db.select().from(channels);
    const chByName = new Map(existingChannels.map((c) => [c.name, c.id]));
    // An Uptime Kuma backup is converted first; its notifications link to channels of the same name,
    // or become new channels when an admin imports them.
    const kuma = isKumaBackup(doc) ? planKumaImport(doc, existingChannels, hasRole(req.user, 'admin')) : null;
    const items = kuma ? kuma.items : parse(z.object({ monitors: z.array(z.record(z.string(), z.unknown())).max(1000) }), doc).monitors;
    const pendingChannels = new Set(kuma?.createChannels.map((c) => c.name) ?? []);
    const existing = await ctx.db.select().from(monitors);
    const byName = new Map(existing.map((m) => [m.name, m]));
    const svcByName = new Map((await ctx.db.select().from(services)).map((s) => [s.name, s.id]));
    const plan: Array<{ name: string; action: 'create' | 'update'; input: z.infer<typeof createMonitorSchema>; deps: string[]; newChannels: string[] }> = [];
    const errors: Array<{ name: string; error: string }> = [];
    const seen = new Set<string>();

    for (const raw of items) {
      const name = String(raw.name ?? '(unnamed)');
      try {
        if (seen.has(name)) throw new Error('Duplicate monitor name in file');
        seen.add(name);
        const { service, channels: chNames, dependsOn, ...rest } = raw as Record<string, unknown> & { service?: string; channels?: string[]; dependsOn?: string[] };
        if (service !== undefined && !svcByName.has(String(service))) throw new Error(`Unknown service "${service}"`);
        const channelIds = (chNames ?? [])
          .filter((n) => !pendingChannels.has(String(n)))
          .map((n) => {
            const id = chByName.get(String(n));
            if (!id) throw new Error(`Unknown channel "${n}"`);
            return id;
          });
        const input = parse(createMonitorSchema, {
          ...rest,
          serviceId: service === undefined ? null : svcByName.get(String(service)),
          channelIds,
        });
        const current = byName.get(name);
        if (current && current.type !== input.type) throw new Error(`Type cannot change (${current.type} → ${input.type})`);
        await svc.prepare(req.user!, input.type, { ...input, dependsOn: undefined }, current ?? null);
        plan.push({
          name,
          action: current ? 'update' : 'create',
          input,
          deps: (dependsOn ?? []).map(String),
          newChannels: (chNames ?? []).map(String).filter((n) => pendingChannels.has(n)),
        });
      } catch (err) {
        // A Kuma monitor that does not convert cleanly is listed as skipped rather than blocking the rest.
        if (kuma) kuma.summary.skipped.push({ name, from: kuma.from.get(name) ?? '', reason: errorMessage(err) });
        else errors.push({ name, error: errorMessage(err) });
      }
    }
    for (const p of plan) {
      for (const dep of p.deps) if (!seen.has(dep) && !byName.has(dep)) errors.push({ name: p.name, error: `Unknown dependency "${dep}"` });
    }
    if (kuma) {
      kuma.summary.mapped = plan.map((p) => ({ name: p.name, from: kuma.from.get(p.name) ?? '', to: p.input.type, notes: kuma.notes.get(p.name) ?? [] }));
      const used = new Set(plan.flatMap((p) => p.newChannels));
      kuma.summary.channels = kuma.summary.channels.filter((c) => c.action !== 'create' || used.has(c.name));
    }
    const summary = {
      create: plan.filter((p) => p.action === 'create').map((p) => p.name),
      update: plan.filter((p) => p.action === 'update').map((p) => p.name),
      errors,
      ...(kuma ? { kuma: kuma.summary } : {}),
    };
    if (errors.length || body.dryRun) return { ...summary, applied: false };

    const newChannelIds = new Map<string, string>();
    for (const c of kuma?.createChannels ?? []) {
      if (!plan.some((p) => p.newChannels.includes(c.name))) continue;
      const [created] = await ctx.db.insert(channels).values(c).returning();
      newChannelIds.set(c.name, created!.id);
      await audit(ctx, req, 'create', 'channel', created!.id, { name: c.name, type: c.type, source: 'uptime-kuma' });
    }
    const ids = new Map(existing.map((m) => [m.name, m.id]));
    for (const p of plan) {
      const current = byName.get(p.name);
      if (p.newChannels.length) p.input.channelIds = [...(p.input.channelIds ?? []), ...p.newChannels.map((n) => newChannelIds.get(n)!).filter(Boolean)];
      const { enabled, type: _type, ...input } = p.input;
      if (current) {
        await svc.update(req.user!, current, input);
        if (enabled === false) await svc.pause(current, req.user!.name);
        else if (enabled === true && !current.enabled) await svc.resume({ ...current }, req.user!.name);
      } else {
        const created = await svc.create(req.user!, p.input);
        ids.set(p.name, created.id);
      }
    }
    for (const p of plan) {
      const id = ids.get(p.name)!;
      const deps = p.deps.map((d) => ids.get(d)).filter((x): x is string => Boolean(x) && x !== id);
      await ctx.db.update(monitors).set({ dependsOn: deps }).where(eq(monitors.id, id));
    }
    await audit(ctx, req, 'import', 'monitor', null, { created: summary.create.length, updated: summary.update.length, ...(kuma ? { source: 'uptime-kuma' } : {}) });
    return { ...summary, applied: true };
  });

  app.post('/monitors/preview', viewer, async (req) => {
    const body = parse(
      z.object({
        type: z.enum(MONITOR_TYPES),
        config: z.record(z.string(), z.unknown()),
        from: zTime.optional(),
        to: zTime.optional(),
        monitorId: zId.optional(),
      }),
      req.body,
    );
    if (body.monitorId) await svc.load(body.monitorId);
    return previewMonitor(ctx, body, Date.now());
  });

  app.post('/monitors/test', responder, async (req) => {
    const body = parse(
      z.object({ type: z.enum(MONITOR_TYPES), config: z.record(z.string(), z.unknown()), timeoutMs: z.number().int().min(500).max(300_000).optional(), monitorId: zId.optional(), locationId: z.string().max(100).optional() })
        .refine((v) => v.type === 'mobile' || v.timeoutMs === undefined || v.timeoutMs <= 120_000, { path: ['timeoutMs'], message: 'At most 120000 milliseconds' }),
      req.body,
    );
    if (body.type === 'heartbeat') throw badRequest('Heartbeat monitors are passive and cannot be tested');
    // Query monitors have nothing to probe: evaluate once against the current data without persisting.
    if (isTelemetryMonitorType(body.type)) return previewMonitor(ctx, { type: body.type, config: body.config, monitorId: body.monitorId }, Date.now());
    let raw = body.config;
    if (body.monitorId) {
      const m = await svc.load(body.monitorId);
      raw = unmaskMonitorConfig(raw, m.config, body.type);
    }
    const v = validateConfig(body.type, raw);
    if (!v.ok) throw badRequest(`Invalid ${body.type} config: ${v.error}`);
    if (body.type === 'browser' && String(v.config.script ?? '').trim() && !hasRole(req.user, 'admin')) {
      throw forbidden('Only admins can run scripted browser checks');
    }
    const pool = body.type === 'browser' ? browserTestPool : body.type === 'mobile' ? mobileTestPool : testPool;
    const timeoutMs = body.timeoutMs ?? DEFAULT_TIMEOUT[body.type] ?? 10_000;
    const locationId = await chosenLocation(ctx, body.locationId);
    const outcome = locationId
      ? await callLocation(ctx, locationId, 'check', { type: body.type, config: v.config, timeoutMs }, timeoutMs)
      : await pool.run(() => runCheck(body.type, v.config, { timeoutMs, browserPath: ctx.config.browserExecutablePath }));
    const { artifactBase64, ...rest } = outcome;
    return { ...rest, screenshot: artifactBase64 ? `data:image/${imageExt(artifactBase64) === 'png' ? 'png' : 'jpeg'};base64,${artifactBase64}` : null };
  });

  app.post('/monitors/bulk', responder, async (req) => {
    const body = parse(z.object({ ids: z.array(zId).min(1).max(500), action: z.enum(['pause', 'resume', 'delete', 'run']) }), req.body);
    const list = await ctx.db.select().from(monitors).where(inArray(monitors.id, body.ids));
    if (body.action === 'delete') await svc.assertRemovable(list);
    let affected = 0;
    for (const m of list) {
      if (body.action === 'pause' && m.enabled) await svc.pause(m, req.user!.name);
      else if (body.action === 'resume' && !m.enabled) await svc.resume(m, req.user!.name);
      else if (body.action === 'delete') await svc.remove(m);
      else if (body.action === 'run' && m.enabled) await engine.scheduler.runNow(m.id);
      else continue;
      affected++;
    }
    await audit(ctx, req, `bulk_${body.action}`, 'monitor', null, { ids: list.map((m) => m.id) });
    return { affected };
  });

  app.get('/monitors/:id', viewer, async (req) => {
    const m = await svc.load(pid(req));
    const states = await ctx.db
      .select({ state: monitorLocationState, name: locations.name, region: locations.region })
      .from(monitorLocationState)
      .leftJoin(locations, eq(locations.id, monitorLocationState.locationId))
      .where(eq(monitorLocationState.monitorId, m.id));
    const [s24] = rows<{ total: number; up: number; avg: number | null; p50: number | null; p95: number | null; p99: number | null }>(
      await ctx.db.execute(sql`
        select count(*)::int as total, count(*) filter (where status = 'up')::int as up, avg(latency_ms)::float8 as avg,
               percentile_cont(0.5) within group (order by latency_ms)::float8 as p50,
               percentile_cont(0.95) within group (order by latency_ms)::float8 as p95,
               percentile_cont(0.99) within group (order by latency_ms)::float8 as p99
        from check_results where monitor_id = ${m.id} and created_at >= ${new Date(Date.now() - 86_400_000)}`),
    );
    const daily = async (days: number) => {
      const [r] = rows<{ total: number; up: number }>(
        await ctx.db.execute(sql`
          select coalesce(sum(total), 0)::int as total, coalesce(sum(up), 0)::int as up
          from monitor_daily_stats where monitor_id = ${m.id} and day >= ${dayString((days - 1) * 86_400_000)}`),
      );
      return r?.total ? (r.up / r.total) * 100 : null;
    };
    const [certRow] = await ctx.db
      .select({ details: checkResults.details, createdAt: checkResults.createdAt })
      .from(checkResults)
      .where(and(eq(checkResults.monitorId, m.id), gte(checkResults.createdAt, new Date(Date.now() - 7 * 86_400_000)), sql`${checkResults.details}->'cert' is not null`))
      .orderBy(desc(checkResults.createdAt))
      .limit(1);
    const [evaluation] = isTelemetryMonitorType(m.type) ? await ctx.db
      .select({ details: checkResults.details })
      .from(checkResults)
      .where(and(eq(checkResults.monitorId, m.id), eq(checkResults.locationId, QUERY_LOCATION_ID)))
      .orderBy(desc(checkResults.createdAt), desc(checkResults.id))
      .limit(1) : [];
    const [service] = m.serviceId ? await ctx.db.select({ id: services.id, name: services.name }).from(services).where(eq(services.id, m.serviceId)) : [];
    return {
      ...svc.present(m, req.user),
      ...(isTelemetryMonitorType(m.type) ? { evaluationWaitMs: evaluation?.details?.query?.waitMs ?? null } : {}),
      service: service ?? null,
      locationStates: states.map((s) => ({
        ...s.state,
        name: s.name ?? s.state.locationId,
        region: s.region ?? '',
        silent: m.enabled && m.type !== 'heartbeat' && Date.now() - (s.state.lastResultAt?.getTime() ?? 0) > staleAfterMs(m.intervalSeconds),
      })),
      uptime: { '24h': s24?.total ? (s24.up / s24.total) * 100 : null, '7d': await daily(7), '30d': await daily(30) },
      latency24h: { avg: s24?.avg ?? null, p50: s24?.p50 ?? null, p95: s24?.p95 ?? null, p99: s24?.p99 ?? null },
      cert: certRow?.details?.cert ? { ...certRow.details.cert, checkedAt: certRow.createdAt } : null,
      inMaintenance: await ctx.maintenance.isUnderMaintenance(m.id),
    };
  });

  app.post('/monitors', responder, async (req) => {
    const body = parse(createMonitorSchema, req.body);
    const m = await svc.create(req.user!, body);
    await audit(ctx, req, 'create', 'monitor', m.id, { name: m.name, type: m.type });
    return svc.present(m, req.user);
  });

  app.patch('/monitors/:id', responder, async (req) => {
    const existing = await svc.load(pid(req));
    const body = parse(updateMonitorSchema, req.body);
    const m = await svc.update(req.user!, existing, body);
    await audit(ctx, req, 'update', 'monitor', m.id, { fields: Object.keys(body) });
    return svc.present(m, req.user);
  });

  app.delete('/monitors/:id', responder, async (req) => {
    const m = await svc.load(pid(req));
    await svc.assertRemovable([m]);
    await svc.remove(m);
    await audit(ctx, req, 'delete', 'monitor', m.id, { name: m.name });
    return { ok: true };
  });

  app.post('/monitors/:id/pause', responder, async (req) => {
    const m = await svc.load(pid(req));
    await svc.pause(m, req.user!.name);
    await audit(ctx, req, 'pause', 'monitor', m.id);
    return svc.present(await svc.load(m.id), req.user);
  });

  app.post('/monitors/:id/resume', responder, async (req) => {
    const m = await svc.load(pid(req));
    await svc.resume(m, req.user!.name);
    await audit(ctx, req, 'resume', 'monitor', m.id);
    return svc.present(await svc.load(m.id), req.user);
  });

  app.post('/monitors/:id/run', responder, async (req) => {
    const m = await svc.load(pid(req));
    if (m.type === 'heartbeat') throw badRequest('Heartbeat monitors run when your job pings them');
    if (!m.enabled) throw badRequest('Resume the monitor before running it');
    return { dispatched: await engine.scheduler.runNow(m.id) };
  });

  app.post('/monitors/:id/rotate-token', responder, async (req) => {
    const m = await svc.load(pid(req));
    if (m.type !== 'heartbeat') throw badRequest('Only heartbeat monitors have push tokens');
    const [updated] = await ctx.db.update(monitors).set({ heartbeatToken: randomToken(18), updatedAt: new Date() }).where(eq(monitors.id, m.id)).returning();
    await audit(ctx, req, 'rotate_token', 'monitor', m.id);
    return svc.present(updated!, req.user);
  });

  app.get('/monitors/:id/groups', viewer, async (req) => {
    const m = await svc.load(pid(req));
    if (!isTelemetryMonitorType(m.type)) return [];
    return listMonitorGroups(ctx, m, Date.now());
  });

  app.get('/monitors/:id/results', viewer, async (req) => {
    const id = pid(req);
    const q = req.query as { limit?: string; before?: string; location?: string; status?: string };
    const limit = clampInt(q.limit, 50, 1, 500);
    const conds = [eq(checkResults.monitorId, id)];
    if (q.before) {
      const before = new Date(q.before);
      if (Number.isNaN(before.getTime())) throw badRequest('Invalid "before" timestamp');
      conds.push(lt(checkResults.createdAt, before));
    }
    if (q.location) conds.push(eq(checkResults.locationId, q.location));
    if (q.status === 'up' || q.status === 'down') conds.push(eq(checkResults.status, q.status));
    const list = await ctx.db
      .select()
      .from(checkResults)
      .where(and(...conds))
      .orderBy(desc(checkResults.createdAt))
      .limit(limit);
    return list.map((r) => ({ ...r, artifactUrl: r.artifact ? `/api/v1/artifacts/${r.artifact}` : null }));
  });

  app.get('/monitors/:id/events', viewer, async (req) => {
    const id = pid(req);
    const limit = clampInt((req.query as { limit?: string }).limit, 50, 1, 500);
    return ctx.db.select().from(monitorEvents).where(eq(monitorEvents.monitorId, id)).orderBy(desc(monitorEvents.createdAt)).limit(limit);
  });

  app.get('/monitors/:id/timeseries', viewer, async (req) => {
    const id = pid(req);
    const range = (req.query as { range?: string }).range ?? '24h';
    const spec = TIMESERIES[range];
    if (!spec) throw badRequest(`range must be one of ${Object.keys(TIMESERIES).join(', ')}`);
    const since = new Date(Date.now() - spec.ms);
    const bucket = sql.raw(`'${spec.bucket}'::interval`);
    const points = rows<Record<string, number | string | null>>(
      await ctx.db.execute(sql`
        select date_bin(${bucket}, created_at, timestamptz '2000-01-01') as t,
               avg(latency_ms)::float8 as avg,
               percentile_cont(0.95) within group (order by latency_ms)::float8 as p95,
               max(latency_ms)::int as max,
               count(*) filter (where status = 'up')::int as up,
               count(*) filter (where status = 'down')::int as down,
               avg((details->'timings'->>'dns')::float8)::float8 as dns,
               avg((details->'timings'->>'connect')::float8)::float8 as connect,
               avg((details->'timings'->>'tls')::float8)::float8 as tls,
               avg((details->'timings'->>'ttfb')::float8)::float8 as ttfb
        from check_results where monitor_id = ${id} and created_at >= ${since}
        group by 1 order by 1`),
    );
    const byLocation = rows<{ t: string; location_id: string; avg: number }>(
      await ctx.db.execute(sql`
        select date_bin(${bucket}, created_at, timestamptz '2000-01-01') as t, location_id, avg(latency_ms)::float8 as avg
        from check_results where monitor_id = ${id} and created_at >= ${since}
        group by 1, 2 order by 1`),
    );
    // Percentiles over the whole window, not averaged per bucket, so p99 reflects the real tail.
    const [lat] = rows<{ samples: number; min: number | null; avg: number | null; p50: number | null; p95: number | null; p99: number | null; max: number | null }>(
      await ctx.db.execute(sql`
        select count(latency_ms)::int as samples, min(latency_ms)::int as min, avg(latency_ms)::float8 as avg,
               percentile_cont(0.5) within group (order by latency_ms)::float8 as p50,
               percentile_cont(0.95) within group (order by latency_ms)::float8 as p95,
               percentile_cont(0.99) within group (order by latency_ms)::float8 as p99,
               max(latency_ms)::int as max
        from check_results where monitor_id = ${id} and created_at >= ${since}`),
    );
    const iso = (t: unknown) => new Date(t as string).toISOString();
    return {
      range,
      bucket: spec.bucket,
      latency: {
        samples: lat?.samples ?? 0,
        min: lat?.min ?? null,
        avg: lat?.avg ?? null,
        p50: lat?.p50 ?? null,
        p95: lat?.p95 ?? null,
        p99: lat?.p99 ?? null,
        max: lat?.max ?? null,
      },
      points: points.map((p) => ({ ...p, t: iso(p.t) })),
      byLocation: byLocation.map((p) => ({ t: iso(p.t), locationId: p.location_id, avg: p.avg })),
    };
  });
};
