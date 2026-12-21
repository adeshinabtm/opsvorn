// Data Streams Monitoring API under /api/v1/data-streams: the pathway map, pathways, queues and consumer
// lag, a service's streams, setup status, monitors (with a dry-run preview) and the Kafka clusters the
// server polls for offsets. JSON intake for backlog
// offsets (custom lag pollers) and Datadog-format pipeline stats accepts an ingest key, an API key or a
// session; the agent-compatible msgpack /v0.1/pipeline_stats listener calls the same ingestPipelineStats.
import { asc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { pgErrorCode } from '../db/client';
import { channels, dsmKafkaClusters, dsmMonitors, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, errorMessage, notFound } from '../lib/util';
import { parseBrokers } from '../telemetry/datastreams/kafka';
import { pollKafkaCluster, type KafkaCluster } from '../telemetry/datastreams/kafka-poller';
import { normalizeSystem } from '../telemetry/datastreams/model';
import { DSM_PERCENTILES, DSM_RULES, evaluateTarget, monitorFrom, RULE_LABELS, retireMonitorAlert, targetLabel, type DsmMonitor } from '../telemetry/datastreams/monitors';
import { ingestPipelineStats } from '../telemetry/datastreams/pipeline-stats';
import { dataStreamFilters, dataStreamsMap, listPathways, listQueues, pathwayDetail, queueDetail, serviceStreams, setupStatus } from '../telemetry/datastreams/queries';
import { loadPathways, pathwayName } from '../telemetry/datastreams/read';
import { DSM_RETENTION } from '../telemetry/datastreams/retention';
import { rows } from '../telemetry/datastreams/sql';
import '../telemetry/datastreams/agent-route';
import { writeBacklog, type BacklogPoint } from '../telemetry/datastreams/write';
import { authenticateIntake } from '../telemetry/intake/keys';
import { audit, parse, pid, zId, zSeverity, type Routes } from './helpers';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Hourly stats are kept this long; longer ranges keep their end. */
const MAX_RANGE = DSM_RETENTION.hourStatsMs;

const zText = z.string().trim().max(300);
const zQuery = z.object({
  from: z.coerce.number().finite().nonnegative().optional(),
  to: z.coerce.number().finite().nonnegative().optional(),
  env: zText.optional(),
  system: zText.optional(),
  service: zText.optional(),
  search: zText.optional(),
  all: z.enum(['1', '0', 'true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

/** Query-string range: `to` defaults to now and `from` to an hour earlier. */
function query(req: FastifyRequest) {
  const q = parse(zQuery, req.query);
  const to = q.to || Date.now();
  let from = q.from || to - HOUR;
  if (from >= to) throw badRequest('"from" must be before "to"');
  if (to - from > MAX_RANGE) from = to - MAX_RANGE;
  return {
    from,
    to,
    env: q.env || undefined,
    system: q.system ? normalizeSystem(q.system) : undefined,
    service: q.service || undefined,
    search: q.search || undefined,
    all: q.all === '1' || q.all === 'true',
    limit: q.limit,
  };
}

const HASH_RE = /^[0-9a-f]{16}$/;

function hashParam(req: FastifyRequest): string {
  const hash = String((req.params as { hash?: string }).hash ?? '').toLowerCase();
  if (!HASH_RE.test(hash)) throw badRequest('Invalid pathway hash (expected 16 hex characters)');
  return hash;
}

// ------------------------------------------------------------ monitors

const zMonitor = z.object({
  name: z.string().trim().min(1).max(200),
  rule: z.enum(DSM_RULES),
  enabled: z.boolean(),
  pathway: z.string().trim().max(32),
  system: zText,
  topic: zText,
  group: zText,
  env: zText,
  percentile: z.enum(DSM_PERCENTILES),
  windowMinutes: z.number().int().min(1).max(1440),
  critical: z.number().finite().min(0),
  warning: z.number().finite().min(0).nullable(),
  serviceId: zId.nullable(),
  channelIds: z.array(zId).max(50),
  severity: zSeverity,
  message: z.string().max(4000),
});
const zCreate = zMonitor.partial().required({ name: true, rule: true, critical: true });
const zPatch = zMonitor.partial();
const zPreview = zMonitor.partial().required({ rule: true, critical: true });

type MonitorDef = z.infer<typeof zMonitor>;

const DEFAULTS: Omit<MonitorDef, 'name' | 'rule' | 'critical'> = {
  enabled: true,
  pathway: '',
  system: '',
  topic: '',
  group: '',
  env: '',
  percentile: 'p95',
  windowMinutes: 5,
  warning: null,
  serviceId: null,
  channelIds: [],
  severity: 'high',
  message: '',
};

/** Normalizes and validates a monitor definition: a pathway or queue target that fits the rule. */
function checkDef(d: MonitorDef): MonitorDef {
  const out: MonitorDef = {
    ...d,
    pathway: d.pathway.toLowerCase(),
    system: d.system ? normalizeSystem(d.system) : '',
    channelIds: [...new Set(d.channelIds)],
  };
  if (out.pathway && !HASH_RE.test(out.pathway)) throw badRequest('Invalid pathway hash (expected 16 hex characters)');
  if (out.pathway && (out.system || out.topic || out.group)) throw badRequest('Target either a pathway or a queue (system and topic), not both');
  if (!out.pathway && !(out.system && out.topic)) throw badRequest('A target is required: a pathway hash, or a queue system and topic');
  if (out.pathway && (out.rule === 'lag_seconds' || out.rule === 'consumer_stopped')) {
    throw badRequest(`${RULE_LABELS[out.rule].label} monitors target a queue (system, topic and optionally a consumer group)`);
  }
  if (out.rule === 'throughput_drop' && (out.critical > 100 || (out.warning ?? 0) > 100)) throw badRequest('Throughput drop thresholds are percentages (0-100)');
  if (out.rule === 'consumer_stopped') out.warning = null;
  if (out.warning !== null && out.warning >= out.critical) throw badRequest('The warning threshold must be below the critical threshold');
  return out;
}

async function checkRefs(ctx: Ctx, d: MonitorDef): Promise<void> {
  if (d.serviceId) {
    const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, d.serviceId));
    if (!s) throw badRequest('Service not found');
  }
  if (d.channelIds.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, d.channelIds));
    if (found.length !== d.channelIds.length) throw badRequest('One or more notification channels do not exist');
  }
}

const defOf = (m: DsmMonitor): MonitorDef => ({
  name: m.name,
  rule: m.rule,
  enabled: m.enabled,
  pathway: m.pathway,
  system: m.system,
  topic: m.topic,
  group: m.group,
  env: m.env,
  percentile: (DSM_PERCENTILES as readonly string[]).includes(m.percentile) ? (m.percentile as MonitorDef['percentile']) : 'p95',
  windowMinutes: m.windowMinutes,
  critical: m.critical,
  warning: m.warning,
  serviceId: m.serviceId,
  channelIds: m.channelIds,
  severity: m.severity,
  message: m.message,
});

const columns = (d: MonitorDef) => ({
  name: d.name,
  rule: d.rule,
  enabled: d.enabled,
  pathway: d.pathway,
  system: d.system,
  topic: d.topic,
  groupName: d.group,
  env: d.env,
  percentile: d.percentile,
  windowMinutes: d.windowMinutes,
  critical: d.critical,
  warning: d.warning,
  serviceId: d.serviceId,
  channelIds: d.channelIds,
  severity: d.severity,
  message: d.message,
});

async function getMonitor(ctx: Ctx, id: string): Promise<DsmMonitor | null> {
  const [row] = await rows<Record<string, unknown>>(ctx.db, sql`select * from dsm_monitors where id = ${id}::uuid`);
  return row ? monitorFrom(row) : null;
}

/** Monitors with a readable target ("checkout → orders → payments", "Kafka orders (group payments-svc)"). */
async function withTargets(ctx: Ctx, list: DsmMonitor[]) {
  const pathways = await loadPathways(
    ctx.db,
    list.filter((m) => m.pathway).map((m) => m.pathway),
  );
  return list.map((m) => {
    const p = m.pathway ? pathways.get(m.pathway) : undefined;
    return { ...m, target: targetLabel(m, p ? pathwayName(p.chain) : undefined) };
  });
}

const DUPLICATE = 'A data streams monitor with this rule and target already exists';
const sameTarget = (a: MonitorDef, b: MonitorDef) =>
  a.rule === b.rule && a.pathway === b.pathway && a.system === b.system && a.topic === b.topic && a.group === b.group && a.env === b.env && a.serviceId === b.serviceId;

// ------------------------------------------------------------ kafka clusters

const zKafkaCluster = z.object({
  name: z.string().trim().min(1).max(100),
  brokers: z.string().trim().min(1).max(2000),
  env: z.string().trim().max(100),
  groups: z.array(z.string().trim().min(1).max(249)).max(100),
  topics: z.array(z.string().trim().min(1).max(249)).max(200),
  intervalSeconds: z.number().int().min(10).max(3600),
  enabled: z.boolean(),
});
const zKafkaCreate = zKafkaCluster.partial().required({ name: true, brokers: true });
const zKafkaPatch = zKafkaCluster.partial();

type KafkaDef = z.infer<typeof zKafkaCluster>;

const KAFKA_DEFAULTS: Omit<KafkaDef, 'name' | 'brokers'> = { env: '', groups: [], topics: [], intervalSeconds: 30, enabled: true };

/** Canonical host:port brokers, de-duplicated groups and topics, and at least one of either. */
function checkKafka(d: KafkaDef): KafkaDef {
  let brokers: string;
  try {
    brokers = parseBrokers(d.brokers)
      .map((b) => (b.host.includes(':') ? `[${b.host}]:${b.port}` : `${b.host}:${b.port}`))
      .join(',');
  } catch (err) {
    throw badRequest(errorMessage(err));
  }
  const groups = [...new Set(d.groups)];
  const topics = [...new Set(d.topics)];
  if (!groups.length && !topics.length) throw badRequest('Add at least one consumer group or topic');
  return { ...d, brokers, groups, topics };
}

const kafkaDefOf = (c: KafkaCluster): KafkaDef => ({
  name: c.name,
  brokers: c.brokers,
  env: c.env,
  groups: c.groups,
  topics: c.topics,
  intervalSeconds: c.intervalSeconds,
  enabled: c.enabled,
});

const kafkaView = (c: KafkaCluster) => ({
  id: c.id,
  ...kafkaDefOf(c),
  lastPollAt: c.lastPollAt ? c.lastPollAt.getTime() : null,
  lastError: c.lastError,
  createdAt: c.createdAt.getTime(),
});

async function getKafkaCluster(ctx: Ctx, id: string): Promise<KafkaCluster | null> {
  const [c] = await ctx.db.select().from(dsmKafkaClusters).where(eq(dsmKafkaClusters.id, id));
  return c ?? null;
}

// ------------------------------------------------------------ intake

const zBacklog = z.object({
  points: z
    .array(
      z.object({
        system: zText.min(1),
        topic: zText.min(1),
        group: zText.optional(),
        partition: z.number().int().min(0).max(1_000_000).optional(),
        kind: z.enum(['produce', 'commit', 'lag', 'depth', 'age']),
        env: zText.optional(),
        value: z.number().finite().min(0),
        timestamp: z.number().finite().optional(),
      }),
    )
    .min(1)
    .max(10_000),
});

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const dataStreamRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ explore

  app.get('/data-streams/filters', viewer, async (req) => dataStreamFilters(ctx, query(req)));
  app.get('/data-streams/map', viewer, async (req) => dataStreamsMap(ctx, query(req)));
  app.get('/data-streams/pathways', viewer, async (req) => listPathways(ctx, query(req)));

  app.get('/data-streams/pathways/:hash', viewer, async (req) => {
    const found = await pathwayDetail(ctx, hashParam(req), query(req));
    if (!found) throw notFound('Pathway');
    return found;
  });

  app.get('/data-streams/queues', viewer, async (req) => listQueues(ctx, query(req)));

  // The topic is the rest of the path: RabbitMQ and SNS destinations may contain slashes.
  app.get('/data-streams/queues/:system/*', viewer, async (req) => {
    const params = req.params as { system?: string; '*'?: string };
    const system = normalizeSystem(String(params.system ?? ''));
    const topic = String(params['*'] ?? '').trim();
    if (!topic) throw badRequest('A topic or queue name is required');
    const found = await queueDetail(ctx, system, topic, query(req));
    if (!found) throw notFound('Queue');
    return found;
  });

  app.get('/data-streams/services/:service', viewer, async (req) => {
    const service = String((req.params as { service?: string }).service ?? '').trim();
    if (!service || service.length > 300) throw badRequest('Invalid service');
    return serviceStreams(ctx, service, query(req));
  });

  app.get('/data-streams/setup', viewer, async () => setupStatus(ctx));

  // ------------------------------------------------------------ monitors

  app.get('/data-streams/monitors', viewer, async () => {
    const list = (await rows<Record<string, unknown>>(ctx.db, sql`select * from dsm_monitors order by name, created_at`)).map(monitorFrom);
    return { monitors: await withTargets(ctx, list) };
  });

  app.post('/data-streams/monitors/preview', viewer, async (req) => {
    const body = parse(zPreview, req.body);
    const def = checkDef({ ...DEFAULTS, name: 'preview', ...body });
    return evaluateTarget(ctx, def, Date.now());
  });

  app.post('/data-streams/monitors', responder, async (req, reply) => {
    const body = parse(zCreate, req.body);
    const def = checkDef({ ...DEFAULTS, ...body });
    await checkRefs(ctx, def);
    let id: string;
    try {
      const [row] = await ctx.db
        .insert(dsmMonitors)
        .values({ ...columns(def), createdBy: req.user?.id ?? null })
        .returning({ id: dsmMonitors.id });
      id = row!.id;
    } catch (err) {
      if (pgErrorCode(err) === '23505') throw conflict(DUPLICATE);
      throw err;
    }
    await audit(ctx, req, 'create', 'data_streams_monitor', id, { name: def.name, rule: def.rule });
    const [created] = await withTargets(ctx, [(await getMonitor(ctx, id))!]);
    return reply.code(201).send(created);
  });

  app.patch('/data-streams/monitors/:id', responder, async (req) => {
    const id = pid(req);
    const existing = await getMonitor(ctx, id);
    if (!existing) throw notFound('Data streams monitor');
    const body = parse(zPatch, req.body);
    const before = defOf(existing);
    const def = checkDef({ ...before, ...body });
    await checkRefs(ctx, def);
    // A new target or a disabled monitor drops its page; it is evaluated afresh.
    const reset = !sameTarget(before, def) || (before.enabled && !def.enabled);
    if (reset) await retireMonitorAlert(ctx, existing, def.enabled ? 'Data streams monitor changed' : 'Data streams monitor disabled');
    try {
      await ctx.db
        .update(dsmMonitors)
        .set({
          ...columns(def),
          updatedAt: new Date(),
          ...(reset ? { state: 'ok', actedState: 'ok', value: null, baseline: null, detail: null, evaluatedAt: null, changedAt: null } : {}),
        })
        .where(eq(dsmMonitors.id, id));
    } catch (err) {
      if (pgErrorCode(err) === '23505') throw conflict(DUPLICATE);
      throw err;
    }
    const changes = Object.fromEntries(
      (Object.keys(def) as Array<keyof MonitorDef>)
        .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(def[k]))
        .map((k) => [k, { from: before[k], to: def[k] }]),
    );
    if (Object.keys(changes).length) await audit(ctx, req, 'update', 'data_streams_monitor', id, changes);
    const [updated] = await withTargets(ctx, [(await getMonitor(ctx, id))!]);
    return updated;
  });

  app.delete('/data-streams/monitors/:id', responder, async (req, reply) => {
    const id = pid(req);
    const existing = await getMonitor(ctx, id);
    if (!existing) throw notFound('Data streams monitor');
    await retireMonitorAlert(ctx, existing, 'Data streams monitor deleted');
    await ctx.db.delete(dsmMonitors).where(eq(dsmMonitors.id, id));
    await audit(ctx, req, 'delete', 'data_streams_monitor', id, { name: existing.name, rule: existing.rule });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ kafka clusters (offsets polled by the server)

  app.get('/data-streams/kafka-clusters', viewer, async () => {
    const list = await ctx.db.select().from(dsmKafkaClusters).orderBy(asc(dsmKafkaClusters.name), asc(dsmKafkaClusters.createdAt));
    return { clusters: list.map(kafkaView) };
  });

  app.post('/data-streams/kafka-clusters', admin, async (req, reply) => {
    const def = checkKafka({ ...KAFKA_DEFAULTS, ...parse(zKafkaCreate, req.body) });
    const [row] = await ctx.db.insert(dsmKafkaClusters).values(def).returning();
    await audit(ctx, req, 'create', 'data_streams_kafka_cluster', row!.id, { name: def.name, brokers: def.brokers });
    return reply.code(201).send(kafkaView(row!));
  });

  app.patch('/data-streams/kafka-clusters/:id', admin, async (req) => {
    const id = pid(req);
    const existing = await getKafkaCluster(ctx, id);
    if (!existing) throw notFound('Kafka cluster');
    const before = kafkaDefOf(existing);
    const def = checkKafka({ ...before, ...parse(zKafkaPatch, req.body) });
    const changed = (Object.keys(def) as Array<keyof KafkaDef>).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(def[k]));
    // New brokers, groups or topics (or re-enabling) are polled on the next loop run with a fresh status.
    const fresh = changed.some((k) => k === 'brokers' || k === 'groups' || k === 'topics' || k === 'enabled');
    const [row] = await ctx.db
      .update(dsmKafkaClusters)
      .set({ ...def, ...(fresh ? { lastPollAt: null, lastError: null } : {}) })
      .where(eq(dsmKafkaClusters.id, id))
      .returning();
    if (changed.length) {
      await audit(ctx, req, 'update', 'data_streams_kafka_cluster', id, Object.fromEntries(changed.map((k) => [k, { from: before[k], to: def[k] }])));
    }
    return kafkaView(row!);
  });

  app.delete('/data-streams/kafka-clusters/:id', admin, async (req, reply) => {
    const id = pid(req);
    const existing = await getKafkaCluster(ctx, id);
    if (!existing) throw notFound('Kafka cluster');
    await ctx.db.delete(dsmKafkaClusters).where(eq(dsmKafkaClusters.id, id));
    await audit(ctx, req, 'delete', 'data_streams_kafka_cluster', id, { name: existing.name });
    return reply.code(204).send();
  });

  // Polls now, also when disabled, so a configuration can be tried before it is enabled.
  app.post('/data-streams/kafka-clusters/:id/poll', admin, async (req) => {
    const id = pid(req);
    const existing = await getKafkaCluster(ctx, id);
    if (!existing) throw notFound('Kafka cluster');
    const result = await pollKafkaCluster(ctx, existing);
    return { cluster: kafkaView((await getKafkaCluster(ctx, id)) ?? existing), result };
  });

  // ------------------------------------------------------------ intake

  // Offsets, lag, depth or age from a custom poller (an ingest key, an API key or a session).
  app.post('/data-streams/backlog', { bodyLimit: 4 * 1024 * 1024 }, async (req) => {
    await authenticateIntake(ctx, req);
    const body = parse(zBacklog, req.body);
    const now = Date.now();
    const points: BacklogPoint[] = body.points.map((p, i) => {
      const atMs = p.timestamp ?? now;
      if (atMs < now - DSM_RETENTION.backlogMs || atMs > now + 10 * MINUTE) {
        throw badRequest(`points[${i}].timestamp must be epoch milliseconds within the last 2 days`);
      }
      return { system: normalizeSystem(p.system), topic: p.topic, group: p.group, partition: p.partition, kind: p.kind, env: p.env, value: p.value, atMs };
    });
    const written = await writeBacklog(ctx.db, points, 'api');
    return { accepted: points.length, written };
  });

  // Datadog pipeline stats as JSON (hashes as decimal strings, sketches as base64 DDSketch protobuf).
  app.post('/data-streams/pipeline-stats', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    await authenticateIntake(ctx, req);
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw badRequest('Expected a pipeline stats payload object');
    return ingestPipelineStats(ctx, req.body);
  });
};

/** Root-level routes: none (telemetry/datastreams/agent-route.ts mounts /v0.1/pipeline_stats where tracers find their agent). */
export const dataStreamRootRoutes: Routes = () => {};
