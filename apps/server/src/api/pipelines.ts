// Observability pipelines API under /api/v1: ingest pipelines (versions, tester, samples), daily
// quotas, destinations (archives and forwarders), log rehydration, the Sensitive Data Scanner and
// the overview. Every change reloads the pipelines configuration on this node right away (other
// nodes pick it up within 15 seconds).
import crypto from 'node:crypto';
import { and, asc, desc, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import {
  channels,
  ingestPipelines,
  ingestPipelineVersions,
  ingestQuotas,
  ingestQuotaUsage,
  logRehydrations,
  logs,
  pipelineArchiveFiles,
  pipelineDestinations,
  sdsFindings,
  sdsRules,
  services,
  spans,
  users,
} from '../db/schema';
import { badRequest, conflict, notFound } from '../lib/util';
import type { MetricSeries } from '../shared/metrics';
import {
  type ArchiveFileInfo,
  type ArchiveSummary,
  DESTINATION_INFO,
  DESTINATION_TYPES,
  type DestinationInfo,
  type DestinationStatus,
  type DestinationTestResult,
  type DestinationType,
  PIPELINE_LIMITS,
  PIPELINE_SIGNALS,
  type PipelineCounts,
  type PipelineInfo,
  type PipelineProcessor,
  type PipelineSignal,
  type PipelineSnapshot,
  type PipelinesOverview,
  type PipelineVersionInfo,
  PROCESSOR_INFO,
  QUOTA_ACTIONS,
  QUOTA_GROUP_BY,
  QUOTA_UNITS,
  type QuotaHistoryDay,
  type QuotaInfo,
  type QuotaState,
  type QuotaUsageInfo,
  type RehydrationEstimate,
  type RehydrationInfo,
  SDS_ACTIONS,
  SDS_DEFAULT_TARGETS,
  SDS_LIBRARY,
  SDS_LIBRARY_BY_ID,
  type SdsFindingsSummary,
  type SdsRuleInfo,
  type SdsRuleInput,
  type SdsScanResult,
  type SdsTargets,
  utcDay,
} from '../shared/pipelines';
import type { Point } from '../shared/query';
import { type LogEntryRow, LOG_ENTRY_COLUMNS, rowToEntry } from '../telemetry/logs/entry';
import { clampRange, logWhere, parseLogQuery } from '../telemetry/logs/fields';
import { queryMetricSeries } from '../telemetry/metrics/query';
import { LOCAL_ARCHIVE_REFUSED } from '../telemetry/pipelines/archives/store';
import { archiveLocation, DestinationConfigError, maskSecrets, parseDestinationConfig, storeSecrets } from '../telemetry/pipelines/destinations/config';
import { buildSink, type DestinationRow } from '../telemetry/pipelines/destinations/manager';
import { errorText } from '../telemetry/pipelines/destinations/queue';
import { adapterFor, PipelineConfigError } from '../telemetry/pipelines/fields';
import { compilePipeline } from '../telemetry/pipelines/processors';
import { compileQuota, quotaUsed } from '../telemetry/pipelines/quotas';
import { cancelRehydration, deleteRehydration, estimateRehydration, rehydrationWindow, toRehydrationInfo } from '../telemetry/pipelines/rehydrate';
import { closePipelines } from '../telemetry/pipelines/runtime';
import { type CompiledSdsRule, compileSdsRule, scanSample } from '../telemetry/pipelines/sds';
import { getPipelinesConfig, invalidatePipelinesConfig, pipelinesState } from '../telemetry/pipelines/state';
import { testPipeline } from '../telemetry/pipelines/tester';
import { spanWhere } from '../telemetry/traces/spans';
import { audit, clampInt, parse, pid, rows, type Routes, zId } from './helpers';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const MAX_VERSIONS = 50;
const MAX_ACTIVE_REHYDRATIONS = 10;
const TEST_TIMEOUT_MS = 10_000;

type PipelineRow = typeof ingestPipelines.$inferSelect;
type QuotaRow = typeof ingestQuotas.$inferSelect;
type RuleRow = typeof sdsRules.$inferSelect;

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string | Date).toISOString());
const n = (v: unknown) => Number(v ?? 0) || 0;

/** Turns configuration errors from the engine into 400 responses. */
function configError(err: unknown): never {
  if (err instanceof PipelineConfigError || err instanceof DestinationConfigError) throw badRequest(err.message);
  throw err;
}

/** JSON with sorted keys (jsonb does not keep key order), to tell whether anything changed. */
function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(o)
        .sort()
        .map((k) => [k, stable(o[k])]),
    );
  }
  return v;
}
const sameJson = (a: unknown, b: unknown) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));

// ---------------------------------------------------------------- validation

const zSignal = z.enum(PIPELINE_SIGNALS);
const zQuery = z.string().max(2000);
const zField = z.string().trim().min(1).max(200);
const zStringMap = z
  .record(z.string().trim().min(1).max(200), z.string().max(1000))
  .refine((m) => Object.keys(m).length <= 50, 'At most 50 entries');

const processorBase = {
  id: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Processor ids may only contain letters, digits, _ and - (at most 64 characters)')
    .optional(),
  name: z.string().trim().max(100).optional(),
  enabled: z.boolean().optional(),
  query: zQuery.optional(),
};

const zProcessor = z.discriminatedUnion('type', [
  z.object({
    ...processorBase,
    type: z.literal('exclusion'),
    keepPercent: z.number().min(0).max(100).optional(),
    keepErrors: z.boolean().optional(),
    sampleBy: z.string().trim().max(200).optional(),
  }),
  z.object({ ...processorBase, type: z.literal('dedupe'), fields: z.array(zField).max(20).optional(), windowSeconds: z.number().int().min(1).max(86_400).optional() }),
  z.object({
    ...processorBase,
    type: z.literal('throttle'),
    limit: z.number().int().min(0).max(1_000_000_000).optional(),
    windowSeconds: z.number().int().min(1).max(86_400).optional(),
    groupBy: z.array(zField).max(5).optional(),
  }),
  z.object({ ...processorBase, type: z.literal('add_fields'), tags: zStringMap.optional(), attributes: zStringMap.optional(), override: z.boolean().optional() }),
  z.object({ ...processorBase, type: z.literal('remove_fields'), fields: z.array(zField).min(1, 'List at least one field').max(50) }),
  z.object({ ...processorBase, type: z.literal('rename_field'), from: zField, to: zField, keepSource: z.boolean().optional(), override: z.boolean().optional() }),
  z.object({ ...processorBase, type: z.literal('truncate'), maxMessageLength: z.number().int().min(16).max(1_000_000).optional() }),
  z.object({
    ...processorBase,
    type: z.literal('generate_metrics'),
    metric: z.string().trim().min(1).max(200),
    measure: z.enum(['count', 'sum', 'distribution']).optional(),
    field: z.string().trim().max(200).optional(),
    groupBy: z.array(zField).max(8).optional(),
  }),
]);
type ProcessorInput = z.infer<typeof zProcessor>;

const zProcessors = z.array(zProcessor).max(PIPELINE_LIMITS.maxProcessors);

const zPipelineCreate = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(1000).optional(),
  signal: zSignal.optional(),
  filter: zQuery.optional(),
  enabled: z.boolean().optional(),
  processors: zProcessors.optional(),
});
const zPipelinePatch = zPipelineCreate.partial().extend({ note: z.string().trim().max(200).optional() });
const zReorder = z.object({ ids: z.array(z.string().uuid()).max(1000) });

const zRangeQuery = z.object({ from: z.coerce.number().optional(), to: z.coerce.number().optional() });

const zSamplesQuery = z.object({
  signal: zSignal.optional(),
  query: zQuery.optional(),
  from: z.coerce.number().optional(),
  to: z.coerce.number().optional(),
  limit: z.coerce.number().optional(),
});

const zTestRequest = z.object({
  pipeline: z.object({
    id: z.string().max(64).optional(),
    name: z.string().max(100).optional(),
    signal: zSignal.optional(),
    filter: zQuery.optional(),
    processors: zProcessors.optional(),
  }),
  /** Samples to run; without them, recent stored events matching `query` (default: the filter). */
  events: z.array(z.unknown()).max(PIPELINE_LIMITS.maxTestEvents).optional(),
  query: zQuery.optional(),
  from: z.number().optional(),
  to: z.number().optional(),
  limit: z.number().optional(),
  /** Run the enabled scanner rules first, as ingestion does (default true). */
  applyScanner: z.boolean().optional(),
});

const zQuotaCreate = z.object({
  name: z.string().trim().min(1).max(100),
  signal: zSignal.optional(),
  query: zQuery.optional(),
  groupBy: z.enum(QUOTA_GROUP_BY).optional(),
  unit: z.enum(QUOTA_UNITS).optional(),
  dailyLimit: z.number().int().positive().max(1e15),
  warnPercent: z.number().int().min(1).max(100).optional(),
  action: z.enum(QUOTA_ACTIONS).optional(),
  samplePercent: z.number().int().min(0).max(100).optional(),
  channelIds: z.array(zId).max(20).optional(),
  serviceId: zId.nullable().optional(),
  enabled: z.boolean().optional(),
});
const zQuotaPatch = zQuotaCreate.partial();

