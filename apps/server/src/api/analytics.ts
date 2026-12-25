// Product analytics. `analyticsRoutes` (under /api/v1/analytics): the analyses (insights, funnels and
// their drop-off explanations, retention, paths, experiments), people and groups, the event and
// property catalog, segments, saved analyses, monitors, sources and settings, plus a native intake
// (POST /api/v1/analytics/events with an ingest key) and a history import of Amplitude / Mixpanel
// exports and Segment archives (POST /api/v1/analytics/import). `analyticsRootRoutes` (at the root, public): the
// Segment-compatible tracking API under /segment/v1 (write key auth) and the analytics.js settings.
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hasRole, requireRole } from '../auth';
import type { Ctx } from '../engine/context';
import { errorMessage, HttpError, unauthorized } from '../lib/util';
import { bridgeSettings, resetRumBridge, saveBridgeSettings } from '../telemetry/analytics/bridge';
import { listEventDefs, listPropDefs, patchEventDef, patchPropDef, propValues } from '../telemetry/analytics/defs';
import { runExperiment } from '../telemetry/analytics/experiments';
import { rangeOf } from '../telemetry/analytics/filters';
import { funnelPersons, MAX_WINDOW_MINUTES, runFunnel } from '../telemetry/analytics/funnels';
import { IMPORT_FORMATS, importHistory } from '../telemetry/analytics/importer';
import { ingestMessages } from '../telemetry/analytics/ingest';
import { runInsight } from '../telemetry/analytics/insights';
import { createMonitor, deleteMonitor, getMonitor, listMonitors, previewMonitor, runMonitor, updateMonitor } from '../telemetry/analytics/monitors';
import { overview } from '../telemetry/analytics/overview';
import { runPaths } from '../telemetry/analytics/paths';
import { retentionDays } from '../telemetry/analytics/prune';
import { runRetention } from '../telemetry/analytics/retention';
import { createSaved, deleteSaved, getSaved, listSaved, SAVED_KINDS, updateSaved } from '../telemetry/analytics/saved';
import { type NormalizeOptions, parseSegmentBody } from '../telemetry/analytics/segment';
import { createSegment, deleteSegment, getSegment, listSegments, previewSegment, updateSegment } from '../telemetry/analytics/segments';
import {
  createSource,
  deleteSource,
  getSource,
  listSources,
  rotateSource,
  SOURCE_KINDS,
  sourceByWriteKey,
  updateSource,
} from '../telemetry/analytics/sources';
import type { AnalyticsSettings, AnalyticsSource, SavedKind } from '../telemetry/analytics/types';
import { getProfile, listGroups, listUsers, liveEvents, personEvents } from '../telemetry/analytics/users';
import { explainDrop } from '../telemetry/analytics/why';
import { decodeBody, type IntakeLimits, intakeLimits, parseJsonBody, registerRawBodies } from '../telemetry/intake/body';
import { authenticateIntake, authenticateKey } from '../telemetry/intake/keys';
import { countryOf, originAllowed } from '../telemetry/rum/cors';
import { TokenBucketLimiter } from '../telemetry/rum/ratelimit';
import { audit, parse, pid, type Routes, zId, zSeverity } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Segment's limits are 32 KB per message and 500 KB per batch; compressed bodies are accepted too. */
const LIMITS: IntakeLimits = { maxBodyBytes: 1024 * 1024, maxDecompressedBytes: 4 * 1024 * 1024 };

// ------------------------------------------------------------------ schemas

const RANGES = { '1h': HOUR, '24h': DAY, '7d': 7 * DAY, '14d': 14 * DAY, '30d': 30 * DAY, '90d': 90 * DAY, '180d': 180 * DAY, '365d': 365 * DAY } as const;
type RangeKey = keyof typeof RANGES;

