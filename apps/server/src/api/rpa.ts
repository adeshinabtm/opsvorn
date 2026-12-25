// REST API of robotic process automation: bots and their versions, runs, triggers, approvals,
// datasets, the vault, work queues and bot assets. Webhook triggers are root routes (/hooks/rpa/…).
import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, max, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { RateLimiter, requireRole } from '../auth';
import { pgErrorCode } from '../db/client';
import { channels, locations, rpaApprovals, rpaBots, rpaBotVersions, rpaDatasetRows, rpaDatasets, rpaFiles, rpaQueueItems, rpaQueues, rpaRuns, rpaTriggers, rpaVault, services, users } from '../db/schema';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { badRequest, conflict, notFound } from '../lib/util';
import { coerceRows, detectDelimiter, importRows, inferColumns, migrateRows, parseCsv, toCsv, checkColumns, type DatasetRecord } from '../rpa/datasets';
import { cancelRun, createRun, decideApproval, kick, runUrl, waitForRun } from '../rpa/engine';
import {
  botHealth,
  getBot,
  getRunDetail,
  getRunRow,
  iso,
  listApprovals,
  listBots,
  listDatasets,
  listQueues,
  listRuns,
  listVault,
  overview,
  publishedDefinitions,
  queueItemOut,
  runDiff,
  runOut,
  triggerOut,
  validationContext,
  type BotRecord,
  type RunRecord,
  type TriggerRecord,
} from '../rpa/store';
import { newWebhookToken, nextScheduleTime, normalizeTriggerConfig, tokenMatches, upcomingTimes, webhookInputs } from '../rpa/triggers';
import { sealVaultFields, openVaultFields, VAULT_NAME_RE } from '../rpa/vault';
import {
  RPA_COLUMN_TYPES,
  RPA_FINAL_STATUSES,
  RPA_INPUT_TYPES,
  RPA_LIMITS,
  RPA_PRIORITIES,
  RPA_RUN_STATUSES,
  RPA_RUN_TRIGGERS,
  RPA_STEP_TYPES,
  RPA_TRIGGER_TYPES,
  RPA_VAULT_FIELDS,
  RPA_VAULT_TYPES,
  diffDefinitions,
  referencedBots,
  resolveInputs,
  sameJson,
  slugify,
  validateDefinition,
  withDefaultSettings,
  type RpaBotSettings,
  type RpaDefinition,
  type RpaFileInfo,
  type RpaPickerResult,
  type RpaRunStatus,
  type RpaScheduleConfig,
  type RpaTriggerType,
  type RpaVaultType,
} from '../shared/rpa';
import { RPA_TEMPLATES } from '../shared/rpa-templates';
import { audit, clampInt, parse, pid, zId, zSeverity, type Routes } from './helpers';

const EMPTY: RpaDefinition = { inputs: [], outputs: [], steps: [] };
const MAX_DEFINITION_BYTES = 1024 * 1024;
const MAX_BATCH_RUNS = 1000;
const MAX_QUEUE_ITEMS_PER_REQUEST = 1000;
const CSV_BODY_LIMIT = 12 * 1024 * 1024;
const ENV_KEY = 'rpa_env';
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,59}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const EXPORT_FORMAT = 'opsvorn.rpa.bot';

// ---------------------------------------------------------------- schemas

const BLOCK_NAMES = ['then', 'else', 'body', 'catch'] as const;

interface StepInput {
  id: string;
  type: string;
  label?: string;
  disabled?: boolean;
  onError?: 'fail' | 'continue';
  timeoutMs?: number;
  args: Record<string, unknown>;
  blocks?: Partial<Record<(typeof BLOCK_NAMES)[number], StepInput[]>>;
}

const zStep: z.ZodType<StepInput> = z.lazy(() =>
  z.object({
    id: z.string().trim().min(1).max(80),
    type: z.enum(RPA_STEP_TYPES),
    label: z.string().max(300).optional(),
    disabled: z.boolean().optional(),
    onError: z.enum(['fail', 'continue']).optional(),
    timeoutMs: z.number().int().min(0).max(86_400_000).optional(),
    args: z.record(z.string(), z.unknown()).default({}),
    blocks: z
      .object({ then: z.array(zStep).optional(), else: z.array(zStep).optional(), body: z.array(zStep).optional(), catch: z.array(zStep).optional() })
      .optional(),
  }),
);

const zDefinition = z.object({
  inputs: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        label: z.string().max(120).optional(),
        type: z.enum(RPA_INPUT_TYPES),
        required: z.boolean().optional(),
        default: z.unknown().optional(),
        description: z.string().max(500).optional(),
      }),
    )
    .max(50)
    .default([]),
  outputs: z
    .array(z.object({ name: z.string().trim().min(1).max(60), description: z.string().max(500).optional() }))
    .max(50)
    .default([]),
  steps: z.array(zStep).max(RPA_LIMITS.maxSteps).default([]),
});

/** Nesting depth of a JSON value, checked iteratively before recursive validation. */
function tooDeep(value: unknown, limit = 64): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  let visited = 0;
  while (stack.length) {
    const [v, depth] = stack.pop()!;
    if (depth > limit || ++visited > 500_000) return true;
    if (v && typeof v === 'object') for (const child of Object.values(v)) if (child && typeof child === 'object') stack.push([child, depth + 1]);
  }
  return false;
}

function parseDefinition(raw: unknown): RpaDefinition {
  if (tooDeep(raw)) throw badRequest('The bot definition is nested too deeply');
  if (Buffer.byteLength(JSON.stringify(raw ?? {})) > MAX_DEFINITION_BYTES) throw badRequest('The bot definition is larger than 1 MB');
  const def = parse(zDefinition, raw) as unknown as RpaDefinition;
  const ids = new Set<string>();
  const walk = (steps: RpaDefinition['steps'], depth: number) => {
    if (depth > RPA_LIMITS.maxDepth) throw badRequest(`Blocks may be nested at most ${RPA_LIMITS.maxDepth} levels deep`);
    for (const s of steps) {
      if (ids.has(s.id)) throw badRequest(`Two steps have the id "${s.id}"`);
      ids.add(s.id);
      for (const b of Object.values(s.blocks ?? {})) walk(b ?? [], depth + 1);
    }
  };
  walk(def.steps, 0);
  if (ids.size > RPA_LIMITS.maxSteps) throw badRequest(`A bot may have at most ${RPA_LIMITS.maxSteps} steps`);
  return def;
}

const zSla = z.union([
  z.object({
    type: z.literal('deadline'),
    time: z.string().regex(HHMM_RE, 'Use HH:mm for the deadline'),
    timezone: z.string().trim().min(1).max(64),
    days: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  }),
  z.object({ type: z.literal('duration'), minutes: z.number().int().min(1).max(10_080) }),
]);

const zSettings = z
  .object({
    concurrency: z.number().int().min(1).max(RPA_LIMITS.maxConcurrency),
    priority: z.enum(['low', 'normal', 'high']),
    timeoutSec: z.number().int().min(10).max(86_400),
    stepTimeoutMs: z.number().int().min(500).max(600_000),
    retry: z.object({ maxAttempts: z.number().int().min(1).max(10), backoffSec: z.number().int().min(0).max(86_400) }).partial(),
    locationId: z.string().trim().max(100).nullable(),
    screenshots: z.enum(['failures', 'steps', 'off']),
    viewport: z.object({ width: z.number().int().min(320).max(3840), height: z.number().int().min(240).max(2160) }).partial(),
    alert: z.object({ enabled: z.boolean(), severity: zSeverity, afterFailures: z.number().int().min(1).max(100) }).partial(),
    notify: z.object({ channelIds: z.array(zId).max(20), onFailure: z.boolean(), onSuccess: z.boolean(), onApproval: z.boolean() }).partial(),
    sla: zSla.nullable(),
    retentionDays: z.number().int().min(1).max(3650),
    manualMinutes: z.number().min(0).max(10_000),
  })
  .partial();
type SettingsPatch = z.infer<typeof zSettings>;

function mergeSettings(cur: RpaBotSettings, p: SettingsPatch): RpaBotSettings {
  return withDefaultSettings({
    ...cur,
    ...p,
    retry: { ...cur.retry, ...(p.retry ?? {}) },
    viewport: { ...cur.viewport, ...(p.viewport ?? {}) },
    alert: { ...cur.alert, ...(p.alert ?? {}) },
    notify: { ...cur.notify, ...(p.notify ?? {}) },
    sla: p.sla === undefined ? cur.sla : p.sla,
  });
}

/** Checks references in settings (channels, location, SLA timezone); the built-in location is stored as null. */
async function checkSettings(ctx: Ctx, s: RpaBotSettings): Promise<RpaBotSettings> {
  if (s.notify.channelIds.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, s.notify.channelIds));
    const missing = s.notify.channelIds.filter((id) => !found.some((f) => f.id === id));
    if (missing.length) throw badRequest(`Unknown notification channel ${missing[0]}`);
  }
  let locationId = s.locationId || null;
  if (locationId) {
    if (locationId === ctx.config.locationId) locationId = null;
    else {
      const [loc] = await ctx.db.select({ id: locations.id, kind: locations.kind }).from(locations).where(eq(locations.id, locationId));
      if (!loc) throw badRequest(`Unknown location "${locationId}"`);
      if (loc.kind === 'builtin') locationId = null;
    }
  }
  if (s.sla?.type === 'deadline' && !DateTime.now().setZone(s.sla.timezone).isValid) throw badRequest(`Unknown timezone "${s.sla.timezone}"`);
  return { ...s, locationId };
}

async function checkService(ctx: Ctx, serviceId: string | null | undefined): Promise<void> {
  if (!serviceId) return;
  const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
  if (!svc) throw badRequest('Unknown service');
}

const zInputs = z.record(z.string(), z.unknown());
const zTags = z.array(z.string().trim().min(1).max(40)).max(20);

const zBotFields = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
  ownerTeam: z.string().trim().max(120).optional(),
  serviceId: zId.nullable().optional(),
  tags: zTags.optional(),
  settings: zSettings.optional(),
});