const zTargets = z.object({
  message: z.boolean().optional(),
  attributes: z.enum(['all', 'paths', 'none']).optional(),
  paths: z.array(zField).max(50).optional(),
  tags: z.boolean().optional(),
});

const zRuleCreate = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(1000).optional(),
  libraryId: z.string().max(64).nullable().optional(),
  pattern: z.string().max(PIPELINE_LIMITS.maxPatternLength).optional(),
  keywords: z.array(z.string().trim().min(1).max(100)).max(PIPELINE_LIMITS.maxKeywords).optional(),
  proximity: z.number().int().min(1).max(200).optional(),
  signals: z.array(zSignal).min(1).max(2).optional(),
  scope: zQuery.optional(),
  targets: zTargets.optional(),
  action: z.enum(SDS_ACTIONS).optional(),
  replacement: z.string().max(200).optional(),
  maskKeep: z.number().int().min(0).max(32).optional(),
  enabled: z.boolean().optional(),
});
const zRulePatch = zRuleCreate.partial();
const zScanText = z.string().max(PIPELINE_LIMITS.maxScanLength);

const zDestinationCreate = z.object({
  name: z.string().trim().min(1).max(100),
  type: z.enum(DESTINATION_TYPES),
  signal: zSignal.optional(),
  query: zQuery.optional(),
  includeDropped: z.boolean().optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  secrets: z.record(z.string(), z.unknown()).optional(),
});
const zDestinationPatch = zDestinationCreate.omit({ type: true }).partial();
const zDestinationDraft = zDestinationCreate.extend({ name: z.string().max(100).optional(), id: zId.optional() });

const zRehydrationCreate = z.object({
  name: z.string().trim().max(100).optional(),
  destinationId: zId,
  from: z.number(),
  to: z.number(),
  query: zQuery.optional(),
  onlyDropped: z.boolean().optional(),
  maxEvents: z.number().int().min(1).max(PIPELINE_LIMITS.maxRehydrationEvents).optional(),
  expiresInDays: z.number().int().min(1).max(PIPELINE_LIMITS.maxRehydrationExpiryDays).optional(),
});

// ---------------------------------------------------------------- pipelines