/** Epoch milliseconds, or an ISO date. */
const zTime = z.union([z.number(), z.string().trim().min(1).max(64)]).transform((v, c) => {
  const ms = typeof v === 'number' ? v : /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(ms) || ms < 0) {
    c.addIssue({ code: 'custom', message: 'Invalid time: use epoch milliseconds or an ISO date' });
    return z.NEVER;
  }
  return ms;
});
const zKey = z.string().trim().min(1).max(200);
const zEvent = z.string().trim().min(1).max(200);
const zScalar = z.union([z.string().max(1000), z.number().finite()]);
const zFilter = z.object({
  scope: z.enum(['event', 'user']).optional(),
  key: zKey,
  op: z.enum(['eq', 'neq', 'contains', 'not_contains', 'gt', 'gte', 'lt', 'lte', 'set', 'not_set', 'in', 'not_in']),
  value: z.union([zScalar, z.boolean(), z.array(zScalar).max(200)]).optional(),
});
const zFilters = z.array(zFilter).max(25).optional();
const zBreakdown = z.object({ scope: z.enum(['event', 'user']), key: zKey }).nullable().optional();
const zMatcher = z.object({ event: zEvent, filters: zFilters, label: z.string().trim().max(200).optional() });
const zSeries = zMatcher.extend({
  math: z.enum(['total', 'uniques', 'per_user', 'sum', 'avg', 'min', 'max', 'p50', 'p90']).optional(),
  property: zKey.optional(),
});
const zInterval = z.enum(['hour', 'day', 'week', 'month']);
const zWindow = z.number().int().min(1).max(MAX_WINDOW_MINUTES);
const zOrder = z.enum(['ordered', 'strict', 'any']);
const common = {
  from: zTime.optional(),
  to: zTime.optional(),
  /** Relative range ending now (used when `from` is absent): what saved analyses store. */
  range: z.enum(Object.keys(RANGES) as [RangeKey, ...RangeKey[]]).optional(),
  filters: zFilters,
  segmentId: zId.nullable().optional(),
};