const zBotCreate = zBotFields.extend({ templateId: z.string().max(80).optional(), draft: z.unknown().optional() });
const zBotPatch = zBotFields.partial().extend({
  enabled: z.boolean().optional(),
  draft: z.unknown().optional(),
  /** The bot's updatedAt the editor started from; a newer one means someone else saved in between. */
  expectedUpdatedAt: z.string().max(40).optional(),
});

const zTriggerCreate = z.object({
  type: z.enum(RPA_TRIGGER_TYPES),
  name: z.string().trim().max(120).optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).default({}),
});
const zTriggerPatch = z.object({ name: z.string().trim().max(120).optional(), enabled: z.boolean().optional(), config: z.record(z.string(), z.unknown()).optional() });

const zDatasetColumns = z.array(z.object({ name: z.string().trim().min(1).max(60), type: z.enum(RPA_COLUMN_TYPES), required: z.boolean().optional() })).max(100);

const zVaultBase = z.object({
  description: z.string().max(500).optional(),
  access: z.enum(['all', 'selected']).optional(),
  botIds: z.array(zId).max(200).optional(),
  fields: z.record(z.string(), z.string().max(10_000)).optional(),
});

const zQueueFields = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).optional(),
  botId: zId.nullable().optional(),
  maxAttempts: z.number().int().min(1).max(20).optional(),
  slaMinutes: z.number().int().min(1).max(525_600).nullable().optional(),
});

const zItem = z.object({
  reference: z.string().trim().max(200).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  priority: z.union([z.number().int().min(0).max(10), z.enum(['low', 'normal', 'high'])]).optional(),
  deadline: z.string().max(40).nullable().optional(),
});

// ---------------------------------------------------------------- helpers

async function loadBot(ctx: Ctx, id: string): Promise<BotRecord> {
  const [bot] = await ctx.db.select().from(rpaBots).where(eq(rpaBots.id, id));
  if (!bot) throw notFound('Bot');
  return bot;
}

async function loadRun(ctx: Ctx, id: string): Promise<RunRecord> {
  const [run] = await ctx.db.select().from(rpaRuns).where(eq(rpaRuns.id, id));
  if (!run) throw notFound('Run');
  return run;
}

async function loadTrigger(ctx: Ctx, id: string): Promise<TriggerRecord> {
  const [t] = await ctx.db.select().from(rpaTriggers).where(eq(rpaTriggers.id, id));
  if (!t) throw notFound('Trigger');
  return t;
}

async function loadDataset(ctx: Ctx, id: string): Promise<DatasetRecord> {
  const [ds] = await ctx.db.select().from(rpaDatasets).where(eq(rpaDatasets.id, id));
  if (!ds) throw notFound('Dataset');
  return ds;
}

async function loadQueue(ctx: Ctx, id: string) {
  const [q] = await ctx.db.select().from(rpaQueues).where(eq(rpaQueues.id, id));
  if (!q) throw notFound('Work queue');
  return q;
}

async function uniqueSlug(ctx: Ctx, name: string): Promise<string> {
  const base = slugify(name);
  const taken = new Set(
    (await ctx.db.select({ slug: rpaBots.slug }).from(rpaBots).where(sql`${rpaBots.slug} = ${base} or ${rpaBots.slug} like ${`${base}-%`}`)).map((r) => r.slug),
  );
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

const actor = (req: FastifyRequest) => ({ id: req.user!.id, name: req.user!.name });

function waitParam(req: FastifyRequest, maxSec: number): number {
  return clampInt((req.query as Record<string, unknown> | undefined)?.wait, 0, 0, maxSec);
}

function webhookUrl(ctx: Ctx, botId: string, token: string): string {
  return `${ctx.config.baseUrl}/hooks/rpa/${botId}/${token}`;
}

/** Content types a browser would render or run are served as plain bytes. */
function safeMime(mime: string): string {
  const m = mime.toLowerCase().split(';')[0]!.trim();
  if (/^(text\/(csv|plain)|application\/(json|pdf|zip|gzip|vnd\.[\w.+-]+)|image\/(png|jpeg|gif|webp))$/.test(m)) return m;
  return 'application/octet-stream';
}

function sendFile(reply: FastifyReply, name: string, mime: string, data: Buffer) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return reply
    .header('content-type', safeMime(mime))
    .header('content-disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`)
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', "sandbox; default-src 'none'")
    .header('cache-control', 'private, max-age=0')
    .send(data);
}

function fileOut(f: { id: string; name: string; mime: string; size: number; kind: string; createdAt: Date }): RpaFileInfo {
  return { id: f.id, name: f.name, mime: f.mime, size: f.size, kind: f.kind as RpaFileInfo['kind'], createdAt: iso(f.createdAt)! };
}

function priorityValue(p: number | 'low' | 'normal' | 'high' | undefined, fallback: number): number {
  if (p === undefined) return fallback;
  return typeof p === 'number' ? p : RPA_PRIORITIES[p];
}

/** Sub-bot calls that lead back to the bot itself (through published versions). */
async function subBotCycle(ctx: Ctx, botId: string, def: RpaDefinition): Promise<string | null> {
  const defs = await publishedDefinitions(ctx);
  const names = new Map((await ctx.db.select({ id: rpaBots.id, name: rpaBots.name }).from(rpaBots)).map((b) => [b.id, b.name]));
  const seen = new Set<string>();
  const queue: Array<{ id: string; path: string[] }> = referencedBots(def).map((id) => ({ id, path: [id] }));
  while (queue.length) {
    const { id, path } = queue.shift()!;
    if (id === botId) return path.map((p) => names.get(p) ?? p).join(' → ');
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of referencedBots(defs.get(id) ?? EMPTY)) queue.push({ id: next, path: [...path, next] });
  }
  return null;
}

async function cancelQueuedRuns(ctx: Ctx, botId: string, byName: string): Promise<number> {
  const queued = await ctx.db
    .select()
    .from(rpaRuns)
    .where(and(eq(rpaRuns.botId, botId), eq(rpaRuns.status, 'queued'), sql`${rpaRuns.trigger} <> 'debug'`));
  for (const run of queued) await cancelRun(ctx, run, byName);
  return queued.length;
}

/** One bot per work queue: its queue trigger is the link, mirrored in the queue's botId. */
async function linkQueue(ctx: Ctx, queueId: string, botId: string | null): Promise<void> {
  const existing = await ctx.db
    .select()
    .from(rpaTriggers)
    .where(and(eq(rpaTriggers.type, 'queue'), sql`${rpaTriggers.config}->>'queueId' = ${queueId}`));
  const stale = existing.filter((t) => t.botId !== botId).map((t) => t.id);
  if (stale.length) await ctx.db.delete(rpaTriggers).where(inArray(rpaTriggers.id, stale));
  if (botId && !existing.some((t) => t.botId === botId)) {
    await ctx.db.insert(rpaTriggers).values({ botId, type: 'queue', name: '', enabled: true, config: { queueId } });
  }
  await ctx.db.update(rpaQueues).set({ botId }).where(eq(rpaQueues.id, queueId));
}

async function createTrigger(
  ctx: Ctx,
  bot: BotRecord,
  input: { type: RpaTriggerType; name?: string; enabled?: boolean; config: Record<string, unknown> },
): Promise<{ trigger: TriggerRecord; token: string | null }> {
  let config: Record<string, unknown>;
  try {
    config = normalizeTriggerConfig(input.type, input.config);
  } catch (err) {
    throw badRequest(err instanceof Error ? err.message : String(err));
  }
  if (input.type === 'alert') await Promise.all(((config.serviceIds as string[]) ?? []).map((id) => checkService(ctx, id)));
  if (input.type === 'queue') {
    const queueId = String(config.queueId);
    await loadQueue(ctx, queueId);
    await linkQueue(ctx, queueId, bot.id);
    const [t] = await ctx.db
      .select()
      .from(rpaTriggers)
      .where(and(eq(rpaTriggers.botId, bot.id), eq(rpaTriggers.type, 'queue'), sql`${rpaTriggers.config}->>'queueId' = ${queueId}`));
    const [updated] = await ctx.db
      .update(rpaTriggers)
      .set({ name: input.name ?? t!.name, enabled: input.enabled ?? true, updatedAt: new Date() })
      .where(eq(rpaTriggers.id, t!.id))
      .returning();
    return { trigger: updated!, token: null };
  }
  const token = input.type === 'webhook' ? newWebhookToken() : null;
  const enabled = input.enabled ?? true;
  const [trigger] = await ctx.db
    .insert(rpaTriggers)
    .values({
      botId: bot.id,
      type: input.type,
      name: input.name ?? '',
      enabled,
      config,
      tokenHash: token?.hash ?? null,
      tokenPrefix: token?.prefix ?? null,
      nextRunAt: input.type === 'schedule' && enabled ? nextScheduleTime(config as unknown as RpaScheduleConfig, new Date()) : null,
    })
    .returning();
  return { trigger: trigger!, token: token?.token ?? null };
}

function triggerResponse(ctx: Ctx, t: TriggerRecord, token: string | null) {
  return { ...triggerOut(t), ...(token ? { token, url: webhookUrl(ctx, t.botId, token) } : {}) };
}

async function getApproval(ctx: Ctx, id: string) {
  const [row] = await ctx.db.select({ runId: rpaApprovals.runId }).from(rpaApprovals).where(eq(rpaApprovals.id, id));
  const found = row && (await listApprovals(ctx, { runId: row.runId })).find((a) => a.id === id);
  if (!found) throw notFound('Approval');
  return found;
}