function newProcessorId(type: string, taken: Set<string>): string {
  let id: string;
  do id = `${type.replace(/_/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  while (taken.has(id));
  taken.add(id);
  return id;
}

/** Complete processors (ids, names and defaults filled in). Given ids are kept, so counters and state carry over. */
function toProcessors(list: ProcessorInput[]): PipelineProcessor[] {
  const taken = new Set<string>();
  for (const p of list) {
    if (!p.id) continue;
    if (taken.has(p.id)) throw badRequest(`Duplicate processor id "${p.id}"`);
    taken.add(p.id);
  }
  return list.map((p): PipelineProcessor => {
    const base = { id: p.id ?? newProcessorId(p.type, taken), name: p.name?.trim() || PROCESSOR_INFO[p.type].label, enabled: p.enabled ?? true, query: p.query?.trim() ?? '' };
    switch (p.type) {
      case 'exclusion':
        return { ...base, type: p.type, keepPercent: p.keepPercent ?? 0, keepErrors: p.keepErrors ?? false, sampleBy: p.sampleBy ?? '' };
      case 'dedupe':
        return { ...base, type: p.type, fields: p.fields ?? [], windowSeconds: p.windowSeconds ?? 60 };
      case 'throttle':
        return { ...base, type: p.type, limit: p.limit ?? 100, windowSeconds: p.windowSeconds ?? 60, groupBy: p.groupBy ?? [] };
      case 'add_fields':
        return { ...base, type: p.type, tags: p.tags ?? {}, attributes: p.attributes ?? {}, override: p.override ?? false };
      case 'remove_fields':
        return { ...base, type: p.type, fields: p.fields };
      case 'rename_field':
        return { ...base, type: p.type, from: p.from, to: p.to, keepSource: p.keepSource ?? false, override: p.override ?? false };
      case 'truncate':
        return { ...base, type: p.type, maxMessageLength: p.maxMessageLength ?? 2048 };
      case 'generate_metrics':
        return { ...base, type: p.type, metric: p.metric, measure: p.measure ?? 'count', field: p.field ?? '', groupBy: p.groupBy ?? [] };
    }
  });
}

/** Compiles a pipeline the way ingestion will (every processor, disabled ones too). */
function checkPipeline(s: PipelineSnapshot, id = 'draft'): void {
  const def = { id, name: s.name, signal: s.signal, filter: s.filter, enabled: true, processors: s.processors };
  try {
    if (s.signal === 'logs') compilePipeline(def, adapterFor('logs'));
    else compilePipeline(def, adapterFor('spans'));
  } catch (err) {
    configError(err);
  }
}

const snapshotOf = (r: PipelineRow): PipelineSnapshot => ({
  name: r.name,
  description: r.description,
  signal: r.signal as PipelineSignal,
  filter: r.filter,
  enabled: r.enabled,
  processors: r.processors ?? [],
});

const toPipelineInfo = (r: PipelineRow): PipelineInfo => ({
  id: r.id,
  ...snapshotOf(r),
  position: r.position,
  version: r.version,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

const toVersionInfo = (v: typeof ingestPipelineVersions.$inferSelect): PipelineVersionInfo => ({
  id: v.id,
  version: v.version,
  note: v.note,
  actorName: v.actorName,
  createdAt: v.createdAt.toISOString(),
  snapshot: v.snapshot,
});

// ---------------------------------------------------------------- quotas

interface UsageRow {
  quota_id: string;
  key: string;
  events: number;
  bytes: number;
  dropped_events: number;
  dropped_bytes: number;
  warned_at: unknown;
  exceeded_at: unknown;
}

function toQuotaInfo(q: QuotaRow, usageRows: UsageRow[], day: string): QuotaInfo {
  const usage: QuotaUsageInfo[] = usageRows.map((r) => {
    const counts = { events: n(r.events), bytes: n(r.bytes) };
    const used = quotaUsed(q.unit, counts);
    return {
      key: r.key,
      ...counts,
      droppedEvents: n(r.dropped_events),
      droppedBytes: n(r.dropped_bytes),
      used,
      percent: q.dailyLimit > 0 ? (used / q.dailyLimit) * 100 : 0,
      warnedAt: iso(r.warned_at),
      exceededAt: iso(r.exceeded_at),
    };
  });
  const state: QuotaState = usage.some((u) => u.exceededAt || u.used >= q.dailyLimit)
    ? 'exceeded'
    : usage.some((u) => u.warnedAt || u.percent >= q.warnPercent)
      ? 'warning'
      : 'ok';
  return {
    id: q.id,
    name: q.name,
    signal: q.signal as PipelineSignal,
    query: q.query,
    groupBy: q.groupBy as QuotaInfo['groupBy'],
    unit: q.unit as QuotaInfo['unit'],
    dailyLimit: q.dailyLimit,
    warnPercent: q.warnPercent,
    action: q.action as QuotaInfo['action'],
    samplePercent: q.samplePercent,
    channelIds: q.channelIds ?? [],
    serviceId: q.serviceId,
    enabled: q.enabled,
    createdAt: q.createdAt.toISOString(),
    updatedAt: q.updatedAt.toISOString(),
    day,
    usage,
    state,
    resetsAt: new Date(Date.parse(`${day}T00:00:00Z`) + DAY).toISOString(),
  };
}

// ---------------------------------------------------------------- sensitive data scanner

const ruleSnapshot = (r: RuleRow): SdsRuleInput => ({
  name: r.name,
  description: r.description,
  libraryId: r.libraryId,
  pattern: r.pattern,
  keywords: r.keywords ?? [],
  proximity: r.proximity,
  signals: (r.signals ?? []) as PipelineSignal[],
  scope: r.scope,
  targets: { ...SDS_DEFAULT_TARGETS, ...(r.targets ?? {}) },
  action: r.action as SdsRuleInput['action'],
  replacement: r.replacement,
  maskKeep: r.maskKeep,
  enabled: r.enabled,
});

const toRuleInfo = (r: RuleRow, findings24h: number): SdsRuleInfo => ({
  id: r.id,
  ...ruleSnapshot(r),
  position: r.position,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
  findings24h,
});

/** A complete rule from a create or patch body (library defaults filled in). Throws 400 when unusable. */
function buildRule(input: z.infer<typeof zRulePatch>, existing: SdsRuleInput | null, secret: string): SdsRuleInput {
  const libraryId = input.libraryId !== undefined ? input.libraryId || null : (existing?.libraryId ?? null);
  const lib = libraryId ? SDS_LIBRARY_BY_ID[libraryId] : undefined;
  if (libraryId && !lib) throw badRequest(`Unknown library pattern "${libraryId}"`);
  const libraryChanged = existing !== null && existing.libraryId !== libraryId;
  const targets: SdsTargets = { ...SDS_DEFAULT_TARGETS, ...(existing?.targets ?? {}), ...(input.targets ?? {}) };
  targets.paths = [...new Set(targets.paths.map((p) => p.trim()).filter(Boolean))];
  if (!targets.message && targets.attributes === 'none' && !targets.tags) throw badRequest('Scan at least one of the message, attributes or tags');
  if (targets.attributes === 'paths' && !targets.paths.length) throw badRequest('List the attribute paths to scan');
  const pick = <K extends keyof SdsRuleInput>(k: K, fallback: SdsRuleInput[K]): SdsRuleInput[K] =>
    (input[k as keyof typeof input] as SdsRuleInput[K] | undefined) ?? (existing && !libraryChanged ? existing[k] : fallback);
  const rule: SdsRuleInput = {
    name: input.name ?? existing?.name ?? '',
    description: (input.description ?? existing?.description ?? '').trim(),
    libraryId,
    pattern: lib ? '' : (input.pattern ?? existing?.pattern ?? '').trim(),
    keywords: [...new Set((input.keywords ?? existing?.keywords ?? []).map((k) => k.trim()).filter(Boolean))],
    proximity: input.proximity ?? existing?.proximity ?? 40,
    signals: [...new Set(input.signals ?? existing?.signals ?? ['logs', 'spans'])] as PipelineSignal[],
    scope: (input.scope ?? existing?.scope ?? '').trim(),
    targets,
    action: pick('action', lib?.defaultAction ?? 'redact'),
    replacement: pick('replacement', lib?.defaultReplacement ?? '[REDACTED]'),
    maskKeep: input.maskKeep ?? existing?.maskKeep ?? 4,
    enabled: input.enabled ?? existing?.enabled ?? true,
  };
  if (!rule.name) throw badRequest('A name is required');
  try {
    compileSdsRule({ id: 'draft', ...rule }, secret);
  } catch (err) {
    configError(err);
  }
  return rule;
}

// ---------------------------------------------------------------- destinations

interface DestinationInput {
  name: string;
  type: DestinationType;
  signal?: PipelineSignal;
  query?: string;
  includeDropped?: boolean;
  enabled?: boolean;
  config?: Record<string, unknown>;
  secrets?: Record<string, unknown>;
}

type PreparedDestination = Pick<DestinationRow, 'name' | 'kind' | 'type' | 'signal' | 'query' | 'includeDropped' | 'enabled' | 'config' | 'secrets'>;

// ---------------------------------------------------------------- overview

const OVERVIEW_QUERIES = {
  received: 'sum:pipelines.events.received{*} by {signal}.as_count()',
  stored: 'sum:pipelines.events.stored{*} by {signal}.as_count()',
  dropped: 'sum:pipelines.events.dropped{*} by {signal}.as_count()',
  redacted: 'sum:pipelines.events.redacted{*}.as_count()',
  findings: 'sum:pipelines.sds.findings{*} by {rule_id}.as_count()',
  pipelineIn: 'sum:pipelines.pipeline.events_in{*} by {pipeline_id}.as_count()',
  pipelineOut: 'sum:pipelines.pipeline.events_out{*} by {pipeline_id}.as_count()',
  pipelineDropped: 'sum:pipelines.pipeline.events_dropped{*} by {pipeline_id}.as_count()',
  processorMatched: 'sum:pipelines.processor.matched{*} by {pipeline_id,processor_id}.as_count()',
  processorDropped: 'sum:pipelines.processor.dropped{*} by {pipeline_id,processor_id}.as_count()',
  quotaDropped: 'sum:pipelines.quota.dropped{*} by {quota_id}.as_count()',
  destinationEvents: 'sum:pipelines.destination.events{*} by {destination_id,type,outcome}.as_count()',
  destinationFailed: 'sum:pipelines.destination.failed_batches{*} by {destination_id}.as_count()',
  errors: 'sum:pipelines.errors{*}.as_count()',
} as const;
type OverviewKey = keyof typeof OVERVIEW_QUERIES;

const seriesTotal = (list: MetricSeries[]) => list.reduce((sum, s) => sum + (s.stats.sum ?? 0), 0);

function totalsBy(list: MetricSeries[], key: (group: Record<string, string>) => string | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of list) {
    const k = key(s.group);
    if (k) out[k] = (out[k] ?? 0) + (s.stats.sum ?? 0);
  }
  return out;
}

/** Sums series point by point on the range's grid (missing buckets count as zero). */
function sumPoints(list: MetricSeries[], grid: number[]): Point[] {
  const sums = new Map<number, number>(grid.map((t) => [t, 0]));
  for (const s of list) for (const [t, v] of s.points) if (v !== null && sums.has(t)) sums.set(t, sums.get(t)! + v);
  return grid.map((t) => [t, sums.get(t) ?? 0]);
}

// ---------------------------------------------------------------- routes

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const pipelineRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // Live destinations hold sockets and timers: stop them with the server.
  app.addHook('onClose', async () => closePipelines(ctx, 2000));

  const changed = () => invalidatePipelinesConfig(ctx);
  const actor = (req: FastifyRequest) => ({ actorId: req.user?.id ?? null, actorName: req.user?.name ?? req.user?.email ?? null });

  // ------------------------------------------------------------ pipelines

  async function loadPipeline(id: string): Promise<PipelineRow> {
    const [row] = await ctx.db.select().from(ingestPipelines).where(eq(ingestPipelines.id, id));
    if (!row) throw notFound('Pipeline');
    return row;
  }

  async function listPipelines(): Promise<PipelineInfo[]> {
    const list = await ctx.db.select().from(ingestPipelines).orderBy(asc(ingestPipelines.position), asc(ingestPipelines.createdAt));
    return list.map(toPipelineInfo);
  }

  /** Saves a new version (unless nothing changed). 409 when someone else saved in between. */
  async function saveVersion(req: FastifyRequest, row: PipelineRow, next: PipelineSnapshot, note: string): Promise<PipelineRow> {
    if (sameJson(snapshotOf(row), next)) return row;
    const version = row.version + 1;
    const saved = await ctx.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(ingestPipelines)
        .set({ ...next, version, updatedAt: new Date() })
        .where(and(eq(ingestPipelines.id, row.id), eq(ingestPipelines.version, row.version)))
        .returning();
      if (!updated) throw conflict('The pipeline was changed by someone else meanwhile; reload it and try again');
      await tx.insert(ingestPipelineVersions).values({ pipelineId: row.id, version, snapshot: next, note, ...actor(req) });
      await tx.delete(ingestPipelineVersions).where(and(eq(ingestPipelineVersions.pipelineId, row.id), lte(ingestPipelineVersions.version, version - MAX_VERSIONS)));
      return updated;
    });
    changed();
    return saved;
  }

  app.get('/pipelines', viewer, async () => listPipelines());

  app.post('/pipelines', admin, async (req, reply) => {
    const body = parse(zPipelineCreate, req.body);
    const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(ingestPipelines);
    if (n(count?.n) >= PIPELINE_LIMITS.maxPipelines) throw badRequest(`At most ${PIPELINE_LIMITS.maxPipelines} pipelines`);
    const snap: PipelineSnapshot = {
      name: body.name,
      description: body.description?.trim() ?? '',
      signal: body.signal ?? 'logs',
      filter: body.filter?.trim() ?? '',
      enabled: body.enabled ?? true,
      processors: toProcessors(body.processors ?? []),
    };
    checkPipeline(snap);
    const [pos] = await ctx.db.select({ max: sql<number>`coalesce(max(${ingestPipelines.position}), -1)::int` }).from(ingestPipelines);
    const row = await ctx.db.transaction(async (tx) => {
      const [r] = await tx
        .insert(ingestPipelines)
        .values({ ...snap, position: n(pos?.max ?? -1) + 1, version: 1, createdBy: req.user?.id ?? null })
        .returning();
      await tx.insert(ingestPipelineVersions).values({ pipelineId: r!.id, version: 1, snapshot: snap, note: 'created', ...actor(req) });
      return r!;
    });
    changed();
    await audit(ctx, req, 'pipeline.create', 'ingest_pipeline', row.id, { name: row.name, signal: row.signal });
    return reply.code(201).send(toPipelineInfo(row));
  });

  app.post('/pipelines/reorder', admin, async (req) => {
    const { ids } = parse(zReorder, req.body);
    if (new Set(ids).size !== ids.length) throw badRequest('Duplicate pipeline ids');
    const current = await ctx.db.select({ id: ingestPipelines.id }).from(ingestPipelines).orderBy(asc(ingestPipelines.position), asc(ingestPipelines.createdAt));
    const known = new Set(current.map((p) => p.id));
    const missing = ids.find((id) => !known.has(id));
    if (missing) throw badRequest(`Pipeline ${missing} does not exist`);
    const listed = new Set(ids);
    const order = [...ids, ...current.map((p) => p.id).filter((id) => !listed.has(id))];
    await ctx.db.transaction(async (tx) => {
      for (const [position, id] of order.entries()) await tx.update(ingestPipelines).set({ position }).where(eq(ingestPipelines.id, id));
    });
    changed();
    await audit(ctx, req, 'pipeline.reorder', 'ingest_pipeline', null, { ids: order });
    return listPipelines();
  });

  /** Recent stored events, as tester samples (logs: intake records; spans: camelCase spans). */
  async function loadSamples(signal: PipelineSignal, query: string, from: number, to: number, limit: number): Promise<Array<Record<string, unknown>>> {
    const range = clampRange(from, to);
    const compact = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
    if (signal === 'logs') {
      const found = (await ctx.db
        .select(LOG_ENTRY_COLUMNS)
        .from(logs)
        .where(logWhere(parseLogQuery(query), range))
        .orderBy(desc(logs.ts), desc(logs.id))
        .limit(limit)) as LogEntryRow[];
      return found.map(rowToEntry).map(({ id: _id, fingerprint: _fingerprint, ...e }) => compact(e as unknown as Record<string, unknown>));
    }
    const found = await ctx.db
      .select({
        traceId: spans.traceId,
        spanId: spans.spanId,
        parentSpanId: spans.parentSpanId,
        service: spans.service,
        name: spans.name,
        resource: spans.resource,
        kind: spans.kind,
        startTime: spans.startTime,
        durationMs: spans.durationMs,
        status: spans.status,
        statusMessage: spans.statusMessage,
        env: spans.env,
        host: spans.host,
        version: spans.version,
        attributes: spans.attributes,
        resourceAttributes: spans.resourceAttributes,
        events: spans.events,
      })
      .from(spans)
      .where(spanWhere({ query, from: range.from, to: range.to }))
      .orderBy(desc(spans.startTime))
      .limit(limit);
    return found.map(({ startTime, ...s }) => compact({ timestamp: startTime.toISOString(), ...s, events: s.events?.length ? s.events : undefined }));
  }

  app.get('/pipelines/samples', viewer, async (req) => {
    const q = parse(zSamplesQuery, req.query);
    const now = Date.now();
    const events = await loadSamples(q.signal ?? 'logs', q.query ?? '', q.from ?? now - DAY, q.to ?? now + 1, clampInt(q.limit, 10, 1, PIPELINE_LIMITS.maxTestEvents));
    return { events };
  });

  app.post('/pipelines/test', viewer, async (req) => {
    const body = parse(zTestRequest, req.body);
    const signal = body.pipeline.signal ?? 'logs';
    const draft = {
      id: body.pipeline.id,
      name: body.pipeline.name?.trim() || 'Draft',
      signal,
      filter: body.pipeline.filter?.trim() ?? '',
      processors: toProcessors(body.pipeline.processors ?? []),
    };
    const now = Date.now();
    const samples = body.events?.length
      ? body.events
      : await loadSamples(signal, body.query ?? draft.filter, body.from ?? now - DAY, body.to ?? now + 1, clampInt(body.limit, 10, 1, 50));
    const rules: CompiledSdsRule[] = body.applyScanner === false ? [] : (await getPipelinesConfig(ctx))[signal].rules;
    try {
      return testPipeline(draft, samples, rules, now);
    } catch (err) {
      return configError(err);
    }
  });

  app.get('/pipelines/overview', viewer, async (req): Promise<PipelinesOverview> => {
    const q = parse(zRangeQuery, req.query);
    const to = q.to ?? Date.now();
    const from = q.from ?? to - DAY;
    if (!(to > from)) throw badRequest('to must be after from');
    if (to - from > 31 * DAY) throw badRequest('The time range is at most 31 days');
    const step = pickOverviewStep(to - from);
    const cfg = await getPipelinesConfig(ctx);
    const warnings: string[] = cfg.issues.map((i) => `${i.kind === 'rule' ? 'Scanner rule' : i.kind[0]!.toUpperCase() + i.kind.slice(1)} "${i.name}" is not applied: ${i.message}`);
    let gridStep = step;
    // Metric queries replace a still-filling last bucket with the previous complete window (smooth
    // live graphs), which would hide the newest events from these totals. Reading one bucket past
    // "now" keeps the partial bucket as it is; the extra (empty) bucket is not on the grid below.
    const now = Date.now();
    const queryTo = to > now - step ? Math.max(to, (Math.floor(now / step) + 1) * step + 1) : to;
    const results = {} as Record<OverviewKey, MetricSeries[]>;
    await Promise.all(
      (Object.keys(OVERVIEW_QUERIES) as OverviewKey[]).map(async (key) => {
        try {
          const res = await queryMetricSeries(ctx, { query: OVERVIEW_QUERIES[key], from, to: queryTo, step, maxSeries: 500 });
          gridStep = res.step;
          results[key] = res.series;
        } catch (err) {
          results[key] = [];
          if (!warnings.some((w) => w.startsWith('Could not read'))) warnings.push(`Could not read the pipeline metrics: ${errorText(err)}`);
        }
      }),
    );
    const start = Math.floor(from / gridStep) * gridStep;
    const grid: number[] = [];
    for (let t = start; t < to && grid.length < 2000; t += gridStep) grid.push(t);

    const bySignal = Object.fromEntries(PIPELINE_SIGNALS.map((s) => [s, { received: 0, stored: 0, dropped: 0 }])) as PipelinesOverview['bySignal'];
    for (const [key, field] of [
      ['received', 'received'],
      ['stored', 'stored'],
      ['dropped', 'dropped'],
    ] as const) {
      for (const [signal, v] of Object.entries(totalsBy(results[key], (g) => g.signal ?? null))) {
        if (signal in bySignal) bySignal[signal as PipelineSignal][field] += v;
      }
    }

    const pipelines: Record<string, PipelineCounts> = {};
    const pipelineCell = (id: string) => (pipelines[id] ??= { in: 0, out: 0, dropped: 0 });
    for (const [key, field] of [
      ['pipelineIn', 'in'],
      ['pipelineOut', 'out'],
      ['pipelineDropped', 'dropped'],
    ] as const) {
      for (const [id, v] of Object.entries(totalsBy(results[key], (g) => g.pipeline_id ?? null))) pipelineCell(id)[field] += v;
    }

    const processors: PipelinesOverview['processors'] = {};
    const processorKey = (g: Record<string, string>) => (g.pipeline_id && g.processor_id ? `${g.pipeline_id}/${g.processor_id}` : null);
    for (const [id, v] of Object.entries(totalsBy(results.processorMatched, processorKey))) (processors[id] ??= { matched: 0, dropped: 0 }).matched += v;
    for (const [id, v] of Object.entries(totalsBy(results.processorDropped, processorKey))) (processors[id] ??= { matched: 0, dropped: 0 }).dropped += v;

    const destinations: PipelinesOverview['destinations'] = {};
    let forwarded = 0;
    let archived = 0;
    for (const s of results.destinationEvents) {
      const id = s.group.destination_id;
      if (!id) continue;
      const d = (destinations[id] ??= { sent: 0, failed: 0, dropped: 0 });
      const v = s.stats.sum ?? 0;
      if (s.group.outcome === 'sent') {
        d.sent += v;
        if (s.group.type === 'local' || s.group.type === 's3') archived += v;
        else forwarded += v;
      } else d.dropped += v;
    }
    for (const [id, v] of Object.entries(totalsBy(results.destinationFailed, (g) => g.destination_id ?? null))) (destinations[id] ??= { sent: 0, failed: 0, dropped: 0 }).failed += v;

    const quotas: PipelinesOverview['quotas'] = {};
    for (const [id, v] of Object.entries(totalsBy(results.quotaDropped, (g) => g.quota_id ?? null))) quotas[id] = { dropped: v };

    for (const [id, e] of pipelinesState(ctx).destinations.errors) {
      const d = cfg.destinations.find((x) => x.id === id);
      warnings.push(`Destination "${d?.name ?? id}" is not running: ${e.message}`);
    }

    return {
      from,
      to,
      step: gridStep,
      totals: {
        received: seriesTotal(results.received),
        stored: seriesTotal(results.stored),
        dropped: seriesTotal(results.dropped),
        redacted: seriesTotal(results.redacted),
        findings: seriesTotal(results.findings),
        forwarded,
        archived,
        errors: seriesTotal(results.errors),
      },
      series: {
        received: sumPoints(results.received, grid),
        stored: sumPoints(results.stored, grid),
        dropped: sumPoints(results.dropped, grid),
        forwarded: sumPoints(
          results.destinationEvents.filter((s) => s.group.outcome === 'sent'),
          grid,
        ),
      },
      bySignal,
      pipelines,
      processors,
      destinations,
      quotas,
      rules: totalsBy(results.findings, (g) => g.rule_id ?? null),
      warnings,
    };
  });

  // ------------------------------------------------------------ quotas

  async function loadQuota(id: string): Promise<QuotaRow> {
    const [row] = await ctx.db.select().from(ingestQuotas).where(eq(ingestQuotas.id, id));
    if (!row) throw notFound('Quota');
    return row;
  }

  /** Today's usage of the quotas: the 50 busiest groups of each. */
  async function quotaInfos(list: QuotaRow[], now = Date.now()): Promise<QuotaInfo[]> {
    const day = utcDay(now);
    const byQuota = new Map<string, UsageRow[]>();
    if (list.length) {
      const res = await ctx.db.execute(sql`
        select quota_id::text as quota_id, key, events::float8 as events, bytes::float8 as bytes,
               dropped_events::float8 as dropped_events, dropped_bytes::float8 as dropped_bytes, warned_at, exceeded_at
        from (
          select u.*, row_number() over (
            partition by u.quota_id
            order by (case when q.unit = 'bytes' then u.bytes else u.events end) desc, u.key
          ) as rn
          from ${ingestQuotaUsage} u
          join ${ingestQuotas} q on q.id = u.quota_id
          where u.day = ${day}::date and u.quota_id in (${sql.join(
            list.map((q) => sql`${q.id}::uuid`),
            sql`, `,
          )})
        ) ranked
        where rn <= 50
        order by quota_id, rn`);
      for (const r of rows<UsageRow>(res)) {
        const arr = byQuota.get(r.quota_id) ?? [];
        arr.push(r);
        byQuota.set(r.quota_id, arr);
      }
    }
    return list.map((q) => toQuotaInfo(q, byQuota.get(q.id) ?? [], day));
  }

  /** Validates references and compiles the quota the way ingestion will. */
  async function checkQuota(q: Omit<QuotaRow, 'createdAt' | 'updatedAt'>): Promise<void> {
    if (q.channelIds.length) {
      const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, q.channelIds));
      const missing = q.channelIds.find((id) => !found.some((c) => c.id === id));
      if (missing) throw badRequest(`Notification channel ${missing} does not exist`);
    }
    if (q.serviceId) {
      const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, q.serviceId));
      if (!svc) throw badRequest(`Service ${q.serviceId} does not exist`);
    }
    try {
      if (q.signal === 'logs') compileQuota(q, adapterFor('logs'));
      else compileQuota(q, adapterFor('spans'));
    } catch (err) {
      configError(err);
    }
  }

  app.get('/pipelines/quotas', viewer, async () => quotaInfos(await ctx.db.select().from(ingestQuotas).orderBy(asc(ingestQuotas.name), asc(ingestQuotas.createdAt))));

  app.get('/pipelines/quotas/:id', viewer, async (req) => (await quotaInfos([await loadQuota(pid(req))]))[0]!);

  app.post('/pipelines/quotas', admin, async (req, reply) => {
    const body = parse(zQuotaCreate, req.body);
    const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(ingestQuotas);
    if (n(count?.n) >= PIPELINE_LIMITS.maxQuotas) throw badRequest(`At most ${PIPELINE_LIMITS.maxQuotas} quotas`);
    const values = {
      id: crypto.randomUUID(),
      name: body.name,
      signal: body.signal ?? 'logs',
      query: body.query?.trim() ?? '',
      groupBy: body.groupBy ?? 'none',
      unit: body.unit ?? 'events',
      dailyLimit: body.dailyLimit,
      warnPercent: body.warnPercent ?? 80,
      action: body.action ?? 'drop',
      samplePercent: body.samplePercent ?? 10,
      channelIds: [...new Set(body.channelIds ?? [])],
      serviceId: body.serviceId ?? null,
      enabled: body.enabled ?? true,
    };
    await checkQuota(values);
    const [row] = await ctx.db.insert(ingestQuotas).values(values).returning();
    changed();
    await audit(ctx, req, 'pipeline_quota.create', 'ingest_quota', row!.id, { name: row!.name, dailyLimit: row!.dailyLimit, unit: row!.unit });
    return reply.code(201).send((await quotaInfos([row!]))[0]);
  });

  app.patch('/pipelines/quotas/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(zQuotaPatch, req.body);
    const cur = await loadQuota(id);
    const next = {
      id,
      name: body.name ?? cur.name,
      signal: body.signal ?? cur.signal,
      query: body.query !== undefined ? body.query.trim() : cur.query,
      groupBy: body.groupBy ?? cur.groupBy,
      unit: body.unit ?? cur.unit,
      dailyLimit: body.dailyLimit ?? cur.dailyLimit,
      warnPercent: body.warnPercent ?? cur.warnPercent,
      action: body.action ?? cur.action,
      samplePercent: body.samplePercent ?? cur.samplePercent,
      channelIds: body.channelIds ? [...new Set(body.channelIds)] : cur.channelIds,
      serviceId: body.serviceId !== undefined ? body.serviceId : cur.serviceId,
      enabled: body.enabled ?? cur.enabled,
    };
    await checkQuota(next);
    const today = utcDay(Date.now());
    const todayRows = and(eq(ingestQuotaUsage.quotaId, id), eq(ingestQuotaUsage.day, today));
    // What is counted changed: today's count restarts. The limit or action changed: thresholds notify again.
    const recount = next.signal !== cur.signal || next.query !== cur.query || next.groupBy !== cur.groupBy || next.unit !== cur.unit;
    const renotify = next.dailyLimit !== cur.dailyLimit || next.warnPercent !== cur.warnPercent || next.action !== cur.action || next.enabled !== cur.enabled;
    const row = await ctx.db.transaction(async (tx) => {
      const [r] = await tx
        .update(ingestQuotas)
        .set({ ...next, updatedAt: new Date() })
        .where(eq(ingestQuotas.id, id))
        .returning();
      if (recount) await tx.delete(ingestQuotaUsage).where(todayRows);
      else if (renotify) await tx.update(ingestQuotaUsage).set({ warnedAt: null, exceededAt: null }).where(todayRows);
      return r!;
    });
    changed();
    await audit(ctx, req, 'pipeline_quota.update', 'ingest_quota', id, { name: row.name, recount, ...body });
    return (await quotaInfos([row]))[0];
  });

  app.delete('/pipelines/quotas/:id', admin, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(ingestQuotas).where(eq(ingestQuotas.id, id)).returning({ name: ingestQuotas.name });
    if (!row) throw notFound('Quota');
    changed();
    await audit(ctx, req, 'pipeline_quota.delete', 'ingest_quota', id, { name: row.name });
    return reply.code(204).send();
  });

  app.get('/pipelines/quotas/:id/history', viewer, async (req): Promise<QuotaHistoryDay[]> => {
    const q = await loadQuota(pid(req));
    const days = clampInt((req.query as { days?: unknown } | undefined)?.days, 30, 1, 90);
    const today = Date.parse(`${utcDay(Date.now())}T00:00:00Z`);
    const since = utcDay(today - (days - 1) * DAY);
    const used = q.unit === 'bytes' ? ingestQuotaUsage.bytes : ingestQuotaUsage.events;
    const dropped = q.unit === 'bytes' ? ingestQuotaUsage.droppedBytes : ingestQuotaUsage.droppedEvents;
    const found = await ctx.db
      .select({
        day: ingestQuotaUsage.day,
        used: sql<number>`coalesce(sum(${used}), 0)::float8`,
        dropped: sql<number>`coalesce(sum(${dropped}), 0)::float8`,
        peak: sql<number>`coalesce(max(${used}), 0)::float8`,
      })
      .from(ingestQuotaUsage)
      .where(and(eq(ingestQuotaUsage.quotaId, q.id), gte(ingestQuotaUsage.day, since)))
      .groupBy(ingestQuotaUsage.day);
    const byDay = new Map(found.map((r) => [String(r.day).slice(0, 10), r]));
    const out: QuotaHistoryDay[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const day = utcDay(today - i * DAY);
      const r = byDay.get(day);
      out.push({ day, used: n(r?.used), dropped: n(r?.dropped), peak: n(r?.peak) });
    }
    return out;
  });

  // ------------------------------------------------------------ destinations

  async function loadDestination(id: string): Promise<DestinationRow> {
    const [row] = await ctx.db.select().from(pipelineDestinations).where(eq(pipelineDestinations.id, id));
    if (!row) throw notFound('Destination');
    return row;
  }

  /** Validates a destination (settings, secrets, query) and returns what to store. */
  function prepareDestination(input: DestinationInput, existing: DestinationRow | null): PreparedDestination {
    const type = input.type;
    if (type === 'local' && ctx.config.organization) throw badRequest(LOCAL_ARCHIVE_REFUSED);
    const info = DESTINATION_INFO[type];
    const signal = input.signal ?? (existing?.signal as PipelineSignal | undefined) ?? info.signals[0]!;
    if (!info.signals.includes(signal)) throw badRequest(`${info.label} destinations accept ${info.signals.join(' and ')}, not ${signal}`);
    const parsed = parseDestinationConfig(type, input.config ?? existing?.config ?? {});
    if (!parsed.ok) throw badRequest(parsed.error);
    let secrets: Record<string, string>;
    try {
      secrets = storeSecrets(ctx.secret, type, input.secrets, existing?.secrets ?? {});
    } catch (err) {
      return configError(err);
    }
    const query = (input.query ?? existing?.query ?? '').trim();
    try {
      adapterFor(signal).compile(query);
    } catch (err) {
      throw badRequest(`Query: ${errorText(err)}`);
    }
    const prepared: PreparedDestination = {
      name: input.name,
      kind: info.kind,
      type,
      signal,
      query,
      includeDropped: input.includeDropped ?? existing?.includeDropped ?? false,
      enabled: input.enabled ?? existing?.enabled ?? true,
      config: parsed.config,
      secrets,
    };
    // Enabled destinations must be able to start (required tokens and keys present).
    if (prepared.enabled) {
      try {
        buildSink(ctx, { id: existing?.id ?? 'draft', ...prepared }).close?.();
      } catch (err) {
        throw badRequest(errorText(err));
      }
    }
    return prepared;
  }

  async function destinationInfos(list: DestinationRow[]): Promise<DestinationInfo[]> {
    const archiveIds = list.filter((d) => DESTINATION_INFO[d.type as DestinationType]?.kind === 'archive').map((d) => d.id);
    const archives = new Map<string, Omit<ArchiveSummary, 'location'>>();
    if (archiveIds.length) {
      const agg = await ctx.db
        .select({
          id: pipelineArchiveFiles.destinationId,
          files: sql<number>`count(*)::int`,
          events: sql<number>`coalesce(sum(${pipelineArchiveFiles.events}), 0)::float8`,
          bytes: sql<number>`coalesce(sum(${pipelineArchiveFiles.bytes}), 0)::float8`,
          rawBytes: sql<number>`coalesce(sum(${pipelineArchiveFiles.rawBytes}), 0)::float8`,
          oldest: sql<unknown>`min(${pipelineArchiveFiles.minTs})`,
          newest: sql<unknown>`max(${pipelineArchiveFiles.maxTs})`,
        })
        .from(pipelineArchiveFiles)
        .where(inArray(pipelineArchiveFiles.destinationId, archiveIds))
        .groupBy(pipelineArchiveFiles.destinationId);
      for (const a of agg) archives.set(a.id, { files: n(a.files), events: n(a.events), bytes: n(a.bytes), rawBytes: n(a.rawBytes), oldest: iso(a.oldest), newest: iso(a.newest) });
    }
    const manager = pipelinesState(ctx).destinations;
    return list.map((d): DestinationInfo => {
      const type = d.type as DestinationType;
      const live = manager.get(d.id);
      const ls = live?.queue.stats;
      const failure = manager.errors.get(d.id);
      const lastErrorAt = Math.max(d.lastErrorAt?.getTime() ?? 0, ls?.lastErrorAt ?? 0);
      const status: DestinationStatus = !d.enabled ? 'disabled' : failure ? 'failed' : live ? 'active' : 'pending';
      const info: DestinationInfo = {
        id: d.id,
        name: d.name,
        kind: d.kind as DestinationInfo['kind'],
        type,
        signal: d.signal as PipelineSignal,
        query: d.query,
        includeDropped: d.includeDropped,
        enabled: d.enabled,
        status,
        statusMessage: status === 'failed' ? failure!.message : null,
        config: d.config ?? {},
        secrets: maskSecrets(ctx.secret, d.secrets),
        stats: {
          sentEvents: d.sentEvents + (ls?.sentEvents ?? 0),
          sentBytes: d.sentBytes + (ls?.sentBytes ?? 0),
          failedBatches: d.failedBatches + (ls?.failedBatches ?? 0),
          deadLetterEvents: d.deadLetterEvents + (ls?.deadLetterEvents ?? 0),
          droppedEvents: d.droppedEvents + (ls?.droppedEvents ?? 0),
          queued: live?.queue.size ?? 0,
          lastSuccessAt: iso(Math.max(d.lastSuccessAt?.getTime() ?? 0, ls?.lastSuccessAt ?? 0) || null),
          lastErrorAt: iso(lastErrorAt || null),
          lastError: ls?.lastErrorAt && ls.lastErrorAt >= (d.lastErrorAt?.getTime() ?? 0) ? ls.lastError : d.lastError,
        },
        createdAt: d.createdAt.toISOString(),
        updatedAt: d.updatedAt.toISOString(),
      };
      if (info.kind === 'archive') {
        const a = archives.get(d.id) ?? { files: 0, events: 0, bytes: 0, rawBytes: 0, oldest: null, newest: null };
        let location = '';
        try {
          location = archiveLocation(type, d.config ?? {}, ctx.config.dataDir);
        } catch {
          location = type;
        }
        info.archive = { ...a, location };
      }
      return info;
    });
  }

  async function runTest(row: Pick<DestinationRow, 'id' | 'type' | 'signal' | 'config' | 'secrets'>): Promise<DestinationTestResult> {
    const started = performance.now();
    let sink: ReturnType<typeof buildSink> | null = null;
    try {
      sink = buildSink(ctx, row);
      const message = await sink.test(AbortSignal.timeout(TEST_TIMEOUT_MS));
      return { ok: true, message, tookMs: Math.round(performance.now() - started) };
    } catch (err) {
      const message = err instanceof Error && err.name === 'TimeoutError' ? `No answer within ${TEST_TIMEOUT_MS / 1000} seconds` : errorText(err);
      return { ok: false, message, tookMs: Math.round(performance.now() - started) };
    } finally {
      sink?.close?.();
    }
  }

  app.get('/pipelines/destinations', viewer, async () => {
    // Loads the configuration so the live destinations (and their errors) are known on this node.
    await getPipelinesConfig(ctx);
    return destinationInfos(await ctx.db.select().from(pipelineDestinations).orderBy(asc(pipelineDestinations.name), asc(pipelineDestinations.createdAt)));
  });

  app.get('/pipelines/destinations/:id', viewer, async (req) => {
    const row = await loadDestination(pid(req));
    await getPipelinesConfig(ctx);
    return (await destinationInfos([row]))[0];
  });

  app.post('/pipelines/destinations', admin, async (req, reply) => {
    const body = parse(zDestinationCreate, req.body);
    const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(pipelineDestinations);
    if (n(count?.n) >= PIPELINE_LIMITS.maxDestinations) throw badRequest(`At most ${PIPELINE_LIMITS.maxDestinations} destinations`);
    const values = prepareDestination(body, null);
    const [row] = await ctx.db.insert(pipelineDestinations).values(values).returning();
    changed();
    await audit(ctx, req, 'pipeline_destination.create', 'pipeline_destination', row!.id, { name: row!.name, type: row!.type });
    await getPipelinesConfig(ctx);
    return reply.code(201).send((await destinationInfos([row!]))[0]);
  });

  app.post('/pipelines/destinations/test', admin, async (req) => {
    const body = parse(zDestinationDraft, req.body);
    const existing = body.id ? await loadDestination(body.id) : null;
    if (existing && existing.type !== body.type) throw badRequest('The type of a destination cannot change');
    const prepared = prepareDestination({ ...body, name: body.name?.trim() || 'Test', enabled: false }, existing);
    return runTest({ id: existing?.id ?? crypto.randomUUID(), ...prepared });
  });

  app.patch('/pipelines/destinations/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(zDestinationPatch, req.body);
    const cur = await loadDestination(id);
    const values = prepareDestination({ ...body, name: body.name ?? cur.name, type: cur.type as DestinationType }, cur);
    const [row] = await ctx.db
      .update(pipelineDestinations)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(pipelineDestinations.id, id))
      .returning();
    changed();
    const { secrets: _secrets, ...meta } = body;
    await audit(ctx, req, 'pipeline_destination.update', 'pipeline_destination', id, { name: row!.name, ...meta, secretsChanged: body.secrets ? Object.keys(body.secrets) : undefined });
    await getPipelinesConfig(ctx);
    return (await destinationInfos([row!]))[0];
  });

  app.delete('/pipelines/destinations/:id', admin, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(pipelineDestinations).where(eq(pipelineDestinations.id, id)).returning({ name: pipelineDestinations.name });
    if (!row) throw notFound('Destination');
    changed();
    await audit(ctx, req, 'pipeline_destination.delete', 'pipeline_destination', id, { name: row.name });
    return reply.code(204).send();
  });

  app.post('/pipelines/destinations/:id/test', admin, async (req) => runTest(await loadDestination(pid(req))));

  app.get('/pipelines/destinations/:id/files', viewer, async (req): Promise<ArchiveFileInfo[]> => {
    const id = pid(req);
    const q = parse(z.object({ limit: z.coerce.number().optional(), before: z.coerce.number().optional() }), req.query);
    await loadDestination(id);
    const files = await ctx.db
      .select()
      .from(pipelineArchiveFiles)
      .where(and(eq(pipelineArchiveFiles.destinationId, id), q.before ? lt(pipelineArchiveFiles.minTs, new Date(q.before)) : undefined))
      .orderBy(desc(pipelineArchiveFiles.minTs), desc(pipelineArchiveFiles.id))
      .limit(clampInt(q.limit, 100, 1, 500));
    return files.map((f) => ({
      id: f.id,
      path: f.path,
      minTs: f.minTs.toISOString(),
      maxTs: f.maxTs.toISOString(),
      events: f.events,
      bytes: f.bytes,
      rawBytes: f.rawBytes,
      createdAt: f.createdAt.toISOString(),
    }));
  });

  // ------------------------------------------------------------ rehydrations

  async function rehydrationInfos(list: Array<typeof logRehydrations.$inferSelect>): Promise<RehydrationInfo[]> {
    const ids = [...new Set(list.map((r) => r.createdBy).filter((x): x is string => !!x))];
    const names = new Map<string, string>();
    if (ids.length) for (const u of await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids))) names.set(u.id, u.name);
    return list.map((r) => toRehydrationInfo(r, r.createdBy ? (names.get(r.createdBy) ?? null) : null));
  }

  async function loadArchive(id: string): Promise<DestinationRow> {
    const dest = await loadDestination(id);
    if (DESTINATION_INFO[dest.type as DestinationType]?.kind !== 'archive') throw badRequest(`${dest.name} is not an archive`);
    return dest;
  }

  /** The range a rehydration loads: within the log retention, ending now at the latest. */
  async function rehydrationRange(fromMs: number, toMs: number, now: number) {
    const to = Math.min(toMs, now);
    if (!(to > fromMs)) throw badRequest('to must be after from (and not in the future)');
    if (to - fromMs > PIPELINE_LIMITS.maxRehydrationDays * DAY) throw badRequest(`A rehydration covers at most ${PIPELINE_LIMITS.maxRehydrationDays} days`);
    const window = await rehydrationWindow(ctx, now);
    if (to <= window.oldest) {
      throw badRequest(`The whole range is older than the log retention (${window.retentionDays} days): rehydrated logs would be deleted right away`);
    }
    return { from: Math.max(fromMs, window.oldest), to, clamped: fromMs < window.oldest, window };
  }

  app.get('/pipelines/rehydrations', viewer, async () =>
    rehydrationInfos(await ctx.db.select().from(logRehydrations).orderBy(desc(logRehydrations.createdAt)).limit(100)),
  );

  app.get('/pipelines/rehydrations/:id', viewer, async (req) => {
    const [row] = await ctx.db.select().from(logRehydrations).where(eq(logRehydrations.id, pid(req)));
    if (!row) throw notFound('Rehydration');
    return (await rehydrationInfos([row]))[0];
  });

  app.post('/pipelines/rehydrations/estimate', responder, async (req): Promise<RehydrationEstimate> => {
    const body = parse(z.object({ destinationId: zId, from: z.number(), to: z.number() }), req.body);
    const dest = await loadArchive(body.destinationId);
    const range = await rehydrationRange(body.from, body.to, Date.now());
    const est = await estimateRehydration(ctx, dest.id, new Date(range.from), new Date(range.to));
    return {
      ...est,
      from: new Date(range.from).toISOString(),
      to: new Date(range.to).toISOString(),
      clamped: range.clamped,
      retentionDays: range.window.retentionDays,
      oldest: new Date(range.window.oldest).toISOString(),
    };
  });

  app.post('/pipelines/rehydrations', responder, async (req, reply) => {
    const body = parse(zRehydrationCreate, req.body);
    const dest = await loadArchive(body.destinationId);
    const now = Date.now();
    const range = await rehydrationRange(body.from, body.to, now);
    const query = body.query?.trim() ?? '';
    try {
      adapterFor('logs').compile(query);
    } catch (err) {
      throw badRequest(`Query: ${errorText(err)}`);
    }
    const [active] = await ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(logRehydrations)
      .where(inArray(logRehydrations.status, ['queued', 'running']));
    if (n(active?.n) >= MAX_ACTIVE_REHYDRATIONS) throw conflict(`At most ${MAX_ACTIVE_REHYDRATIONS} rehydrations can be queued or running; wait for one to finish or cancel one`);
    const [row] = await ctx.db
      .insert(logRehydrations)
      .values({
        name: body.name || `${dest.name}: ${new Date(range.from).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
        destinationId: dest.id,
        archiveName: dest.name,
        fromTs: new Date(range.from),
        toTs: new Date(range.to),
        query,
        onlyDropped: body.onlyDropped ?? false,
        maxEvents: body.maxEvents ?? PIPELINE_LIMITS.defaultRehydrationEvents,
        expiresAt: new Date(now + (body.expiresInDays ?? PIPELINE_LIMITS.defaultRehydrationExpiryDays) * DAY),
        createdBy: req.user?.id ?? null,
      })
      .returning();
    await audit(ctx, req, 'log_rehydration.create', 'log_rehydration', row!.id, { name: row!.name, archive: dest.name, from: row!.fromTs, to: row!.toTs, query });
    return reply.code(201).send((await rehydrationInfos([row!]))[0]);
  });

  app.post('/pipelines/rehydrations/:id/cancel', responder, async (req) => {
    const id = pid(req);
    const [row] = await ctx.db.select().from(logRehydrations).where(eq(logRehydrations.id, id));
    if (!row) throw notFound('Rehydration');
    if (!(await cancelRehydration(ctx, id))) throw conflict(`The rehydration is ${row.status}; only queued or running ones can be cancelled`);
    await audit(ctx, req, 'log_rehydration.cancel', 'log_rehydration', id, { name: row.name });
    const [after] = await ctx.db.select().from(logRehydrations).where(eq(logRehydrations.id, id));
    return (await rehydrationInfos([after ?? row]))[0];
  });

  app.delete('/pipelines/rehydrations/:id', responder, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.select({ name: logRehydrations.name }).from(logRehydrations).where(eq(logRehydrations.id, id));
    if (!row) throw notFound('Rehydration');
    const outcome = await deleteRehydration(ctx, id);
    if (!outcome) throw notFound('Rehydration');
    await audit(ctx, req, 'log_rehydration.delete', 'log_rehydration', id, { name: row.name });
    // Purging many loaded logs continues in the background; the job disappears once done.
    if (outcome === 'purging') return reply.code(202).send({ status: 'purging' });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ sensitive data scanner

  async function findings24h(): Promise<Map<string, number>> {
    const found = await ctx.db
      .select({ ruleId: sdsFindings.ruleId, count: sql<number>`coalesce(sum(${sdsFindings.count}), 0)::float8` })
      .from(sdsFindings)
      .where(gte(sdsFindings.hour, new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR)))
      .groupBy(sdsFindings.ruleId);
    return new Map(found.map((f) => [f.ruleId, n(f.count)]));
  }

  async function listRules(): Promise<SdsRuleInfo[]> {
    const [list, counts] = await Promise.all([ctx.db.select().from(sdsRules).orderBy(asc(sdsRules.position), asc(sdsRules.createdAt)), findings24h()]);
    return list.map((r) => toRuleInfo(r, counts.get(r.id) ?? 0));
  }

  async function loadRule(id: string): Promise<RuleRow> {
    const [row] = await ctx.db.select().from(sdsRules).where(eq(sdsRules.id, id));
    if (!row) throw notFound('Scanner rule');
    return row;
  }

  app.get('/sensitive-data/library', viewer, async () => SDS_LIBRARY);

  app.get('/sensitive-data/rules', viewer, async () => listRules());

  app.get('/sensitive-data/rules/:id', viewer, async (req) => {
    const row = await loadRule(pid(req));
    return toRuleInfo(row, (await findings24h()).get(row.id) ?? 0);
  });

  app.post('/sensitive-data/rules', admin, async (req, reply) => {
    const body = parse(zRuleCreate, req.body);
    const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(sdsRules);
    if (n(count?.n) >= PIPELINE_LIMITS.maxRules) throw badRequest(`At most ${PIPELINE_LIMITS.maxRules} scanner rules`);
    const rule = buildRule(body, null, ctx.secret);
    const [pos] = await ctx.db.select({ max: sql<number>`coalesce(max(${sdsRules.position}), -1)::int` }).from(sdsRules);
    const [row] = await ctx.db
      .insert(sdsRules)
      .values({ ...rule, position: n(pos?.max ?? -1) + 1 })
      .returning();
    changed();
    await audit(ctx, req, 'sds_rule.create', 'sds_rule', row!.id, { name: row!.name, libraryId: row!.libraryId, action: row!.action });
    return reply.code(201).send(toRuleInfo(row!, 0));
  });

  app.post('/sensitive-data/rules/reorder', admin, async (req) => {
    const { ids } = parse(zReorder, req.body);
    if (new Set(ids).size !== ids.length) throw badRequest('Duplicate rule ids');
    const current = await ctx.db.select({ id: sdsRules.id }).from(sdsRules).orderBy(asc(sdsRules.position), asc(sdsRules.createdAt));
    const known = new Set(current.map((r) => r.id));
    const missing = ids.find((id) => !known.has(id));
    if (missing) throw badRequest(`Rule ${missing} does not exist`);
    const listed = new Set(ids);
    const order = [...ids, ...current.map((r) => r.id).filter((id) => !listed.has(id))];
    await ctx.db.transaction(async (tx) => {
      for (const [position, id] of order.entries()) await tx.update(sdsRules).set({ position }).where(eq(sdsRules.id, id));
    });
    changed();
    await audit(ctx, req, 'sds_rule.reorder', 'sds_rule', null, { ids: order });
    return listRules();
  });

  /** Tries a draft rule (not saved) on a text. */
  app.post('/sensitive-data/rules/test', admin, async (req): Promise<SdsScanResult> => {
    const body = parse(z.object({ text: zScanText, rule: zRulePatch }), req.body);
    const rule = buildRule({ ...body.rule, name: body.rule.name || 'Draft rule' }, null, ctx.secret);
    const compiled = compileSdsRule({ id: 'draft', ...rule }, ctx.secret);
    const started = performance.now();
    const res = scanSample(body.text, [compiled]);
    return { output: res.output, matches: res.matches.map((m) => ({ ...m, ruleId: null })), tookMs: performance.now() - started };
  });

  app.patch('/sensitive-data/rules/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(zRulePatch, req.body);
    const cur = await loadRule(id);
    const rule = buildRule(body, ruleSnapshot(cur), ctx.secret);
    const [row] = await ctx.db
      .update(sdsRules)
      .set({ ...rule, updatedAt: new Date() })
      .where(eq(sdsRules.id, id))
      .returning();
    changed();
    await audit(ctx, req, 'sds_rule.update', 'sds_rule', id, { name: row!.name, ...body });
    return toRuleInfo(row!, (await findings24h()).get(id) ?? 0);
  });

  app.delete('/sensitive-data/rules/:id', admin, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(sdsRules).where(eq(sdsRules.id, id)).returning({ name: sdsRules.name });
    if (!row) throw notFound('Scanner rule');
    changed();
    await audit(ctx, req, 'sds_rule.delete', 'sds_rule', id, { name: row.name });
    return reply.code(204).send();
  });

  /** Runs saved rules (the enabled ones by default, in order) on a text. */
  app.post('/sensitive-data/scan', viewer, async (req): Promise<SdsScanResult> => {
    const body = parse(z.object({ text: zScanText, ruleIds: z.array(zId).max(PIPELINE_LIMITS.maxRules).optional() }), req.body);
    const list = await ctx.db
      .select()
      .from(sdsRules)
      .where(body.ruleIds ? (body.ruleIds.length ? inArray(sdsRules.id, body.ruleIds) : sql`false`) : eq(sdsRules.enabled, true))
      .orderBy(asc(sdsRules.position), asc(sdsRules.createdAt));
    const compiled: CompiledSdsRule[] = [];
    for (const r of list) {
      try {
        compiled.push(compileSdsRule({ ...r, signals: r.signals ?? [], keywords: r.keywords ?? [], targets: r.targets ?? SDS_DEFAULT_TARGETS }, ctx.secret, { trusted: true }));
      } catch {
        // A rule that no longer compiles is reported by the overview; skip it here.
      }
    }
    const started = performance.now();
    const res = scanSample(body.text, compiled);
    return { ...res, tookMs: performance.now() - started };
  });

  app.get('/sensitive-data/findings', viewer, async (req): Promise<SdsFindingsSummary> => {
    const q = parse(zRangeQuery, req.query);
    const to = q.to ?? Date.now();
    const from = q.from ?? to - DAY;
    if (!(to > from)) throw badRequest('to must be after from');
    if (to - from > 90 * DAY) throw badRequest('The time range is at most 90 days');
    const where = and(gte(sdsFindings.hour, new Date(Math.floor(from / HOUR) * HOUR)), lt(sdsFindings.hour, new Date(to)));
    const total = sql<number>`coalesce(sum(${sdsFindings.count}), 0)::float8`;
    const [byRuleRows, byService, byField, bySignal, ruleRows] = await Promise.all([
      ctx.db
        .select({ ruleId: sdsFindings.ruleId, count: total, events: sql<number>`coalesce(sum(${sdsFindings.events}), 0)::float8` })
        .from(sdsFindings)
        .where(where)
        .groupBy(sdsFindings.ruleId)
        .orderBy(desc(total)),
      ctx.db.select({ key: sdsFindings.service, count: total }).from(sdsFindings).where(where).groupBy(sdsFindings.service).orderBy(desc(total)).limit(20),
      ctx.db.select({ key: sdsFindings.field, count: total }).from(sdsFindings).where(where).groupBy(sdsFindings.field).orderBy(desc(total)).limit(20),
      ctx.db.select({ key: sdsFindings.signal, count: total }).from(sdsFindings).where(where).groupBy(sdsFindings.signal).orderBy(desc(total)),
      ctx.db.select({ id: sdsRules.id, name: sdsRules.name, action: sdsRules.action }).from(sdsRules),
    ]);
    const rules = new Map(ruleRows.map((r) => [r.id, r]));
    const byRule = byRuleRows.map((r) => ({
      ruleId: r.ruleId,
      ruleName: rules.get(r.ruleId)?.name ?? 'Deleted rule',
      action: (rules.get(r.ruleId)?.action ?? 'redact') as SdsFindingsSummary['byRule'][number]['action'],
      count: n(r.count),
      events: n(r.events),
    }));
    // Hourly buckets, widened so a long range stays readable (at most ~120 points).
    const stepHours = [1, 2, 3, 6, 12, 24].find((h) => (to - from) / (h * HOUR) <= 120) ?? 24;
    const step = stepHours * HOUR;
    const top = byRule.slice(0, 10);
    const series: SdsFindingsSummary['series'] = [];
    if (top.length) {
      const stepSeconds = sql.raw(String(stepHours * 3600));
      const bucket = sql<number>`(floor(extract(epoch from ${sdsFindings.hour}) / ${stepSeconds}) * ${stepSeconds} * 1000)::float8`;
      const points = await ctx.db
        .select({ ruleId: sdsFindings.ruleId, t: bucket, count: total })
        .from(sdsFindings)
        .where(
          and(
            where,
            inArray(
              sdsFindings.ruleId,
              top.map((r) => r.ruleId),
            ),
          ),
        )
        .groupBy(sdsFindings.ruleId, bucket);
      const start = Math.floor(from / step) * step;
      for (const r of top) {
        const values = new Map(points.filter((p) => p.ruleId === r.ruleId).map((p) => [n(p.t), n(p.count)]));
        const pts: Point[] = [];
        for (let t = start; t < to; t += step) pts.push([t, values.get(t) ?? 0]);
        series.push({ ruleId: r.ruleId, ruleName: r.ruleName, points: pts });
      }
    }
    return {
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      total: byRule.reduce((s, r) => s + r.count, 0),
      events: byRule.reduce((s, r) => s + r.events, 0),
      byRule,
      byService: byService.map((r) => ({ service: r.key || '(none)', count: n(r.count) })),
      byField: byField.map((r) => ({ field: r.key || '(none)', count: n(r.count) })),
      bySignal: bySignal.map((r) => ({ signal: r.key, count: n(r.count) })),
      series,
      step,
    };
  });

  // ------------------------------------------------------------ single pipelines (after the static routes above)

  app.get('/pipelines/:id', viewer, async (req) => toPipelineInfo(await loadPipeline(pid(req))));

  app.patch('/pipelines/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(zPipelinePatch, req.body);
    const row = await loadPipeline(id);
    const cur = snapshotOf(row);
    const next: PipelineSnapshot = {
      name: body.name ?? cur.name,
      description: body.description !== undefined ? body.description.trim() : cur.description,
      signal: body.signal ?? cur.signal,
      filter: body.filter !== undefined ? body.filter.trim() : cur.filter,
      enabled: body.enabled ?? cur.enabled,
      processors: body.processors ? toProcessors(body.processors) : cur.processors,
    };
    checkPipeline(next, id);
    const onlyToggled = sameJson({ ...cur, enabled: next.enabled }, next) && next.enabled !== cur.enabled;
    const note = body.note || (onlyToggled ? (next.enabled ? 'enabled' : 'disabled') : 'updated');
    const saved = await saveVersion(req, row, next, note);
    if (saved !== row) await audit(ctx, req, 'pipeline.update', 'ingest_pipeline', id, { name: saved.name, version: saved.version, note });
    return toPipelineInfo(saved);
  });

  app.delete('/pipelines/:id', admin, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(ingestPipelines).where(eq(ingestPipelines.id, id)).returning({ name: ingestPipelines.name });
    if (!row) throw notFound('Pipeline');
    changed();
    await audit(ctx, req, 'pipeline.delete', 'ingest_pipeline', id, { name: row.name });
    return reply.code(204).send();
  });

  app.get('/pipelines/:id/versions', viewer, async (req) => {
    const row = await loadPipeline(pid(req));
    const list = await ctx.db
      .select()
      .from(ingestPipelineVersions)
      .where(eq(ingestPipelineVersions.pipelineId, row.id))
      .orderBy(desc(ingestPipelineVersions.version))
      .limit(MAX_VERSIONS);
    return list.map(toVersionInfo);
  });

  app.post('/pipelines/:id/versions/:version/restore', admin, async (req) => {
    const params = parse(z.object({ id: zId, version: z.coerce.number().int().positive() }), req.params);
    const row = await loadPipeline(params.id);
    const [v] = await ctx.db
      .select()
      .from(ingestPipelineVersions)
      .where(and(eq(ingestPipelineVersions.pipelineId, row.id), eq(ingestPipelineVersions.version, params.version)));
    if (!v) throw notFound('Version');
    const snap = v.snapshot;
    const next: PipelineSnapshot = {
      name: snap.name,
      description: snap.description ?? '',
      signal: snap.signal,
      filter: snap.filter ?? '',
      // Restoring settings does not switch the pipeline on or off.
      enabled: row.enabled,
      processors: toProcessors(parse(zProcessors, snap.processors ?? [])),
    };
    checkPipeline(next, row.id);
    const saved = await saveVersion(req, row, next, `restored v${v.version}`);
    if (saved !== row) await audit(ctx, req, 'pipeline.restore', 'ingest_pipeline', row.id, { name: saved.name, restored: v.version, version: saved.version });
    return toPipelineInfo(saved);
  });
};

/** Overview bucket width: about 60–120 points over the range. */
function pickOverviewStep(rangeMs: number): number {
  const steps = [60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000, 30 * 60_000, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY];
  return steps.find((s) => rangeMs / s <= 120) ?? DAY;
}

/** Root-level routes (public pages, webhooks, intake, compatibility APIs) with their own auth. */
export const pipelineRootRoutes: Routes = () => {};