const zInsight = z.object({
  ...common,
  series: z.array(zSeries).min(1).max(10),
  interval: zInterval.optional(),
  breakdown: zBreakdown,
  breakdownLimit: z.number().int().min(1).max(50).optional(),
  formula: z.string().trim().max(500).nullable().optional(),
  compare: z.boolean().optional(),
  display: z.enum(['line', 'bar', 'area', 'table', 'number']).optional(),
});
const funnelFields = {
  ...common,
  steps: z.array(zMatcher).min(2).max(20),
  windowMinutes: zWindow.optional(),
  order: zOrder.optional(),
  breakdown: zBreakdown,
  breakdownLimit: z.number().int().min(1).max(50).optional(),
  interval: zInterval.optional(),
};
const zFunnel = z.object(funnelFields);
const zWhy = z.object({ ...funnelFields, step: z.number().int().min(0).max(18) });
const zFunnelPersons = z.object({
  ...funnelFields,
  step: z.number().int().min(0).max(19),
  status: z.enum(['converted', 'dropped', 'reached']),
  breakdownValue: z.string().max(1000).nullable().optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
const zRetention = z.object({
  ...common,
  startEvent: zMatcher,
  returnEvent: zMatcher,
  period: z.enum(['day', 'week', 'month']).optional(),
  periods: z.number().int().min(1).max(60).optional(),
  mode: z.enum(['first_time', 'recurring']).optional(),
  bounded: z.boolean().optional(),
  breakdown: zBreakdown,
});
const zPaths = z.object({
  ...common,
  start: zMatcher.nullable().optional(),
  end: zMatcher.nullable().optional(),
  depth: z.number().int().min(2).max(10).optional(),
  include: z.enum(['all', 'pageviews', 'events']).optional(),
  nodesPerStep: z.number().int().min(2).max(20).optional(),
});
const zExperiment = z.object({
  ...common,
  exposure: zMatcher,
  variantProperty: zKey,
  goal: zMatcher,
  control: z.string().trim().max(200).nullable().optional(),
  windowMinutes: zWindow.optional(),
});

const zBool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
const zLimit = (max: number) => z.coerce.number().int().min(1).max(max).optional();
const zRef = z.object({ id: z.string().trim().min(1).max(300) });

const zUsersQuery = z.object({
  q: z.string().max(200).optional(),
  segmentId: zId.optional(),
  identified: zBool.optional(),
  limit: zLimit(500),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
  sort: z.enum(['last_seen', 'first_seen', 'event_count']).optional(),
});
const zPersonEventsQuery = z.object({ before: zTime.optional(), limit: zLimit(500), name: zEvent.optional() });
const zLiveQuery = z.object({ after: z.coerce.number().int().min(0).optional(), limit: zLimit(200), sourceId: zId.optional(), name: zEvent.optional() });
const zGroupsQuery = z.object({ q: z.string().max(200).optional(), limit: zLimit(500) });

const zEventDefsQuery = z.object({ q: z.string().max(200).optional(), hidden: zBool.optional() });
const zPropDefsQuery = z.object({
  scope: z.enum(['event', 'user', 'group']).optional(),
  event: zEvent.optional(),
  q: z.string().max(200).optional(),
  hidden: zBool.optional(),
  builtins: zBool.optional(),
});
const zValuesQuery = z.object({ scope: z.enum(['event', 'user']).optional(), key: zKey, event: zEvent.optional(), q: z.string().max(200).optional(), limit: zLimit(200) });
const zEventDefPatch = z.object({
  name: zEvent,
  description: z.string().max(2000).optional(),
  verified: z.boolean().optional(),
  hidden: z.boolean().optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
});
const zPropDefPatch = z.object({
  scope: z.enum(['event', 'user', 'group']),
  event: zEvent.nullable().optional(),
  key: zKey,
  description: z.string().max(2000).optional(),
  hidden: z.boolean().optional(),
});

const zSegment = z.object({ name: z.string().trim().min(1).max(200), description: z.string().max(2000).optional(), definition: z.unknown() });
const zSegmentPatch = zSegment.partial();

const zSaved = z.object({
  kind: z.enum(SAVED_KINDS as [SavedKind, ...SavedKind[]]),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  query: z.record(z.string(), z.unknown()),
  pinned: z.boolean().optional(),
});
const zSavedPatch = zSaved.omit({ kind: true }).partial();
const zSavedQuery = z.object({ kind: z.enum(SAVED_KINDS as [SavedKind, ...SavedKind[]]).optional(), pinned: zBool.optional() });

const zMonitorQuery = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('insight'), series: zSeries, filters: zFilters, segmentId: zId.nullable().optional() }),
  z.object({
    kind: z.literal('funnel'),
    steps: z.array(zMatcher).min(2).max(20),
    windowMinutes: zWindow.optional(),
    order: zOrder.optional(),
    filters: zFilters,
    segmentId: zId.nullable().optional(),
  }),
]);
const zCondition = z.discriminatedUnion('type', [
  z.object({ type: z.literal('threshold'), op: z.enum(['below', 'above']), value: z.number().finite() }),
  z.object({ type: z.literal('change'), op: z.enum(['drop', 'rise']), pct: z.number().finite().positive().max(100_000), compareTo: z.enum(['1d', '1w']) }),
]);
const monitorFields = {
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean().optional(),
  query: zMonitorQuery,
  condition: zCondition,
  windowMinutes: z.number().int().min(1).max(30 * 1440).optional(),
  lagMinutes: z.number().int().min(0).max(1440).optional(),
  minSample: z.number().int().min(0).max(1_000_000_000).optional(),
  intervalMinutes: z.number().int().min(1).max(1440).optional(),
  action: z.enum(['notify', 'page']).optional(),
  channelIds: z.array(zId).max(20).optional(),
  serviceId: zId.nullable().optional(),
  severity: zSeverity.optional(),
};
const zMonitor = z.object(monitorFields);
const zMonitorPatch = zMonitor.partial();

const zSource = z.object({
  name: z.string().trim().min(1).max(200),
  kind: z.enum(SOURCE_KINDS).optional(),
  allowedOrigins: z.array(z.string().max(300)).max(50).optional(),
  enabled: z.boolean().optional(),
});
const zSourcePatch = zSource.partial();
const zSettings = z.object({
  bridge: z.object({ enabled: z.boolean(), excludeApps: z.array(z.string().trim().min(1).max(200)).max(200) }).partial().optional(),
});
const zImport = z.object({ format: z.enum(IMPORT_FORMATS).optional(), sourceId: zId.optional() });

/** Resolves `range` / `from` / `to` into an absolute window (default: the last 30 days). */
function withRange<T extends { from?: number; to?: number; range?: RangeKey }>(q: T, now: number): Omit<T, 'range'> & { from: number; to: number } {
  const { range, ...rest } = q;
  const window = range && rest.from === undefined ? rangeOf({ from: now - RANGES[range], to: rest.to ?? now }, now) : rangeOf(rest, now);
  return { ...rest, ...window };
}