/** Rows of a CSV (with a header line) as objects keyed by the dataset's column names. */
function csvRecords(text: string, columnNames: string[], delimiter?: string): Array<Record<string, unknown>> {
  const table = parseCsv(text, delimiter || detectDelimiter(text));
  if (!table.length) throw badRequest('The CSV is empty');
  const header = table[0]!.map((h) => h.trim());
  const byLower = new Map(columnNames.map((c) => [c.toLowerCase(), c]));
  const mapped = header.map((h) => byLower.get(h.toLowerCase()) ?? null);
  const unknown = header.filter((_, i) => mapped[i] === null && header[i] !== '');
  if (unknown.length) throw badRequest(`The dataset has no column ${unknown.map((u) => `"${u}"`).join(', ')} (it has ${columnNames.join(', ')})`);
  return table.slice(1).map((r) => {
    const o: Record<string, unknown> = {};
    mapped.forEach((name, i) => {
      if (name) o[name] = r[i] ?? '';
    });
    return o;
  });
}

function exportDocument(bot: BotRecord, definition: RpaDefinition, triggers: TriggerRecord[]) {
  return {
    format: EXPORT_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    bot: {
      name: bot.name,
      description: bot.description,
      ownerTeam: bot.ownerTeam,
      tags: bot.tags,
      settings: withDefaultSettings(bot.settings),
      definition,
    },
    // Webhook tokens are secrets and are not exported: imported webhooks get new ones.
    triggers: triggers.filter((t) => t.type !== 'queue').map((t) => ({ type: t.type, name: t.name, enabled: t.enabled, config: t.config })),
  };
}

const zImport = z.object({
  format: z.enum([EXPORT_FORMAT, 'opsvorn.rpa.bot']),
  version: z.number().int().min(1).max(1),
  name: z.string().trim().min(1).max(120).optional(),
  bot: z.object({
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).optional(),
    ownerTeam: z.string().max(120).optional(),
    tags: zTags.optional(),
    settings: z.unknown().optional(),
    definition: z.unknown(),
  }),
  triggers: z
    .array(z.object({ type: z.enum(RPA_TRIGGER_TYPES), name: z.string().max(120).optional(), enabled: z.boolean().optional(), config: z.record(z.string(), z.unknown()).default({}) }))
    .max(20)
    .optional(),
});

async function insertBot(
  ctx: Ctx,
  req: FastifyRequest,
  input: { name: string; description?: string; ownerTeam?: string; serviceId?: string | null; tags?: string[]; draft: RpaDefinition; settings: RpaBotSettings },
): Promise<BotRecord> {
  const [bot] = await ctx.db
    .insert(rpaBots)
    .values({
      slug: await uniqueSlug(ctx, input.name),
      name: input.name,
      description: input.description ?? '',
      ownerTeam: input.ownerTeam ?? '',
      serviceId: input.serviceId ?? null,
      tags: input.tags ?? [],
      draft: input.draft,
      settings: input.settings,
      createdBy: req.user!.id,
    })
    .returning();
  return bot!;
}