const maskKey = (k: string) => `${k.slice(0, 8)}…${k.slice(-4)}`;

function forViewer(req: FastifyRequest, s: AnalyticsSource): AnalyticsSource {
  return hasRole(req.user, 'responder') ? s : { ...s, writeKey: maskKey(s.writeKey) };
}

function endpointsOf(baseUrl: string): AnalyticsSettings['endpoints'] {
  const base = baseUrl.replace(/\/+$/, '');
  return {
    baseUrl: base,
    apiHost: `${base.replace(/^https?:\/\//, '')}/segment/v1`,
    protocol: base.startsWith('http://') ? 'http' : 'https',
    cdnUrl: `${base}/segment`,
    batchUrl: `${base}/segment/v1/batch`,
    nativeUrl: `${base}/api/v1/analytics/events`,
    importUrl: `${base}/api/v1/analytics/import`,
  };
}

// ------------------------------------------------------------------ /api/v1/analytics

export const analyticsRoutes: Routes = async (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  app.get('/analytics/overview', viewer, async () => overview(ctx));

  app.get('/analytics/events/live', viewer, async (req) => {
    const q = parse(zLiveQuery, req.query);
    return { events: await liveEvents(ctx, q) };
  });

  // ---------------------------------------------------------------- analyses

  app.post('/analytics/insights', viewer, async (req) => {
    const now = Date.now();
    return runInsight(ctx, withRange(parse(zInsight, req.body), now), now);
  });
  app.post('/analytics/funnels', viewer, async (req) => {
    const now = Date.now();
    return runFunnel(ctx, withRange(parse(zFunnel, req.body), now), now);
  });
  app.post('/analytics/funnels/why', viewer, async (req) => {
    const now = Date.now();
    return explainDrop(ctx, withRange(parse(zWhy, req.body), now), now);
  });
  app.post('/analytics/funnels/persons', viewer, async (req) => {
    const now = Date.now();
    return funnelPersons(ctx, withRange(parse(zFunnelPersons, req.body), now), now);
  });
  app.post('/analytics/retention', viewer, async (req) => {
    const now = Date.now();
    return runRetention(ctx, withRange(parse(zRetention, req.body), now), now);
  });
  app.post('/analytics/paths', viewer, async (req) => {
    const now = Date.now();
    return runPaths(ctx, withRange(parse(zPaths, req.body), now), now);
  });
  app.post('/analytics/experiments', viewer, async (req) => {
    const now = Date.now();
    return runExperiment(ctx, withRange(parse(zExperiment, req.body), now), now);
  });

  // ---------------------------------------------------------------- people

  app.get('/analytics/users', viewer, async (req) => listUsers(ctx, parse(zUsersQuery, req.query)));
  app.get('/analytics/users/:id', viewer, async (req) => getProfile(ctx, parse(zRef, req.params).id));
  app.get('/analytics/users/:id/events', viewer, async (req) => {
    const q = parse(zPersonEventsQuery, req.query);
    return { events: await personEvents(ctx, parse(zRef, req.params).id, q) };
  });
  app.get('/analytics/groups', viewer, async (req) => ({ groups: await listGroups(ctx, parse(zGroupsQuery, req.query)) }));

  // ---------------------------------------------------------------- catalog

  app.get('/analytics/defs/events', viewer, async (req) => {
    const q = parse(zEventDefsQuery, req.query);
    return { events: await listEventDefs(ctx, { q: q.q, includeHidden: q.hidden }) };
  });
  app.get('/analytics/defs/properties', viewer, async (req) => {
    const q = parse(zPropDefsQuery, req.query);
    return { properties: await listPropDefs(ctx, { scope: q.scope, event: q.event, q: q.q, includeHidden: q.hidden, builtins: q.builtins }) };
  });
  app.get('/analytics/defs/values', viewer, async (req) => ({ values: await propValues(ctx, parse(zValuesQuery, req.query)) }));
  app.patch('/analytics/defs/events', responder, async (req) => {
    const { name, ...patch } = parse(zEventDefPatch, req.body);
    const def = await patchEventDef(ctx, name, patch);
    await audit(ctx, req, 'update', 'analytics_event', name, patch);
    return def;
  });
  app.patch('/analytics/defs/properties', responder, async (req) => {
    const { scope, event, key, ...patch } = parse(zPropDefPatch, req.body);
    const list = await patchPropDef(ctx, { scope, event, key }, patch);
    await audit(ctx, req, 'update', 'analytics_property', `${scope}:${event ? `${event}:` : ''}${key}`, patch);
    return { properties: list };
  });

  // ---------------------------------------------------------------- segments

  app.get('/analytics/segments', viewer, async () => ({ segments: await listSegments(ctx) }));
  app.get('/analytics/segments/:id', viewer, async (req) => getSegment(ctx, pid(req)));
  app.post('/analytics/segments/preview', viewer, async (req) => previewSegment(ctx, (req.body as { definition?: unknown } | null)?.definition));
  app.post('/analytics/segments', responder, async (req, reply) => {
    const body = parse(zSegment, req.body);
    const seg = await createSegment(ctx, body, req.user?.id ?? null);
    await audit(ctx, req, 'create', 'analytics_segment', seg.id, { name: seg.name });
    return reply.code(201).send(seg);
  });
  app.patch('/analytics/segments/:id', responder, async (req) => {
    const id = pid(req);
    const seg = await updateSegment(ctx, id, parse(zSegmentPatch, req.body));
    await audit(ctx, req, 'update', 'analytics_segment', id, { name: seg.name });
    return seg;
  });
  app.delete('/analytics/segments/:id', responder, async (req, reply) => {
    const id = pid(req);
    await deleteSegment(ctx, id);
    await audit(ctx, req, 'delete', 'analytics_segment', id);
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- saved analyses

  app.get('/analytics/saved', viewer, async (req) => {
    const q = parse(zSavedQuery, req.query);
    return { saved: await listSaved(ctx, { kind: q.kind ?? null, pinned: q.pinned }) };
  });
  app.get('/analytics/saved/:id', viewer, async (req) => getSaved(ctx, pid(req)));
  app.post('/analytics/saved', responder, async (req, reply) => {
    const body = parse(zSaved, req.body);
    const saved = await createSaved(ctx, body, req.user?.id ?? null);
    await audit(ctx, req, 'create', 'analytics_saved', saved.id, { kind: saved.kind, name: saved.name });
    return reply.code(201).send(saved);
  });
  app.patch('/analytics/saved/:id', responder, async (req) => {
    const id = pid(req);
    const saved = await updateSaved(ctx, id, parse(zSavedPatch, req.body), req.user!);
    await audit(ctx, req, 'update', 'analytics_saved', id, { name: saved.name });
    return saved;
  });
  app.delete('/analytics/saved/:id', responder, async (req, reply) => {
    const id = pid(req);
    await deleteSaved(ctx, id, req.user!);
    await audit(ctx, req, 'delete', 'analytics_saved', id);
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- monitors

  app.get('/analytics/monitors', viewer, async () => ({ monitors: await listMonitors(ctx) }));
  app.get('/analytics/monitors/:id', viewer, async (req) => getMonitor(ctx, pid(req)));
  app.post('/analytics/monitors/preview', viewer, async (req) => ({ points: await previewMonitor(ctx, parse(zMonitor, req.body)) }));
  app.post('/analytics/monitors', responder, async (req, reply) => {
    const m = await createMonitor(ctx, parse(zMonitor, req.body), req.user?.id ?? null);
    await audit(ctx, req, 'create', 'analytics_monitor', m.id, { name: m.name, action: m.action });
    return reply.code(201).send(m);
  });
  app.patch('/analytics/monitors/:id', responder, async (req) => {
    const id = pid(req);
    const m = await updateMonitor(ctx, id, parse(zMonitorPatch, req.body));
    await audit(ctx, req, 'update', 'analytics_monitor', id, { name: m.name, enabled: m.enabled });
    return m;
  });
  app.delete('/analytics/monitors/:id', responder, async (req, reply) => {
    const id = pid(req);
    await deleteMonitor(ctx, id);
    await audit(ctx, req, 'delete', 'analytics_monitor', id);
    return reply.code(204).send();
  });
  /** Evaluates now, with the usual effects (state, notifications, paging). */
  app.post('/analytics/monitors/:id/evaluate', responder, async (req) => runMonitor(ctx, pid(req)));

  // ---------------------------------------------------------------- sources and settings

  app.get('/analytics/sources', viewer, async (req) => ({ sources: (await listSources(ctx)).map((s) => forViewer(req, s)) }));
  app.get('/analytics/sources/:id', viewer, async (req) => forViewer(req, await getSource(ctx, pid(req))));
  app.post('/analytics/sources', admin, async (req, reply) => {
    const s = await createSource(ctx, parse(zSource, req.body), req.user?.id ?? null);
    await audit(ctx, req, 'create', 'analytics_source', s.id, { name: s.name, kind: s.kind });
    return reply.code(201).send(s);
  });
  app.patch('/analytics/sources/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(zSourcePatch, req.body);
    const s = await updateSource(ctx, id, body);
    await audit(ctx, req, 'update', 'analytics_source', id, body);
    return s;
  });
  app.post('/analytics/sources/:id/rotate', admin, async (req) => {
    const id = pid(req);
    const s = await rotateSource(ctx, id);
    await audit(ctx, req, 'rotate', 'analytics_source', id);
    return s;
  });
  app.delete('/analytics/sources/:id', admin, async (req, reply) => {
    const id = pid(req);
    await deleteSource(ctx, id);
    await audit(ctx, req, 'delete', 'analytics_source', id);
    return reply.code(204).send();
  });
  /** Sends a "Test Event" through the source, as its SDKs would. */
  app.post('/analytics/sources/:id/test', responder, async (req) => {
    const source = await getSource(ctx, pid(req));
    const now = Date.now();
    const parsed = parseSegmentBody(
      {
        type: 'track',
        event: 'Test Event',
        anonymousId: `opsvorn-test-${req.user?.id ?? 'user'}`,
        messageId: `test-${now}-${Math.random().toString(36).slice(2, 10)}`,
        properties: { source: source.name, sentBy: req.user?.name ?? null },
        context: { library: { name: 'opsvorn-test', version: '1' } },
      },
      { receivedAt: now, dedupScope: source.id },
    );
    const res = await ingestMessages(ctx, parsed.messages, { sourceId: source.id, receivedAt: now });
    return { success: true, ...res };
  });

  app.get('/analytics/settings', viewer, async (): Promise<AnalyticsSettings> => ({
    bridge: await bridgeSettings(ctx),
    retentionDays: retentionDays(),
    endpoints: endpointsOf(ctx.config.baseUrl),
  }));
  app.put('/analytics/settings', admin, async (req): Promise<AnalyticsSettings> => {
    const body = parse(zSettings, req.body);
    const before = await bridgeSettings(ctx);
    const bridge = body.bridge ? await saveBridgeSettings(ctx, { ...before, ...body.bridge }) : before;
    if (body.bridge) await audit(ctx, req, 'update', 'analytics_settings', null, { bridge });
    return { bridge, retentionDays: retentionDays(), endpoints: endpointsOf(ctx.config.baseUrl) };
  });
  /** Re-reads RUM data from the last hour on the next bridge run. */
  app.post('/analytics/settings/bridge/reset', admin, async (req) => {
    await resetRumBridge(ctx);
    await audit(ctx, req, 'reset', 'analytics_settings', null, { bridge: 'cursor' });
    return { success: true };
  });

  // ---------------------------------------------------------------- native intake

  await app.register(async (scope) => {
    registerRawBodies(scope, LIMITS);
    /** Segment-format messages (one, an array, or `{ batch }`) with an ingest key, API key or session. */
    scope.post('/analytics/events', async (req) => {
      await authenticateIntake(ctx, req);
      const now = Date.now();
      const { buffer } = await decodeBody(req, LIMITS);
      const parsed = parseSegmentBody(parseJsonBody(buffer), { receivedAt: now, dedupScope: 'api', type: 'track' });
      if (!parsed.messages.length && parsed.errors.length) throw new HttpError(400, `Invalid message: ${parsed.errors[0]}`);
      const res = await ingestMessages(ctx, parsed.messages, { sourceId: null, receivedAt: now });
      return { success: true, ...res, errors: parsed.errors.slice(0, 20) };
    });
  });

  // ---------------------------------------------------------------- history import

  await app.register(async (scope) => {
    const limits = intakeLimits();
    registerRawBodies(scope, limits);
    /** Amplitude / Mixpanel exports and Segment archives: JSON lines or a JSON array, optionally gzipped. */
    scope.post('/analytics/import', async (req) => {
      const principal = await authenticateIntake(ctx, req);
      const q = parse(zImport, req.query);
      if (q.sourceId) await getSource(ctx, q.sourceId);
      const { buffer } = await decodeBody(req, limits);
      if (!buffer.length) throw new HttpError(400, 'Request body is empty');
      const res = await importHistory(ctx, buffer.toString('utf8'), { format: q.format, sourceId: q.sourceId ?? null });
      await audit(ctx, req, 'import', 'analytics_events', q.sourceId ?? null, {
        format: res.format,
        records: res.records,
        events: res.events,
        profiles: res.profiles,
        by: principal.name,
      });
      return res;
    });
  });
};

// ------------------------------------------------------------------ Segment-compatible tracking API

const SEGMENT_PATHS: Record<string, NormalizeOptions['type'] | 'batch' | 'ignore'> = {
  track: 'track',
  t: 'track',
  page: 'page',
  p: 'page',
  screen: 'screen',
  s: 'screen',
  identify: 'identify',
  i: 'identify',
  group: 'group',
  g: 'group',
  alias: 'alias',
  a: 'alias',
  batch: 'batch',
  b: 'batch',
  import: 'batch',
  // analytics-next's own delivery metrics.
  m: 'ignore',
};

const ALLOWED_HEADERS = 'content-type, content-encoding, authorization, x-opsvorn-key';

function header(req: FastifyRequest, name: string): string | null {
  const v = req.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  return s?.trim() || null;
}

/** The write key from HTTP Basic (username, as Segment's libraries send it), X-Opsvorn-Key, Bearer or `?writeKey=`. */
function requestKey(req: FastifyRequest): string | null {
  const auth = header(req, 'authorization');
  if (auth) {
    const basic = /^basic\s+(\S+)$/i.exec(auth);
    if (basic) {
      const decoded = Buffer.from(basic[1]!, 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      const user = (i >= 0 ? decoded.slice(0, i) : decoded).trim();
      const pass = i >= 0 ? decoded.slice(i + 1).trim() : '';
      if (user || pass) return user || pass;
    }
  }
  const opsvorn = header(req, 'x-opsvorn-key');
  if (opsvorn) return opsvorn;
  const bearer = auth ? /^bearer\s+(\S+)$/i.exec(auth) : null;
  if (bearer) return bearer[1]!;
  const q = req.query as Record<string, unknown> | undefined;
  return typeof q?.writeKey === 'string' && q.writeKey.trim() ? q.writeKey.trim() : null;
}

interface Resolved {
  sourceId: string | null;
  allowedOrigins: string[];
  rateKey: string;
  browser: boolean;
}

/** The write key analytics.js and analytics-next put in the body (on the batch or each message). */
function bodyWriteKey(body: unknown): string | null {
  const pick = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const first = (list: unknown[]) => (list[0] && typeof list[0] === 'object' ? pick((list[0] as { writeKey?: unknown }).writeKey) : null);
  if (Array.isArray(body)) return first(body);
  if (!body || typeof body !== 'object') return null;
  const o = body as { writeKey?: unknown; batch?: unknown };
  return pick(o.writeKey) ?? (Array.isArray(o.batch) ? first(o.batch) : null);
}

async function resolveKey(ctx: Ctx, key: string): Promise<Resolved> {
  // Ingest keys and user API keys also work, for server-side senders.
  if (key.startsWith('vgi_') || key.startsWith('vgl_')) {
    const p = await authenticateKey(ctx, key);
    return { sourceId: null, allowedOrigins: [], rateKey: `key:${p.keyId ?? p.name}`, browser: false };
  }
  const source = await sourceByWriteKey(ctx, key);
  if (!source) throw unauthorized('Invalid write key');
  if (!source.enabled) throw new HttpError(403, 'This source is disabled');
  return { sourceId: source.id, allowedOrigins: source.allowedOrigins, rateKey: source.id, browser: source.kind === 'browser' };
}

function cors(req: FastifyRequest, reply: FastifyReply): void {
  reply.header('vary', 'Origin');
  const origin = header(req, 'origin');
  reply.header('access-control-allow-origin', origin ?? '*');
}

/** analytics-next settings (cdnURL): delivery to this server, no device-mode integrations, no metrics. */
function cdnSettings(writeKey: string, baseUrl: string) {
  const e = endpointsOf(baseUrl);
  return {
    integrations: {
      'Segment.io': {
        apiKey: writeKey,
        apiHost: e.apiHost,
        protocol: e.protocol,
        addBundledMetadata: true,
        unbundledIntegrations: [],
        bundledConfigIds: [],
        unbundledConfigIds: [],
        maybeBundledConfigIds: {},
        versionSettings: { version: '4.4.7', componentTypes: ['browser'] },
        deliveryStrategy: { strategy: 'standard', config: {} },
      },
    },
    plan: { track: { __default: { enabled: true, integrations: {} } }, identify: { __default: { enabled: true } }, group: { __default: { enabled: true } } },
    edgeFunction: {},
    analyticsNextEnabled: true,
    middlewareSettings: {},
    enabledMiddleware: {},
    metrics: { sampleRate: 0 },
    legacyVideoPluginsEnabled: false,
    remotePlugins: [],
  };
}

export const analyticsRootRoutes: Routes = (app, { ctx }) => {
  const rate = Number(process.env.OPSVORN_ANALYTICS_RATE_LIMIT) > 0 ? Number(process.env.OPSVORN_ANALYTICS_RATE_LIMIT) : 2000;
  const limiter = new TokenBucketLimiter(rate, rate * 10);
  registerRawBodies(app, LIMITS);

  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.url?.startsWith('/segment/')) cors(req, reply);
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    let status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    let message = err.message;
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      status = 413;
      message = `Request body exceeds ${Math.round(LIMITS.maxBodyBytes / 1024)} KB`;
    } else if (status >= 500 && !(err instanceof HttpError)) {
      // URLs can carry a write key: log the route pattern only.
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'segment intake'} failed: ${errorMessage(err)}`, err);
      message = 'Internal server error';
    }
    return reply.code(status).send({ success: false, error: message });
  });

  app.options('/segment/v1/:type', async (_req, reply) =>
    reply
      .header('access-control-allow-methods', 'POST, OPTIONS')
      .header('access-control-allow-headers', ALLOWED_HEADERS)
      .header('access-control-max-age', '86400')
      .code(204)
      .send(),
  );

  app.post('/segment/v1/:type', async (req, reply) => {
    const type = (req.params as { type: string }).type.toLowerCase();
    const kind = SEGMENT_PATHS[type];
    if (!kind) throw new HttpError(404, `Unknown endpoint /segment/v1/${type}`);
    if (kind === 'ignore') return { success: true };
    const now = Date.now();
    const { buffer } = await decodeBody(req, LIMITS);
    const body = parseJsonBody(buffer);
    const key = requestKey(req) ?? bodyWriteKey(body);
    if (!key) throw unauthorized('Missing write key: send it as the HTTP Basic username, in the body as "writeKey", or as ?writeKey=');
    const src = await resolveKey(ctx, key);
    if (!originAllowed(src.allowedOrigins, header(req, 'origin'))) throw new HttpError(403, 'Origin not allowed for this source');
    const { messages, errors } = parseSegmentBody(body, {
      receivedAt: now,
      dedupScope: src.sourceId ?? 'api',
      type: kind === 'batch' ? undefined : kind,
      requestUserAgent: header(req, 'user-agent'),
      requestCountry: countryOf(req.headers),
      browserSource: src.browser,
    });
    if (!messages.length) {
      if (errors.length) throw new HttpError(400, `Invalid message: ${errors[0]}`);
      return { success: true };
    }
    const wait = limiter.take(src.rateKey, messages.length, now);
    if (wait > 0) {
      reply.header('retry-after', String(wait));
      throw new HttpError(429, `Rate limit exceeded: at most ${rate} events per second per source`);
    }
    await ingestMessages(ctx, messages, { sourceId: src.sourceId, receivedAt: now });
    return { success: true };
  });

  app.get('/segment/v1/projects/:writeKey/settings', async (req, reply) => {
    const writeKey = (req.params as { writeKey: string }).writeKey;
    const source = await sourceByWriteKey(ctx, writeKey);
    if (!source || !source.enabled) throw new HttpError(404, 'Unknown write key');
    reply.header('cache-control', 'public, max-age=60').header('access-control-allow-origin', '*');
    return cdnSettings(writeKey, ctx.config.baseUrl);
  });
};