// ---------------------------------------------------------------- /api/v1 routes

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const rpaRoutes: Routes = async (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ overview, templates, env

  app.get('/rpa/overview', viewer, async () => overview(ctx));

  app.get('/rpa/templates', viewer, async () => RPA_TEMPLATES);

  app.get('/rpa/env', viewer, async () => ({ vars: await getSetting<Record<string, string>>(ctx.db, ENV_KEY, {}) }));

  app.put('/rpa/env', admin, async (req) => {
    const { vars } = parse(z.object({ vars: z.record(z.string(), z.string().max(2000)) }), req.body);
    const entries = Object.entries(vars);
    if (entries.length > 100) throw badRequest('At most 100 environment variables');
    for (const [k] of entries) if (!NAME_RE.test(k)) throw badRequest(`"${k}" must start with a letter or _ and use letters, digits and _`);
    await setSetting(ctx.db, ENV_KEY, Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))));
    await audit(ctx, req, 'rpa.env.update', 'rpa_env', null, { names: entries.map(([k]) => k) });
    return { vars: await getSetting<Record<string, string>>(ctx.db, ENV_KEY, {}) };
  });

  // ------------------------------------------------------------ bots

  app.get('/rpa/bots', viewer, async () => listBots(ctx));

  app.post('/rpa/bots', responder, async (req, reply) => {
    const body = parse(zBotCreate, req.body);
    const template = body.templateId ? RPA_TEMPLATES.find((t) => t.id === body.templateId) : undefined;
    if (body.templateId && !template) throw badRequest(`Unknown template "${body.templateId}"`);
    await checkService(ctx, body.serviceId);
    const draft = body.draft !== undefined ? parseDefinition(body.draft) : template ? structuredClone(template.definition) : EMPTY;
    const settings = await checkSettings(ctx, mergeSettings(withDefaultSettings(template?.settings ?? {}), body.settings ?? {}));
    const bot = await insertBot(ctx, req, { ...body, draft, settings });
    // Template schedules start disabled: they are enabled once the bot is published and tested.
    if (template?.schedule) await createTrigger(ctx, bot, { type: 'schedule', name: '', enabled: false, config: template.schedule as unknown as Record<string, unknown> });
    await audit(ctx, req, 'rpa.bot.create', 'rpa_bot', bot.id, { name: bot.name, template: body.templateId ?? null });
    return reply.code(201).send(await getBot(ctx, bot));
  });

  app.post('/rpa/bots/import', responder, async (req, reply) => {
    const doc = parse(zImport, req.body);
    const draft = parseDefinition(doc.bot.definition);
    const settings = await checkSettings(ctx, withDefaultSettings(doc.bot.settings ? parse(zSettings, doc.bot.settings) as Partial<RpaBotSettings> : {})).catch(() =>
      // Channels and locations rarely exist on another instance: fall back to local defaults.
      ({ ...withDefaultSettings(doc.bot.settings ? (parse(zSettings, doc.bot.settings) as Partial<RpaBotSettings>) : {}), locationId: null, notify: { ...withDefaultSettings({}).notify } }),
    );
    const bot = await insertBot(ctx, req, { name: doc.name ?? doc.bot.name, description: doc.bot.description, ownerTeam: doc.bot.ownerTeam, tags: doc.bot.tags, draft, settings });
    const warnings: string[] = [];
    const tokens: Array<{ triggerId: string; token: string; url: string }> = [];
    for (const t of doc.triggers ?? []) {
      try {
        const { trigger, token } = await createTrigger(ctx, bot, { type: t.type, name: t.name, enabled: false, config: t.config });
        if (token) tokens.push({ triggerId: trigger.id, token, url: webhookUrl(ctx, bot.id, token) });
      } catch (err) {
        warnings.push(`Skipped a ${t.type} trigger: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (doc.triggers?.length) warnings.push('Imported triggers are disabled: enable them after publishing the bot');
    await audit(ctx, req, 'rpa.bot.import', 'rpa_bot', bot.id, { name: bot.name });
    return reply.code(201).send({ bot: await getBot(ctx, bot), warnings, tokens });
  });

  app.get('/rpa/bots/:id', viewer, async (req) => getBot(ctx, await loadBot(ctx, pid(req))));

  app.patch('/rpa/bots/:id', responder, async (req) => {
    const bot = await loadBot(ctx, pid(req));
    const body = parse(zBotPatch, req.body);
    if (body.expectedUpdatedAt && Date.parse(body.expectedUpdatedAt) !== bot.updatedAt.getTime()) {
      throw conflict('Someone else saved this bot after you opened it: reload to see their changes');
    }
    if (body.serviceId !== undefined) await checkService(ctx, body.serviceId);
    const patch: Partial<typeof rpaBots.$inferInsert> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.description !== undefined) patch.description = body.description;
    if (body.ownerTeam !== undefined) patch.ownerTeam = body.ownerTeam;
    if (body.serviceId !== undefined) patch.serviceId = body.serviceId;
    if (body.tags !== undefined) patch.tags = body.tags;
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    if (body.draft !== undefined) patch.draft = parseDefinition(body.draft);
    if (body.settings) patch.settings = await checkSettings(ctx, mergeSettings(withDefaultSettings(bot.settings), body.settings));
    const [updated] = await ctx.db.update(rpaBots).set(patch).where(eq(rpaBots.id, bot.id)).returning();
    if (body.enabled === false && bot.enabled) await cancelQueuedRuns(ctx, bot.id, `${req.user!.name} (bot disabled)`);
    if (body.enabled === true && !bot.enabled) {
      // Schedules restart from now rather than catching up on the time the bot was off.
      await ctx.db.update(rpaTriggers).set({ nextRunAt: null }).where(and(eq(rpaTriggers.botId, bot.id), eq(rpaTriggers.type, 'schedule')));
    }
    const keys = Object.keys(body).filter((k) => k !== 'expectedUpdatedAt');
    if (keys.some((k) => k !== 'draft')) await audit(ctx, req, 'rpa.bot.update', 'rpa_bot', bot.id, { fields: keys });
    return getBot(ctx, updated!);
  });

  app.delete('/rpa/bots/:id', responder, async (req, reply) => {
    const bot = await loadBot(ctx, pid(req));
    const active = await ctx.db.select().from(rpaRuns).where(and(eq(rpaRuns.botId, bot.id), inArray(rpaRuns.status, ['queued', 'running', 'waiting'])));
    for (const run of active) await cancelRun(ctx, run, `${req.user!.name} (bot deleted)`).catch(() => undefined);
    await ctx.db.delete(rpaBots).where(eq(rpaBots.id, bot.id));
    await ctx.db.execute(sql`update rpa_vault set bot_ids = bot_ids - ${bot.id}::text where bot_ids ? ${bot.id}::text`);
    await audit(ctx, req, 'rpa.bot.delete', 'rpa_bot', bot.id, { name: bot.name });
    return reply.code(204).send();
  });

  app.post('/rpa/bots/:id/clone', responder, async (req, reply) => {
    const bot = await loadBot(ctx, pid(req));
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(120).optional() }), req.body);
    const copy = await insertBot(ctx, req, {
      name: name ?? `${bot.name} (copy)`,
      description: bot.description,
      ownerTeam: bot.ownerTeam,
      serviceId: bot.serviceId,
      tags: bot.tags,
      draft: bot.draft ?? EMPTY,
      settings: withDefaultSettings(bot.settings),
    });
    await audit(ctx, req, 'rpa.bot.clone', 'rpa_bot', copy.id, { from: bot.id });
    return reply.code(201).send(await getBot(ctx, copy));
  });

  app.get('/rpa/bots/:id/export', viewer, async (req, reply) => {
    const bot = await loadBot(ctx, pid(req));
    const q = parse(z.object({ source: z.enum(['draft', 'published']).optional() }), req.query);
    const published = (await publishedDefinitions(ctx, [bot.id])).get(bot.id);
    const definition = q.source === 'draft' || !published ? (bot.draft ?? EMPTY) : published;
    const triggers = await ctx.db.select().from(rpaTriggers).where(eq(rpaTriggers.botId, bot.id)).orderBy(asc(rpaTriggers.createdAt));
    reply.header('content-disposition', `attachment; filename="${bot.slug}.opsvorn-bot.json"`);
    return exportDocument(bot, definition, triggers);
  });

  // ------------------------------------------------------------ versions

  app.post('/rpa/bots/:id/publish', responder, async (req) => {
    const id = pid(req);
    const { note } = parse(z.object({ note: z.string().trim().max(500).optional() }), req.body);
    const version = await ctx.mutex.run(`rpa-bot:${id}`, async () => {
      const bot = await loadBot(ctx, id);
      const draft = bot.draft ?? EMPTY;
      const errors = validateDefinition(draft, await validationContext(ctx, bot.id)).filter((i) => i.level === 'error');
      if (errors.length) {
        throw badRequest(`Fix ${errors.length === 1 ? 'this problem' : `these ${errors.length} problems`} before publishing: ${errors.slice(0, 3).map((e) => e.message).join('; ')}${errors.length > 3 ? '…' : ''}`);
      }
      const cycle = await subBotCycle(ctx, bot.id, draft);
      if (cycle) throw badRequest(`The bot would call itself through ${cycle}`);
      if (bot.publishedVersion !== null) {
        const current = (await publishedDefinitions(ctx, [bot.id])).get(bot.id);
        if (current && sameJson(current, draft)) throw conflict(`Nothing changed since version ${bot.publishedVersion}`);
      }
      return ctx.db.transaction(async (tx) => {
        const [top] = await tx.select({ v: max(rpaBotVersions.version) }).from(rpaBotVersions).where(eq(rpaBotVersions.botId, bot.id));
        const next = Number(top?.v ?? 0) + 1;
        await tx.insert(rpaBotVersions).values({ botId: bot.id, version: next, definition: draft, note: note ?? '', publishedBy: req.user!.id });
        await tx.update(rpaBots).set({ publishedVersion: next, updatedAt: new Date() }).where(eq(rpaBots.id, bot.id));
        return next;
      });
    });
    await audit(ctx, req, 'rpa.bot.publish', 'rpa_bot', id, { version, note: note ?? '' });
    return getBot(ctx, await loadBot(ctx, id));
  });

  app.get('/rpa/bots/:id/versions', viewer, async (req) => {
    const bot = await loadBot(ctx, pid(req));
    const list = await ctx.db
      .select({ v: rpaBotVersions, publishedByName: users.name })
      .from(rpaBotVersions)
      .leftJoin(users, eq(users.id, rpaBotVersions.publishedBy))
      .where(eq(rpaBotVersions.botId, bot.id))
      .orderBy(desc(rpaBotVersions.version));
    const counts = await ctx.db
      .select({ version: rpaRuns.version, n: sql<number>`count(*)::int` })
      .from(rpaRuns)
      .where(eq(rpaRuns.botId, bot.id))
      .groupBy(rpaRuns.version);
    const countBy = new Map(counts.map((c) => [c.version, Number(c.n)]));
    return list.map(({ v, publishedByName }) => ({
      id: v.id,
      version: v.version,
      note: v.note,
      publishedByName: publishedByName ?? null,
      publishedAt: iso(v.createdAt)!,
      stepCount: countSteps(v.definition),
      runs: countBy.get(v.version) ?? 0,
    }));
  });

  app.get('/rpa/bots/:id/versions/:version', viewer, async (req) => {
    const { id, version } = parse(z.object({ id: zId, version: z.coerce.number().int().min(1) }), req.params);
    const [row] = await ctx.db
      .select({ v: rpaBotVersions, publishedByName: users.name })
      .from(rpaBotVersions)
      .leftJoin(users, eq(users.id, rpaBotVersions.publishedBy))
      .where(and(eq(rpaBotVersions.botId, id), eq(rpaBotVersions.version, version)));
    if (!row) throw notFound('Version');
    return { version: row.v.version, note: row.v.note, publishedAt: iso(row.v.createdAt), publishedByName: row.publishedByName ?? null, definition: row.v.definition };
  });

  app.get('/rpa/bots/:id/diff', viewer, async (req) => {
    const bot = await loadBot(ctx, pid(req));
    const q = parse(z.object({ from: z.string().max(10).optional(), to: z.string().max(10).optional() }), req.query);
    const pick = async (ref: string | undefined, fallback: 'draft' | 'published') => {
      const r = ref ?? fallback;
      if (r === 'draft') return { label: 'Draft', definition: bot.draft ?? EMPTY };
      const n = r === 'published' ? bot.publishedVersion : Number(r);
      if (!n || !Number.isInteger(n)) return { label: 'Nothing published', definition: EMPTY };
      const [v] = await ctx.db
        .select({ definition: rpaBotVersions.definition })
        .from(rpaBotVersions)
        .where(and(eq(rpaBotVersions.botId, bot.id), eq(rpaBotVersions.version, n)));
      if (!v) throw notFound(`Version ${n}`);
      return { label: `Version ${n}`, definition: v.definition };
    };
    const [from, to] = await Promise.all([pick(q.from, 'published'), pick(q.to, 'draft')]);
    return { from: from.label, to: to.label, changes: diffDefinitions(from.definition, to.definition) };
  });

  app.post('/rpa/bots/:id/rollback', responder, async (req) => {
    const id = pid(req);
    const { version } = parse(z.object({ version: z.number().int().min(1) }), req.body);
    const next = await ctx.mutex.run(`rpa-bot:${id}`, async () => {
      const bot = await loadBot(ctx, id);
      const [old] = await ctx.db
        .select({ definition: rpaBotVersions.definition })
        .from(rpaBotVersions)
        .where(and(eq(rpaBotVersions.botId, id), eq(rpaBotVersions.version, version)));
      if (!old) throw notFound(`Version ${version}`);
      if (bot.publishedVersion === version) throw conflict(`Version ${version} is already the published version`);
      const current = bot.publishedVersion ? (await publishedDefinitions(ctx, [id])).get(id) : undefined;
      // The draft follows the rollback unless it holds unpublished work.
      const draftClean = !current || sameJson(current, bot.draft);
      return ctx.db.transaction(async (tx) => {
        const [top] = await tx.select({ v: max(rpaBotVersions.version) }).from(rpaBotVersions).where(eq(rpaBotVersions.botId, id));
        const n = Number(top?.v ?? 0) + 1;
        await tx.insert(rpaBotVersions).values({ botId: id, version: n, definition: old.definition, note: `Rollback to version ${version}`, publishedBy: req.user!.id });
        await tx
          .update(rpaBots)
          .set({ publishedVersion: n, updatedAt: new Date(), ...(draftClean ? { draft: old.definition } : {}) })
          .where(eq(rpaBots.id, id));
        return n;
      });
    });
    await audit(ctx, req, 'rpa.bot.rollback', 'rpa_bot', id, { to: version, version: next });
    return getBot(ctx, await loadBot(ctx, id));
  });

  // ------------------------------------------------------------ health

  app.get('/rpa/bots/:id/health', viewer, async (req) => {
    const bot = await loadBot(ctx, pid(req));
    const days = clampInt((req.query as Record<string, unknown>).days, 14, 1, 90);
    return botHealth(ctx, bot, days);
  });

  // ------------------------------------------------------------ runs

  app.post('/rpa/bots/:id/runs', responder, async (req, reply) => {
    const bot = await loadBot(ctx, pid(req));
    const body = parse(z.object({ inputs: zInputs.optional(), priority: z.enum(['low', 'normal', 'high']).optional() }), req.body);
    const run = await createRun(ctx, {
      bot,
      trigger: req.user!.via === 'api_key' ? 'api' : 'manual',
      triggerDetail: { by: req.user!.name, via: req.user!.via },
      inputs: body.inputs ?? {},
      priority: body.priority ? RPA_PRIORITIES[body.priority] : undefined,
      createdBy: req.user!.id,
    });
    const wait = waitParam(req, 300);
    const final = wait ? await waitForRun(ctx, run.id, wait * 1000) : run;
    const join = await getRunRow(ctx, run.id);
    const done = final && (RPA_FINAL_STATUSES as string[]).concat('waiting').includes(final.status);
    return reply.code(wait && done ? 200 : 202).send(runOut(join!));
  });

  app.post('/rpa/bots/:id/runs/batch', responder, async (req, reply) => {
    const bot = await loadBot(ctx, pid(req));
    const body = parse(
      z.object({
        datasetId: zId,
        inputs: zInputs.optional(),
        /** Input name → column name, for inputs whose column has another name. */
        mapping: z.record(z.string(), z.string()).optional(),
        limit: z.number().int().min(1).max(MAX_BATCH_RUNS).optional(),
        priority: z.enum(['low', 'normal', 'high']).optional(),
      }),
      req.body,
    );
    const ds = await loadDataset(ctx, body.datasetId);
    const def = (await publishedDefinitions(ctx, [bot.id])).get(bot.id);
    if (!def) throw conflict(`Publish "${bot.name}" before running it`);
    if (!bot.enabled) throw conflict(`The bot "${bot.name}" is disabled`);
    const limit = body.limit ?? MAX_BATCH_RUNS;
    const list = await ctx.db
      .select()
      .from(rpaDatasetRows)
      .where(eq(rpaDatasetRows.datasetId, ds.id))
      .orderBy(asc(rpaDatasetRows.id))
      .limit(limit + 1);
    const rowsToRun = list.slice(0, limit);
    if (!rowsToRun.length) throw badRequest(`"${ds.name}" has no rows`);
    const inputsFor = (data: Record<string, unknown>) => {
      const out: Record<string, unknown> = { ...(body.inputs ?? {}) };
      for (const input of def.inputs ?? []) {
        const column = body.mapping?.[input.name] ?? input.name;
        if (Object.hasOwn(data, column) && data[column] !== null) out[input.name] = data[column];
      }
      return out;
    };
    const problems: string[] = [];
    rowsToRun.forEach((r, i) => {
      const { errors } = resolveInputs(def.inputs ?? [], inputsFor(r.data));
      if (errors.length && problems.length < 5) problems.push(`Row ${i + 1}: ${errors.join('; ')}`);
    });
    if (problems.length) throw badRequest(problems.join('\n'));
    const batchId = crypto.randomUUID();
    const runIds: string[] = [];
    for (const r of rowsToRun) {
      const run = await createRun(ctx, {
        bot,
        trigger: 'dataset',
        triggerDetail: { batchId, datasetId: ds.id, datasetName: ds.name, rowId: r.id, key: r.key, by: req.user!.name },
        inputs: inputsFor(r.data),
        priority: body.priority ? RPA_PRIORITIES[body.priority] : undefined,
        createdBy: req.user!.id,
        noKick: true,
      });
      runIds.push(run.id);
    }
    kick(ctx);
    await audit(ctx, req, 'rpa.run.batch', 'rpa_bot', bot.id, { datasetId: ds.id, runs: runIds.length });
    return reply.code(202).send({ batchId, runs: runIds.length, runIds, skipped: Math.max(0, list.length - rowsToRun.length) });
  });

  app.post('/rpa/bots/:id/debug', responder, async (req, reply) => {
    const bot = await loadBot(ctx, pid(req));
    const body = parse(z.object({ definition: z.unknown().optional(), inputs: zInputs.optional(), untilStepId: z.string().max(80).nullable().optional() }), req.body);
    const definition = body.definition !== undefined ? parseDefinition(body.definition) : (bot.draft ?? EMPTY);
    const run = await createRun(ctx, {
      bot,
      trigger: 'debug',
      triggerDetail: { by: req.user!.name },
      definition,
      inputs: body.inputs ?? {},
      debug: { untilStepId: body.untilStepId ?? null },
      priority: RPA_PRIORITIES.high,
      createdBy: req.user!.id,
    });
    return reply.code(202).send(runOut((await getRunRow(ctx, run.id))!));
  });

  app.post('/rpa/bots/:id/picker', responder, async (req, reply) => {
    const bot = await loadBot(ctx, pid(req));
    const body = parse(
      z.object({
        url: z.string().trim().max(2000).optional(),
        untilStepId: z.string().max(80).optional(),
        definition: z.unknown().optional(),
        inputs: zInputs.optional(),
      }),
      req.body,
    );
    if (body.url && !/^https?:\/\//i.test(body.url)) throw badRequest('The page address must start with http:// or https://');
    if (!body.url && !body.untilStepId) throw badRequest('Enter a page address, or choose the step to stop at');
    const base = body.definition !== undefined ? parseDefinition(body.definition) : (bot.draft ?? EMPTY);
    // With only an address the picker opens it directly; with a step it first runs the steps before it.
    const definition = body.untilStepId ? base : { inputs: base.inputs, outputs: [], steps: [] };
    const run = await createRun(ctx, {
      bot,
      trigger: 'debug',
      triggerDetail: { by: req.user!.name, picker: true },
      definition,
      inputs: body.inputs ?? {},
      debug: { untilStepId: body.untilStepId ?? null, snapshot: { url: body.url ?? null } },
      priority: RPA_PRIORITIES.high,
      createdBy: req.user!.id,
    });
    return reply.code(202).send(runOut((await getRunRow(ctx, run.id))!));
  });

  app.get('/rpa/runs', viewer, async (req) => {
    const q = parse(
      z.object({
        botId: zId.optional(),
        status: z.string().max(200).optional(),
        trigger: z.enum(RPA_RUN_TRIGGERS).optional(),
        before: z.string().max(40).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
        includeDebug: z.enum(['true', 'false', '1', '0']).optional(),
      }),
      req.query,
    );
    const status = q.status?.split(',').filter((s): s is RpaRunStatus => (RPA_RUN_STATUSES as readonly string[]).includes(s));
    const before = q.before && !Number.isNaN(Date.parse(q.before)) ? new Date(q.before) : undefined;
    return listRuns(ctx, { botId: q.botId, status, trigger: q.trigger, before, limit: q.limit, includeDebug: q.includeDebug === 'true' || q.includeDebug === '1' });
  });

  app.get('/rpa/runs/:id', viewer, async (req) => {
    const join = await getRunRow(ctx, pid(req));
    if (!join) throw notFound('Run');
    return getRunDetail(ctx, join);
  });

  app.get('/rpa/runs/:id/diff', viewer, async (req) => {
    const run = await loadRun(ctx, pid(req));
    const { base } = parse(z.object({ base: zId.optional() }), req.query);
    return runDiff(ctx, run, base);
  });

  app.get('/rpa/runs/:id/snapshot', viewer, async (req) => {
    const run = await loadRun(ctx, pid(req));
    const [file] = await ctx.db
      .select({ data: rpaFiles.data })
      .from(rpaFiles)
      .where(and(eq(rpaFiles.runId, run.id), eq(rpaFiles.kind, 'snapshot')))
      .orderBy(desc(rpaFiles.createdAt))
      .limit(1);
    if (!file) {
      if (!(RPA_FINAL_STATUSES as string[]).includes(run.status)) throw conflict('The page is still loading');
      throw notFound('Page snapshot');
    }
    return JSON.parse(file.data.toString('utf8')) as RpaPickerResult;
  });

  app.post('/rpa/runs/:id/cancel', responder, async (req) => {
    const run = await loadRun(ctx, pid(req));
    if (!['queued', 'running', 'waiting'].includes(run.status)) throw conflict(`The run already ended (${run.status})`);
    const status = await cancelRun(ctx, run, req.user!.name);
    await audit(ctx, req, 'rpa.run.cancel', 'rpa_run', run.id, { bot: run.botId, number: run.number });
    return { status };
  });

  app.post('/rpa/runs/:id/rerun', responder, async (req, reply) => {
    const run = await loadRun(ctx, pid(req));
    const bot = await loadBot(ctx, run.botId);
    const { inputs } = parse(z.object({ inputs: zInputs.optional() }), req.body);
    const merged = { ...run.inputs, ...(inputs ?? {}) };
    const created =
      run.version === null
        ? await createRun(ctx, {
            bot,
            trigger: 'debug',
            triggerDetail: { by: req.user!.name, rerunOf: run.number },
            definition: run.definition ?? bot.draft ?? EMPTY,
            debug: (run.debug as { untilStepId: string | null; snapshot?: { url: string | null } | null } | null) ?? { untilStepId: null },
            inputs: merged,
            rerunOf: run.id,
            createdBy: req.user!.id,
          })
        : await createRun(ctx, {
            bot,
            trigger: 'rerun',
            triggerDetail: { by: req.user!.name, rerunOf: run.number },
            version: run.version,
            inputs: merged,
            rerunOf: run.id,
            createdBy: req.user!.id,
          });
    return reply.code(202).send(runOut((await getRunRow(ctx, created.id))!));
  });

  // ------------------------------------------------------------ files and assets

  app.get('/rpa/files/:id', viewer, async (req, reply) => {
    const [file] = await ctx.db.select().from(rpaFiles).where(eq(rpaFiles.id, pid(req)));
    if (!file) throw notFound('File');
    return sendFile(reply, file.name, file.mime, file.data);
  });

  app.get('/rpa/bots/:id/assets', viewer, async (req) => {
    const bot = await loadBot(ctx, pid(req));
    const list = await ctx.db
      .select({ id: rpaFiles.id, name: rpaFiles.name, mime: rpaFiles.mime, size: rpaFiles.size, kind: rpaFiles.kind, createdAt: rpaFiles.createdAt })
      .from(rpaFiles)
      .where(and(eq(rpaFiles.botId, bot.id), eq(rpaFiles.kind, 'asset')))
      .orderBy(asc(rpaFiles.name));
    return list.map(fileOut);
  });

  app.post('/rpa/bots/:id/assets', { ...responder, bodyLimit: 3 * 1024 * 1024 }, async (req, reply) => {
    const bot = await loadBot(ctx, pid(req));
    const body = parse(
      z.object({
        name: z.string().trim().regex(/^[\w.\- ()]{1,120}$/, 'Use letters, digits, spaces and . - _ ( ) in file names'),
        mime: z.string().max(100).optional(),
        data: z.string().max(2 * 1024 * 1024),
      }),
      req.body,
    );
    const data = Buffer.from(body.data, 'base64');
    if (!data.length) throw badRequest('The file is empty');
    if (data.length > RPA_LIMITS.maxAssetBytes) throw badRequest(`Files are limited to ${RPA_LIMITS.maxAssetBytes / 1024} KB`);
    const file = await ctx.db.transaction(async (tx) => {
      await tx.delete(rpaFiles).where(and(eq(rpaFiles.botId, bot.id), eq(rpaFiles.kind, 'asset'), eq(rpaFiles.name, body.name)));
      const [f] = await tx
        .insert(rpaFiles)
        .values({ botId: bot.id, kind: 'asset', name: body.name, mime: body.mime || 'application/octet-stream', size: data.length, data })
        .returning({ id: rpaFiles.id, name: rpaFiles.name, mime: rpaFiles.mime, size: rpaFiles.size, kind: rpaFiles.kind, createdAt: rpaFiles.createdAt });
      return f!;
    });
    await audit(ctx, req, 'rpa.asset.upload', 'rpa_bot', bot.id, { name: body.name, size: data.length });
    return reply.code(201).send(fileOut(file));
  });

  app.delete('/rpa/bots/:id/assets/:fileId', responder, async (req, reply) => {
    const { id, fileId } = parse(z.object({ id: zId, fileId: zId }), req.params);
    const res = await ctx.db
      .delete(rpaFiles)
      .where(and(eq(rpaFiles.id, fileId), eq(rpaFiles.botId, id), eq(rpaFiles.kind, 'asset')))
      .returning({ name: rpaFiles.name });
    if (!res.length) throw notFound('File');
    await audit(ctx, req, 'rpa.asset.delete', 'rpa_bot', id, { name: res[0]!.name });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ triggers

  app.get('/rpa/bots/:id/triggers', viewer, async (req) => {
    const bot = await loadBot(ctx, pid(req));
    const list = await ctx.db.select().from(rpaTriggers).where(eq(rpaTriggers.botId, bot.id)).orderBy(asc(rpaTriggers.createdAt));
    return list.map(triggerOut);
  });

  app.post('/rpa/bots/:id/triggers', responder, async (req, reply) => {
    const bot = await loadBot(ctx, pid(req));
    const body = parse(zTriggerCreate, req.body);
    const count = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(rpaTriggers).where(eq(rpaTriggers.botId, bot.id));
    if (Number(count[0]?.n ?? 0) >= 20) throw badRequest('A bot may have at most 20 triggers');
    const { trigger, token } = await createTrigger(ctx, bot, body);
    await audit(ctx, req, 'rpa.trigger.create', 'rpa_trigger', trigger.id, { bot: bot.id, type: trigger.type });
    return reply.code(201).send(triggerResponse(ctx, trigger, token));
  });

  app.patch('/rpa/triggers/:id', responder, async (req) => {
    const t = await loadTrigger(ctx, pid(req));
    const body = parse(zTriggerPatch, req.body);
    const patch: Partial<typeof rpaTriggers.$inferInsert> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    let config = t.config;
    if (body.config) {
      if (t.type === 'queue') throw badRequest('Change the work queue on the queue itself');
      try {
        config = normalizeTriggerConfig(t.type as RpaTriggerType, body.config);
      } catch (err) {
        throw badRequest(err instanceof Error ? err.message : String(err));
      }
      if (t.type === 'alert') await Promise.all(((config.serviceIds as string[]) ?? []).map((id) => checkService(ctx, id)));
      patch.config = config;
    }
    if (t.type === 'schedule') {
      const enabled = body.enabled ?? t.enabled;
      if (body.config || (body.enabled === true && !t.enabled)) patch.nextRunAt = enabled ? nextScheduleTime(config as unknown as RpaScheduleConfig, new Date()) : null;
      if (!enabled) patch.nextRunAt = null;
      if (body.config || body.enabled !== undefined) patch.lastError = null;
    }
    const [updated] = await ctx.db.update(rpaTriggers).set(patch).where(eq(rpaTriggers.id, t.id)).returning();
    await audit(ctx, req, 'rpa.trigger.update', 'rpa_trigger', t.id, { fields: Object.keys(body) });
    return triggerOut(updated!);
  });

  app.delete('/rpa/triggers/:id', responder, async (req, reply) => {
    const t = await loadTrigger(ctx, pid(req));
    await ctx.db.delete(rpaTriggers).where(eq(rpaTriggers.id, t.id));
    if (t.type === 'queue') {
      await ctx.db
        .update(rpaQueues)
        .set({ botId: null })
        .where(and(eq(rpaQueues.id, String((t.config as { queueId?: string }).queueId ?? '')), eq(rpaQueues.botId, t.botId)))
        .catch(() => undefined);
    }
    await audit(ctx, req, 'rpa.trigger.delete', 'rpa_trigger', t.id, { bot: t.botId, type: t.type });
    return reply.code(204).send();
  });

  app.post('/rpa/triggers/:id/rotate', responder, async (req) => {
    const t = await loadTrigger(ctx, pid(req));
    if (t.type !== 'webhook') throw badRequest('Only webhook triggers have a token');
    const token = newWebhookToken();
    const [updated] = await ctx.db
      .update(rpaTriggers)
      .set({ tokenHash: token.hash, tokenPrefix: token.prefix, updatedAt: new Date() })
      .where(eq(rpaTriggers.id, t.id))
      .returning();
    await audit(ctx, req, 'rpa.trigger.rotate', 'rpa_trigger', t.id, { bot: t.botId });
    return triggerResponse(ctx, updated!, token.token);
  });

  app.post('/rpa/schedules/preview', viewer, async (req) => {
    const body = parse(
      z.object({
        cron: z.string().max(200),
        timezone: z.string().max(64).optional(),
        businessHours: z.unknown().optional(),
        count: z.number().int().min(1).max(20).optional(),
      }),
      req.body,
    );
    try {
      const cfg = normalizeTriggerConfig('schedule', body) as unknown as RpaScheduleConfig;
      return { ok: true, times: upcomingTimes(cfg, body.count ?? 5).map((d) => d.toISOString()), timezone: cfg.timezone };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), times: [] };
    }
  });

  // ------------------------------------------------------------ approvals

  app.get('/rpa/approvals', viewer, async (req) => {
    const q = parse(
      z.object({ status: z.enum(['pending', 'approved', 'rejected', 'expired', 'all']).optional(), botId: zId.optional(), limit: z.coerce.number().int().min(1).max(500).optional() }),
      req.query,
    );
    const status = q.status ?? 'pending';
    return listApprovals(ctx, { status: status === 'all' ? undefined : status, botId: q.botId, limit: q.limit });
  });

  app.get('/rpa/approvals/:id', viewer, async (req) => getApproval(ctx, pid(req)));

  app.post('/rpa/approvals/:id/decision', responder, async (req) => {
    const id = pid(req);
    const body = parse(z.object({ approved: z.boolean(), comment: z.string().trim().max(2000).optional() }), req.body);
    await decideApproval(ctx, id, body.approved, body.comment || null, actor(req));
    await audit(ctx, req, body.approved ? 'rpa.approval.approve' : 'rpa.approval.reject', 'rpa_approval', id, { comment: body.comment ?? null });
    return getApproval(ctx, id);
  });

  // ------------------------------------------------------------ datasets

  app.get('/rpa/datasets', viewer, async () => listDatasets(ctx));

  app.post('/rpa/datasets/preview', { ...viewer, bodyLimit: CSV_BODY_LIMIT }, async (req) => {
    const body = parse(z.object({ csv: z.string().max(CSV_BODY_LIMIT), delimiter: z.string().max(1).optional() }), req.body);
    const delimiter = body.delimiter || detectDelimiter(body.csv);
    const table = parseCsv(body.csv, delimiter);
    if (!table.length) throw badRequest('The CSV is empty');
    const header = table[0]!.map((h, i) => h.trim() || `column_${i + 1}`);
    const data = table.slice(1);
    return {
      delimiter,
      columns: inferColumns(header, data),
      rows: data.slice(0, 20).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? '']))),
      total: data.length,
    };
  });

  app.post('/rpa/datasets', { ...responder, bodyLimit: CSV_BODY_LIMIT }, async (req, reply) => {
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(120),
        description: z.string().max(1000).optional(),
        columns: zDatasetColumns.optional(),
        uniqueKey: z.string().max(60).nullable().optional(),
        csv: z.string().max(CSV_BODY_LIMIT).optional(),
        delimiter: z.string().max(1).optional(),
        rows: z.array(z.record(z.string(), z.unknown())).max(RPA_LIMITS.maxDatasetRows).optional(),
      }),
      req.body,
    );
    let columns = body.columns;
    let records = body.rows ?? [];
    if (body.csv !== undefined) {
      const table = parseCsv(body.csv, body.delimiter || detectDelimiter(body.csv));
      if (!table.length) throw badRequest('The CSV is empty');
      const header = table[0]!.map((h) => h.trim());
      columns ??= inferColumns(header, table.slice(1));
      records = csvRecords(body.csv, columns.map((c) => c.name), body.delimiter);
    }
    if (!columns?.length) throw badRequest('Add at least one column');
    const uniqueKey = body.uniqueKey || null;
    checkColumns(columns, uniqueKey);
    if (records.length > RPA_LIMITS.maxDatasetRows) throw badRequest(`A dataset may hold at most ${RPA_LIMITS.maxDatasetRows} rows`);
    coerceRows({ columns, uniqueKey }, records);
    const [ds] = await ctx.db
      .insert(rpaDatasets)
      .values({ name: body.name, description: body.description ?? '', columns, uniqueKey })
      .returning()
      .catch((err: unknown) => {
        if (pgErrorCode(err) === '23505') throw conflict(`A dataset named "${body.name}" already exists`);
        throw err;
      });
    let result = { inserted: 0, updated: 0, skipped: 0, total: 0 };
    if (records.length) {
      try {
        result = await importRows(ctx, ds!, records, 'append');
      } catch (err) {
        await ctx.db.delete(rpaDatasets).where(eq(rpaDatasets.id, ds!.id));
        throw err;
      }
    }
    await audit(ctx, req, 'rpa.dataset.create', 'rpa_dataset', ds!.id, { name: ds!.name, rows: result.inserted });
    const [out] = await listDatasets(ctx, ds!.id);
    return reply.code(201).send({ ...out!, import: result });
  });

  app.get('/rpa/datasets/:id', viewer, async (req) => {
    const [ds] = await listDatasets(ctx, pid(req));
    if (!ds) throw notFound('Dataset');
    return ds;
  });

  app.patch('/rpa/datasets/:id', responder, async (req) => {
    const ds = await loadDataset(ctx, pid(req));
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(120).optional(),
        description: z.string().max(1000).optional(),
        columns: zDatasetColumns.min(1).optional(),
        uniqueKey: z.string().max(60).nullable().optional(),
        /** Old column name → new name, so renamed columns keep their values. */
        renames: z.record(z.string(), z.string()).optional(),
      }),
      req.body,
    );
    if (body.columns || body.uniqueKey !== undefined) {
      await migrateRows(ctx, ds, body.columns ?? ds.columns, body.uniqueKey === undefined ? ds.uniqueKey : body.uniqueKey || null, body.renames ?? {});
    }
    if (body.name !== undefined || body.description !== undefined) {
      await ctx.db
        .update(rpaDatasets)
        .set({ ...(body.name !== undefined ? { name: body.name } : {}), ...(body.description !== undefined ? { description: body.description } : {}), updatedAt: new Date() })
        .where(eq(rpaDatasets.id, ds.id))
        .catch((err: unknown) => {
          if (pgErrorCode(err) === '23505') throw conflict(`A dataset named "${body.name}" already exists`);
          throw err;
        });
    }
    await audit(ctx, req, 'rpa.dataset.update', 'rpa_dataset', ds.id, { fields: Object.keys(body) });
    const [out] = await listDatasets(ctx, ds.id);
    return out;
  });

  app.delete('/rpa/datasets/:id', responder, async (req, reply) => {
    const id = pid(req);
    const [ds] = await listDatasets(ctx, id);
    if (!ds) throw notFound('Dataset');
    const { force } = parse(z.object({ force: z.enum(['true', 'false']).optional() }), req.query);
    if (ds.usedBy.length && force !== 'true') throw conflict(`"${ds.name}" is used by ${ds.usedBy.map((b) => b.name).join(', ')}`);
    await ctx.db.delete(rpaDatasets).where(eq(rpaDatasets.id, id));
    await audit(ctx, req, 'rpa.dataset.delete', 'rpa_dataset', id, { name: ds.name });
    return reply.code(204).send();
  });

  app.get('/rpa/datasets/:id/rows', viewer, async (req) => {
    const ds = await loadDataset(ctx, pid(req));
    const q = parse(
      z.object({ offset: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(1000).optional(), q: z.string().max(200).optional() }),
      req.query,
    );
    const where = and(eq(rpaDatasetRows.datasetId, ds.id), q.q ? sql`${rpaDatasetRows.data}::text ilike ${`%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`}` : undefined);
    const [list, total] = await Promise.all([
      ctx.db
        .select()
        .from(rpaDatasetRows)
        .where(where)
        .orderBy(asc(rpaDatasetRows.id))
        .offset(q.offset ?? 0)
        .limit(q.limit ?? 100),
      ctx.db.select({ n: sql<number>`count(*)::int` }).from(rpaDatasetRows).where(where),
    ]);
    return {
      total: Number(total[0]?.n ?? 0),
      rows: list.map((r) => ({ id: r.id, key: r.key, data: r.data, updatedAt: iso(r.updatedAt)! })),
    };
  });

  app.post('/rpa/datasets/:id/rows', { ...responder, bodyLimit: CSV_BODY_LIMIT }, async (req) => {
    const ds = await loadDataset(ctx, pid(req));
    const body = parse(
      z.object({ rows: z.array(z.record(z.string(), z.unknown())).min(1).max(RPA_LIMITS.maxDatasetRows), mode: z.enum(['append', 'upsert', 'replace']).optional() }),
      req.body,
    );
    const result = await importRows(ctx, ds, body.rows, body.mode ?? 'append', true);
    await audit(ctx, req, 'rpa.dataset.rows', 'rpa_dataset', ds.id, { mode: body.mode ?? 'append', ...result });
    return result;
  });

  app.post('/rpa/datasets/:id/import', { ...responder, bodyLimit: CSV_BODY_LIMIT }, async (req) => {
    const ds = await loadDataset(ctx, pid(req));
    const body = parse(
      z.object({ csv: z.string().max(CSV_BODY_LIMIT), mode: z.enum(['append', 'upsert', 'replace']).optional(), delimiter: z.string().max(1).optional() }),
      req.body,
    );
    const records = csvRecords(body.csv, ds.columns.map((c) => c.name), body.delimiter);
    if (!records.length) throw badRequest('The CSV has a header but no rows');
    const result = await importRows(ctx, ds, records, body.mode ?? 'append', true);
    await audit(ctx, req, 'rpa.dataset.import', 'rpa_dataset', ds.id, { mode: body.mode ?? 'append', ...result });
    return result;
  });

  app.get('/rpa/datasets/:id/export', viewer, async (req, reply) => {
    const ds = await loadDataset(ctx, pid(req));
    const list = await ctx.db.select({ data: rpaDatasetRows.data }).from(rpaDatasetRows).where(eq(rpaDatasetRows.datasetId, ds.id)).orderBy(asc(rpaDatasetRows.id));
    const csv = toCsv(
      ds.columns.map((c) => c.name),
      list.map((r) => r.data),
    );
    return sendFile(reply, `${slugify(ds.name)}.csv`, 'text/csv', Buffer.from(csv));
  });

  app.patch('/rpa/datasets/:id/rows/:rowId', responder, async (req) => {
    const { id, rowId } = parse(z.object({ id: zId, rowId: z.coerce.number().int().positive() }), req.params);
    const ds = await loadDataset(ctx, id);
    const { data } = parse(z.object({ data: z.record(z.string(), z.unknown()) }), req.body);
    const [typed] = coerceRows(ds, [data], true);
    return ctx.mutex.run(`rpa-dataset:${ds.id}`, async () => {
      const [row] = await ctx.db.select().from(rpaDatasetRows).where(and(eq(rpaDatasetRows.id, rowId), eq(rpaDatasetRows.datasetId, ds.id)));
      if (!row) throw notFound('Row');
      const merged = { ...row.data, ...typed };
      const key = ds.uniqueKey ? (merged[ds.uniqueKey] === null || merged[ds.uniqueKey] === undefined || merged[ds.uniqueKey] === '' ? null : String(merged[ds.uniqueKey])) : null;
      if (ds.uniqueKey && key === null) throw badRequest(`${ds.uniqueKey} (the unique key) is required`);
      const [updated] = await ctx.db
        .update(rpaDatasetRows)
        .set({ data: merged, key, updatedAt: new Date() })
        .where(eq(rpaDatasetRows.id, row.id))
        .returning()
        .catch((err: unknown) => {
          if (pgErrorCode(err) === '23505') throw conflict(`Another row already has ${ds.uniqueKey} = ${key}`);
          throw err;
        });
      await ctx.db.update(rpaDatasets).set({ updatedAt: new Date() }).where(eq(rpaDatasets.id, ds.id));
      return { id: updated!.id, key: updated!.key, data: updated!.data, updatedAt: iso(updated!.updatedAt)! };
    });
  });

  app.post('/rpa/datasets/:id/rows/delete', responder, async (req) => {
    const ds = await loadDataset(ctx, pid(req));
    const { ids } = parse(z.object({ ids: z.array(z.number().int().positive()).min(1).max(5000) }), req.body);
    const res = await ctx.mutex.run(`rpa-dataset:${ds.id}`, () =>
      ctx.db
        .delete(rpaDatasetRows)
        .where(and(eq(rpaDatasetRows.datasetId, ds.id), inArray(rpaDatasetRows.id, ids)))
        .returning({ id: rpaDatasetRows.id }),
    );
    await ctx.db.update(rpaDatasets).set({ updatedAt: new Date() }).where(eq(rpaDatasets.id, ds.id));
    return { deleted: res.length };
  });

  // ------------------------------------------------------------ vault

  app.get('/rpa/vault', viewer, async () => listVault(ctx));

  app.post('/rpa/vault', admin, async (req, reply) => {
    const body = parse(zVaultBase.extend({ name: z.string().trim().regex(VAULT_NAME_RE, 'Names start with a letter and use letters, digits and _ (up to 60)'), type: z.enum(RPA_VAULT_TYPES) }), req.body);
    const sealed = sealVaultFields(ctx, body.type as RpaVaultType, body.fields ?? {}, null);
    const [row] = await ctx.db
      .insert(rpaVault)
      .values({
        name: body.name,
        type: body.type,
        description: body.description ?? '',
        sealed: sealed.sealed,
        fieldNames: sealed.fieldNames,
        access: body.access ?? 'all',
        botIds: body.botIds ?? [],
        createdBy: req.user!.id,
      })
      .returning()
      .catch((err: unknown) => {
        if (pgErrorCode(err) === '23505') throw conflict(`The vault already has an entry named "${body.name}"`);
        throw err;
      });
    await audit(ctx, req, 'rpa.vault.create', 'rpa_vault', row!.id, { name: row!.name, type: row!.type });
    return reply.code(201).send((await listVault(ctx)).find((v) => v.id === row!.id));
  });

  app.patch('/rpa/vault/:id', admin, async (req) => {
    const id = pid(req);
    const [row] = await ctx.db.select().from(rpaVault).where(eq(rpaVault.id, id));
    if (!row) throw notFound('Vault entry');
    const body = parse(zVaultBase, req.body);
    const patch: Partial<typeof rpaVault.$inferInsert> = { updatedAt: new Date() };
    if (body.description !== undefined) patch.description = body.description;
    if (body.access !== undefined) patch.access = body.access;
    if (body.botIds !== undefined) patch.botIds = body.botIds;
    if (body.fields && Object.keys(body.fields).length) {
      // Empty values keep the stored ones for required fields (the form never shows them).
      const given = Object.fromEntries(Object.entries(body.fields).filter(([k, v]) => v !== '' || !RPA_VAULT_FIELDS[row.type as RpaVaultType].includes(k)));
      const sealed = sealVaultFields(ctx, row.type as RpaVaultType, given, openVaultFields(ctx, row));
      patch.sealed = sealed.sealed;
      patch.fieldNames = sealed.fieldNames;
    }
    await ctx.db.update(rpaVault).set(patch).where(eq(rpaVault.id, id));
    await audit(ctx, req, 'rpa.vault.update', 'rpa_vault', id, { name: row.name, fields: Object.keys(body.fields ?? {}), access: body.access ?? null });
    return (await listVault(ctx)).find((v) => v.id === id);
  });

  app.delete('/rpa/vault/:id', admin, async (req, reply) => {
    const id = pid(req);
    const entry = (await listVault(ctx)).find((v) => v.id === id);
    if (!entry) throw notFound('Vault entry');
    const { force } = parse(z.object({ force: z.enum(['true', 'false']).optional() }), req.query);
    if (entry.usedBy.length && force !== 'true') throw conflict(`"${entry.name}" is used by ${entry.usedBy.map((b) => b.name).join(', ')}`);
    await ctx.db.delete(rpaVault).where(eq(rpaVault.id, id));
    await audit(ctx, req, 'rpa.vault.delete', 'rpa_vault', id, { name: entry.name });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ work queues

  app.get('/rpa/queues', viewer, async () => listQueues(ctx));

  app.post('/rpa/queues', responder, async (req, reply) => {
    const body = parse(zQueueFields, req.body);
    if (body.botId) await loadBot(ctx, body.botId);
    const [q] = await ctx.db
      .insert(rpaQueues)
      .values({ name: body.name, description: body.description ?? '', maxAttempts: body.maxAttempts ?? 3, slaMinutes: body.slaMinutes ?? null })
      .returning()
      .catch((err: unknown) => {
        if (pgErrorCode(err) === '23505') throw conflict(`A work queue named "${body.name}" already exists`);
        throw err;
      });
    if (body.botId) await linkQueue(ctx, q!.id, body.botId);
    await audit(ctx, req, 'rpa.queue.create', 'rpa_queue', q!.id, { name: q!.name });
    const [out] = await listQueues(ctx, q!.id);
    return reply.code(201).send(out);
  });

  app.get('/rpa/queues/:id', viewer, async (req) => {
    const [q] = await listQueues(ctx, pid(req));
    if (!q) throw notFound('Work queue');
    return q;
  });

  app.patch('/rpa/queues/:id', responder, async (req) => {
    const q = await loadQueue(ctx, pid(req));
    const body = parse(zQueueFields.partial(), req.body);
    if (body.botId) await loadBot(ctx, body.botId);
    const patch: Partial<typeof rpaQueues.$inferInsert> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.description !== undefined) patch.description = body.description;
    if (body.maxAttempts !== undefined) patch.maxAttempts = body.maxAttempts;
    if (body.slaMinutes !== undefined) patch.slaMinutes = body.slaMinutes;
    if (Object.keys(patch).length) {
      await ctx.db
        .update(rpaQueues)
        .set(patch)
        .where(eq(rpaQueues.id, q.id))
        .catch((err: unknown) => {
          if (pgErrorCode(err) === '23505') throw conflict(`A work queue named "${body.name}" already exists`);
          throw err;
        });
    }
    if (body.botId !== undefined && body.botId !== q.botId) await linkQueue(ctx, q.id, body.botId);
    await audit(ctx, req, 'rpa.queue.update', 'rpa_queue', q.id, { fields: Object.keys(body) });
    const [out] = await listQueues(ctx, q.id);
    return out;
  });

  app.delete('/rpa/queues/:id', responder, async (req, reply) => {
    const q = await loadQueue(ctx, pid(req));
    await ctx.db.delete(rpaTriggers).where(and(eq(rpaTriggers.type, 'queue'), sql`${rpaTriggers.config}->>'queueId' = ${q.id}`));
    await ctx.db.delete(rpaQueues).where(eq(rpaQueues.id, q.id));
    await audit(ctx, req, 'rpa.queue.delete', 'rpa_queue', q.id, { name: q.name });
    return reply.code(204).send();
  });

  app.get('/rpa/queues/:id/items', viewer, async (req) => {
    const q = await loadQueue(ctx, pid(req));
    const query = parse(
      z.object({ status: z.enum(['new', 'in_progress', 'done', 'failed']).optional(), limit: z.coerce.number().int().min(1).max(500).optional(), before: z.string().max(40).optional() }),
      req.query,
    );
    const before = query.before && !Number.isNaN(Date.parse(query.before)) ? new Date(query.before) : null;
    const list = await ctx.db
      .select()
      .from(rpaQueueItems)
      .where(and(eq(rpaQueueItems.queueId, q.id), query.status ? eq(rpaQueueItems.status, query.status) : undefined, before ? sql`${rpaQueueItems.createdAt} < ${before}` : undefined))
      .orderBy(desc(rpaQueueItems.createdAt))
      .limit(query.limit ?? 100);
    return list.map(queueItemOut);
  });

  app.post('/rpa/queues/:id/items', { ...responder, bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const q = await loadQueue(ctx, pid(req));
    const body = parse(z.union([z.object({ items: z.array(zItem).min(1).max(MAX_QUEUE_ITEMS_PER_REQUEST) }), zItem]), req.body);
    const items = 'items' in body ? body.items : [body];
    const now = Date.now();
    const values = items.map((it, i) => {
      if (it.data && JSON.stringify(it.data).length > 64 * 1024) throw badRequest(`Item ${i + 1}: data is larger than 64 KB`);
      let deadline: Date | null = q.slaMinutes ? new Date(now + q.slaMinutes * 60_000) : null;
      if (it.deadline) {
        const t = Date.parse(it.deadline);
        if (Number.isNaN(t)) throw badRequest(`Item ${i + 1}: the deadline is not a date`);
        deadline = new Date(t);
      } else if (it.deadline === null) deadline = null;
      return { queueId: q.id, reference: it.reference ?? '', data: it.data ?? {}, priority: priorityValue(it.priority, RPA_PRIORITIES.normal), deadline };
    });
    const ids: string[] = [];
    for (let i = 0; i < values.length; i += 500) {
      const res = await ctx.db.insert(rpaQueueItems).values(values.slice(i, i + 500)).returning({ id: rpaQueueItems.id });
      ids.push(...res.map((r) => r.id));
    }
    return reply.code(201).send({ added: ids.length, ids });
  });

  app.post('/rpa/queues/:id/items/:itemId/retry', responder, async (req) => {
    const { id, itemId } = parse(z.object({ id: zId, itemId: zId }), req.params);
    const [item] = await ctx.db
      .update(rpaQueueItems)
      .set({ status: 'new', attempts: 0, runId: null, startedAt: null, finishedAt: null })
      .where(and(eq(rpaQueueItems.id, itemId), eq(rpaQueueItems.queueId, id), inArray(rpaQueueItems.status, ['failed', 'done'])))
      .returning();
    if (!item) throw conflict('Only finished items can be retried');
    await audit(ctx, req, 'rpa.queue.retry', 'rpa_queue', id, { item: itemId });
    return queueItemOut(item);
  });

  app.delete('/rpa/queues/:id/items/:itemId', responder, async (req, reply) => {
    const { id, itemId } = parse(z.object({ id: zId, itemId: zId }), req.params);
    const [item] = await ctx.db.select().from(rpaQueueItems).where(and(eq(rpaQueueItems.id, itemId), eq(rpaQueueItems.queueId, id)));
    if (!item) throw notFound('Item');
    if (item.status === 'in_progress') throw conflict('The item is being processed');
    await ctx.db.delete(rpaQueueItems).where(eq(rpaQueueItems.id, itemId));
    return reply.code(204).send();
  });
};

function countSteps(def: RpaDefinition): number {
  let n = 0;
  const walk = (steps: RpaDefinition['steps']) => {
    for (const s of steps ?? []) {
      n++;
      for (const b of Object.values(s.blocks ?? {})) walk(b ?? []);
    }
  };
  walk(def.steps);
  return n;
}

// ---------------------------------------------------------------- root routes

const hookLimiter = new RateLimiter(600, 60_000);

function headerToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  const h = req.headers['x-opsvorn-token'];
  return typeof h === 'string' ? h.trim() : null;
}

/** Root-level routes (public pages, webhooks, intake, compatibility APIs) with their own auth. */
export const rpaRootRoutes: Routes = async (app, { ctx }) => {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });

  const hook = async (req: FastifyRequest, reply: FastifyReply, botId: string, token: string | null) => {
    hookLimiter.check(`ip:${req.ip}`);
    hookLimiter.check(`bot:${botId}`);
    if (!token) throw notFound('Webhook');
    const triggers = await ctx.db
      .select()
      .from(rpaTriggers)
      .where(and(eq(rpaTriggers.botId, botId), eq(rpaTriggers.type, 'webhook'), eq(rpaTriggers.enabled, true)));
    const t = triggers.find((x) => tokenMatches(x.tokenHash, token));
    if (!t) throw notFound('Webhook');
    const bot = await loadBot(ctx, botId);
    const def = (await publishedDefinitions(ctx, [bot.id])).get(bot.id) ?? EMPTY;
    const query = (req.query ?? {}) as Record<string, unknown>;
    let run: RunRecord;
    try {
      run = await createRun(ctx, {
        bot,
        trigger: 'webhook',
        triggerDetail: { triggerId: t.id, ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '').slice(0, 200) },
        inputs: webhookInputs(def, t.config as { mapping?: Record<string, string> }, req.body, query),
      });
    } catch (err) {
      await ctx.db
        .update(rpaTriggers)
        .set({ lastError: (err instanceof Error ? err.message : String(err)).slice(0, 1000) })
        .where(eq(rpaTriggers.id, t.id));
      throw err;
    }
    await ctx.db.update(rpaTriggers).set({ lastFiredAt: new Date(), lastError: null }).where(eq(rpaTriggers.id, t.id));
    const wait = waitParam(req, 120);
    const final = (wait ? await waitForRun(ctx, run.id, wait * 1000) : run) ?? run;
    const done = (RPA_FINAL_STATUSES as string[]).includes(final.status) || final.status === 'waiting';
    return reply.code(wait && done ? 200 : 202).send({
      id: final.id,
      number: final.number,
      status: final.status,
      url: `${ctx.config.baseUrl}${runUrl(final.id)}`,
      ...(wait && done ? { outputs: final.outputs, error: final.error } : {}),
    });
  };

  app.post('/hooks/rpa/:botId/:token', { bodyLimit: 1024 * 1024 }, async (req, reply) => {
    const { botId, token } = parse(z.object({ botId: zId, token: z.string().max(200) }), req.params);
    return hook(req, reply, botId, token);
  });

  app.post('/hooks/rpa/:botId', { bodyLimit: 1024 * 1024 }, async (req, reply) => {
    const { botId } = parse(z.object({ botId: zId }), req.params);
    return hook(req, reply, botId, headerToken(req));
  });
};
