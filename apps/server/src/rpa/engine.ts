// The RPA engine: creates runs, hands them to the task seam (runner/tasks.ts) as `rpa` tasks, stores
// their progress (steps, logs, screenshots, effects), and finishes them: telemetry (spans, logs,
// metrics), paging, notifications, retries, approvals and work queue items.
//
// Runs are rows in rpa_runs; a run that pauses for an approval continues as a new task (segment + 1)
// once someone approves it. Dispatching happens on the leader only: tasks live in its memory.
import crypto from 'node:crypto';
import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { rows, UUID_RE } from '../api/helpers';
import { getSetting } from '../engine/context';
import type { Ctx } from '../engine/context';
import { createAlert, resolveServiceAlerts } from '../engine/alerts';
import { badRequest, conflict, errorMessage, notFound } from '../lib/util';
import { noticeMessage, notifyChannels } from '../notify/send';
import { cancelTaskByKey, enqueueTask, LOCAL_CONCURRENCY, registerTaskSink, type RunnerTask, type TaskOutcome } from '../runner/tasks';
import {
  RPA_LIMITS,
  RPA_PRIORITIES,
  referencedBots,
  referencedDatasets,
  referencedVaultNames,
  resolveInputs,
  validateDefinition,
  withDefaultSettings,
  flattenSteps,
  type RpaDefinition,
  type RpaRunStatus,
  type RpaRunTrigger,
} from '../shared/rpa';
import { recordChangeEvents } from '../telemetry/intake/changes';
import { openValue, sealValue } from '../telemetry/intake/secrets';
import { writeLogs } from '../telemetry/logs/store';
import { ingestMetrics, writeMetrics, type MetricSampleInput } from '../telemetry/metrics/store';
import { writeSpans } from '../telemetry/traces/store';
import type { LogInput, SpanInput } from '../telemetry/types';
import { applyRunWrite, datasetForRun } from './datasets';
import type { RpaEffect, RpaLogUpdate, RpaPayloadBot, RpaPayloadDataset, RpaProgress, RpaResumeState, RpaStepUpdate, RpaTaskPayload, RpaTaskResult } from './protocol';
import { deadlineOn, runDefinition, validationContext, type BotRecord, type RunRecord } from './store';
import { touchVault, vaultForRun, VAULT_NAME_RE } from './vault';
import {
  rpaApprovals,
  rpaBots,
  rpaBotVersions,
  rpaDatasets,
  rpaFiles,
  rpaQueueItems,
  rpaQueues,
  rpaRunLogs,
  rpaRunSteps,
  rpaRuns,
  rpaVault,
} from '../db/schema';

/** Runs of the built-in location executing at once (the seam runs this many rpa tasks in-process). */
export const BUILTIN_SLOTS = Math.max(1, LOCAL_CONCURRENCY.rpa);
/** Runs dispatched at once to one private location (its runners pull them). */
export const LOCATION_SLOTS = 10;
const REMOTE_QUEUE_TIMEOUT_MS = 15 * 60_000;
const FINAL: RpaRunStatus[] = ['succeeded', 'failed', 'cancelled', 'timed_out'];

// ---------------------------------------------------------------- per-instance state

interface EngineState {
  /** Task keys (`runId:segment`) this instance enqueued whose result has not been handled yet. */
  pending: Set<string>;
  dispatching: Promise<void> | null;
  again: boolean;
}

const states = new WeakMap<Ctx, EngineState>();

function state(ctx: Ctx): EngineState {
  let s = states.get(ctx);
  if (!s) {
    s = { pending: new Set(), dispatching: null, again: false };
    states.set(ctx, s);
  }
  return s;
}

const taskKey = (run: Pick<RunRecord, 'id' | 'segment'>) => `${run.id}:${run.segment}`;

function parseKey(key: string): { runId: string; segment: number } | null {
  const m = /^([0-9a-f-]{36}):(\d+)$/i.exec(key);
  return m ? { runId: m[1]!, segment: Number(m[2]) } : null;
}

const hex = (bytes: number) => crypto.randomBytes(bytes).toString('hex');
export const serviceName = (slug: string) => `rpa:${slug}`;
export const runUrl = (runId: string) => `/rpa/runs/${runId}`;

// ---------------------------------------------------------------- creating runs

export interface CreateRunInput {
  bot: BotRecord;
  trigger: RpaRunTrigger;
  triggerDetail?: Record<string, unknown>;
  inputs?: Record<string, unknown>;
  createdBy?: string | null;
  priority?: number;
  /** Run this definition instead of a published version (debug runs from the designer). */
  definition?: RpaDefinition;
  debug?: { untilStepId: string | null; snapshot?: { url: string | null } | null } | null;
  /** A published version (reruns and retries); defaults to the bot's current one. */
  version?: number | null;
  attempt?: number;
  retryOf?: string | null;
  rerunOf?: string | null;
  notBefore?: Date | null;
  itemId?: string | null;
  /** Skip dispatching right away (the caller kicks once after creating several runs). */
  noKick?: boolean;
}

async function checkInputRefs(ctx: Ctx, bot: BotRecord, def: RpaDefinition, values: Record<string, unknown>): Promise<string[]> {
  const errors: string[] = [];
  const secretNames: string[] = [];
  const datasetIds: string[] = [];
  for (const d of def.inputs ?? []) {
    const v = values[d.name];
    if (typeof v !== 'string' || !v) continue;
    if (d.type === 'secret') secretNames.push(v);
    if (d.type === 'dataset') datasetIds.push(v);
  }
  if (secretNames.length) {
    const found = await ctx.db.select({ name: rpaVault.name, access: rpaVault.access, botIds: rpaVault.botIds }).from(rpaVault).where(inArray(rpaVault.name, secretNames));
    for (const n of secretNames) {
      const row = found.find((f) => f.name === n);
      if (!row) errors.push(`The vault has no entry "${n}"`);
      else if (row.access === 'selected' && !row.botIds.includes(bot.id)) errors.push(`The bot may not read the vault entry "${n}"`);
    }
  }
  const validIds = datasetIds.filter((id) => UUID_RE.test(id));
  const found = validIds.length ? await ctx.db.select({ id: rpaDatasets.id }).from(rpaDatasets).where(inArray(rpaDatasets.id, validIds)) : [];
  for (const id of datasetIds) if (!found.some((f) => f.id === id)) errors.push(`Dataset ${id} does not exist`);
  return errors;
}

/** Queues a run of a bot. Throws 400 for bad inputs and 409 for a disabled or unpublished bot. */
export async function createRun(ctx: Ctx, input: CreateRunInput): Promise<RunRecord> {
  const { bot } = input;
  const debug = input.trigger === 'debug';
  if (!bot.enabled && !debug) throw conflict(`The bot "${bot.name}" is disabled`);
  let definition: RpaDefinition;
  let version: number | null = null;
  if (input.definition) {
    if (!debug) throw badRequest('Only debug runs may run a draft definition');
    definition = input.definition;
    const errors = validateDefinition(definition, await validationContext(ctx, bot.id)).filter((i) => i.level === 'error');
    if (errors.length) throw badRequest(`Fix the bot first: ${errors.slice(0, 3).map((e) => e.message).join('; ')}`);
  } else {
    version = input.version ?? bot.publishedVersion;
    if (version === null || version === undefined) throw conflict(`Publish "${bot.name}" before running it`);
    const [v] = await ctx.db
      .select({ definition: rpaBotVersions.definition })
      .from(rpaBotVersions)
      .where(and(eq(rpaBotVersions.botId, bot.id), eq(rpaBotVersions.version, version)));
    if (!v) throw notFound(`Version ${version}`);
    definition = v.definition;
  }
  const { values, errors } = resolveInputs(definition.inputs ?? [], input.inputs ?? {});
  errors.push(...(await checkInputRefs(ctx, bot, definition, values)));
  if (errors.length) throw badRequest(errors.join('; '));
  const settings = withDefaultSettings(bot.settings);
  const [counter] = await ctx.db
    .update(rpaBots)
    .set({ runCounter: sql`${rpaBots.runCounter} + 1` })
    .where(eq(rpaBots.id, bot.id))
    .returning({ n: rpaBots.runCounter });
  if (!counter) throw notFound('Bot');
  const detail = input.triggerDetail ?? {};
  const [run] = await ctx.db
    .insert(rpaRuns)
    .values({
      botId: bot.id,
      number: counter.n,
      version,
      status: 'queued',
      trigger: input.trigger,
      triggerDetail: JSON.stringify(detail).length > 20_000 ? { truncated: true } : detail,
      inputs: values,
      priority: input.priority ?? RPA_PRIORITIES[settings.priority] ?? 5,
      locationId: settings.locationId,
      attempt: input.attempt ?? 1,
      retryOf: input.retryOf ?? null,
      rerunOf: input.rerunOf ?? null,
      notBefore: input.notBefore ?? null,
      traceId: hex(16),
      rootSpanId: hex(8),
      definition: version === null ? definition : null,
      debug: input.debug ? { untilStepId: input.debug.untilStepId, snapshot: input.debug.snapshot ?? null } : null,
      itemId: input.itemId ?? null,
      createdBy: input.createdBy ?? null,
    })
    .returning();
  if (!input.noKick) kick(ctx);
  return run!;
}

/** Waits until a run finishes or pauses (up to `timeoutMs`), polling the database. */
export async function waitForRun(ctx: Ctx, runId: string, timeoutMs: number): Promise<RunRecord | null> {
  const until = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const [run] = await ctx.db.select().from(rpaRuns).where(eq(rpaRuns.id, runId));
    if (!run || FINAL.includes(run.status as RpaRunStatus) || run.status === 'waiting' || Date.now() >= until) return run ?? null;
    await new Promise((r) => setTimeout(r, Math.min(300, until - Date.now())));
  }
}

// ---------------------------------------------------------------- dispatching

/** Starts a dispatch pass soon (leader only); passes never overlap. */
export function kick(ctx: Ctx): void {
  if (!ctx.isLeader()) return;
  void dispatchRuns(ctx).catch((err) => ctx.log.warn(`rpa: dispatch failed: ${errorMessage(err)}`));
}

export function dispatchRuns(ctx: Ctx): Promise<void> {
  const st = state(ctx);
  if (st.dispatching) {
    st.again = true;
    return st.dispatching;
  }
  st.dispatching = (async () => {
    try {
      do {
        st.again = false;
        await dispatchOnce(ctx, st);
      } while (st.again);
    } finally {
      st.dispatching = null;
    }
  })();
  return st.dispatching;
}

/** Runs on the built-in location (null, or its id) share its slots; each private location has its own. */
const slotKey = (ctx: Ctx, locationId: string | null) => (!locationId || locationId === ctx.config.locationId ? '' : locationId);

async function dispatchOnce(ctx: Ctx, st: EngineState): Promise<void> {
  if (!ctx.isLeader()) return;
  // Running runs whose task this instance does not know were started by a stopped instance.
  const running = await ctx.db.select().from(rpaRuns).where(eq(rpaRuns.status, 'running'));
  for (const run of running) {
    const key = taskKey(run);
    if (st.pending.has(key)) {
      if (run.cancelRequest) cancelTaskByKey(ctx, 'rpa', key, run.cancelRequest);
      continue;
    }
    await finishRun(ctx, run, {
      status: run.cancelRequest ? 'cancelled' : 'failed',
      error: run.cancelRequest ? run.cancelRequest : 'The Opsvorn instance running this run stopped before it finished',
    });
  }
  const queued = await ctx.db
    .select()
    .from(rpaRuns)
    .where(and(eq(rpaRuns.status, 'queued'), or(isNull(rpaRuns.notBefore), lte(rpaRuns.notBefore, sql`now()`))))
    .orderBy(sql`${rpaRuns.priority} desc`, asc(rpaRuns.queuedAt))
    .limit(100);
  if (!queued.length) return;
  const botIds = [...new Set(queued.map((r) => r.botId))];
  const bots = new Map((await ctx.db.select().from(rpaBots).where(inArray(rpaBots.id, botIds))).map((b) => [b.id, b]));
  const live = await ctx.db.select({ botId: rpaRuns.botId, locationId: rpaRuns.locationId }).from(rpaRuns).where(eq(rpaRuns.status, 'running'));
  const perBot = new Map<string, number>();
  const perLocation = new Map<string, number>();
  for (const r of live) {
    perBot.set(r.botId, (perBot.get(r.botId) ?? 0) + 1);
    const loc = slotKey(ctx, r.locationId);
    perLocation.set(loc, (perLocation.get(loc) ?? 0) + 1);
  }
  for (const run of queued) {
    const bot = bots.get(run.botId);
    if (!bot) continue;
    const settings = withDefaultSettings(bot.settings);
    const loc = slotKey(ctx, run.locationId);
    const locCap = loc ? LOCATION_SLOTS : BUILTIN_SLOTS;
    // Debug runs skip the bot's concurrency so designers are never stuck behind production runs.
    if (run.trigger !== 'debug' && (perBot.get(run.botId) ?? 0) >= Math.max(1, settings.concurrency)) continue;
    if ((perLocation.get(loc) ?? 0) >= locCap) continue;
    perBot.set(run.botId, (perBot.get(run.botId) ?? 0) + 1);
    perLocation.set(loc, (perLocation.get(loc) ?? 0) + 1);
    await dispatchOne(ctx, st, run, bot);
  }
}

async function dispatchOne(ctx: Ctx, st: EngineState, run: RunRecord, bot: BotRecord): Promise<void> {
  const key = taskKey(run);
  st.pending.add(key);
  const [claimed] = await ctx.db
    .update(rpaRuns)
    .set({ status: 'running', taskId: null, cancelRequest: null })
    .where(and(eq(rpaRuns.id, run.id), eq(rpaRuns.status, 'queued')))
    .returning();
  if (!claimed) {
    st.pending.delete(key);
    return;
  }
  try {
    const settings = withDefaultSettings(bot.settings);
    const payload = await buildPayload(ctx, claimed, bot);
    const task = await enqueueTask(ctx, {
      kind: 'rpa',
      key,
      name: `${bot.name} #${claimed.number}`,
      locationId: claimed.locationId,
      payload: payload as unknown as Record<string, unknown>,
      timeoutMs: Math.min(24 * 3_600_000, Math.max(5_000, settings.timeoutSec * 1000)),
      queueTimeoutMs: REMOTE_QUEUE_TIMEOUT_MS,
    });
    await ctx.db
      .update(rpaRuns)
      .set({ taskId: task.id })
      .where(and(eq(rpaRuns.id, claimed.id), eq(rpaRuns.segment, claimed.segment), eq(rpaRuns.status, 'running')));
  } catch (err) {
    st.pending.delete(key);
    await finishRun(ctx, claimed, { status: 'failed', error: `The run could not start: ${errorMessage(err)}` });
  }
}

// ---------------------------------------------------------------- payload

function literalName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/^(["'])(.*)\1$/, '$2');
  return s || null;
}

/** Published sub-bots a definition may call, up to the nesting limit. */
async function loadSubBots(ctx: Ctx, def: RpaDefinition, selfId: string): Promise<Record<string, RpaPayloadBot>> {
  const out: Record<string, RpaPayloadBot> = {};
  let frontier = referencedBots(def).filter((id) => id !== selfId);
  for (let depth = 0; depth < RPA_LIMITS.maxSubBotDepth && frontier.length; depth++) {
    const ids = frontier.filter((id) => !out[id] && UUID_RE.test(id));
    if (!ids.length) break;
    const list = await ctx.db
      .select({ id: rpaBots.id, name: rpaBots.name, slug: rpaBots.slug, version: rpaBotVersions.version, definition: rpaBotVersions.definition })
      .from(rpaBots)
      .innerJoin(rpaBotVersions, and(eq(rpaBotVersions.botId, rpaBots.id), eq(rpaBotVersions.version, rpaBots.publishedVersion)))
      .where(inArray(rpaBots.id, ids));
    frontier = [];
    for (const b of list) {
      out[b.id] = { id: b.id, name: b.name, slug: b.slug, version: b.version, definition: b.definition };
      frontier.push(...referencedBots(b.definition).filter((id) => id !== selfId && !out[id]));
    }
  }
  return out;
}

/** Builds the task payload of a run's current segment: definitions, inputs, vault, datasets, assets. */
export async function buildPayload(ctx: Ctx, run: RunRecord, bot: BotRecord): Promise<RpaTaskPayload> {
  const definition = await runDefinition(ctx, run);
  if (!definition) throw new Error(`Version ${run.version} of the bot no longer exists`);
  const settings = withDefaultSettings(bot.settings);
  const subBots = await loadSubBots(ctx, definition, bot.id);
  const all: Array<{ id: string; def: RpaDefinition }> = [{ id: bot.id, def: definition }, ...Object.values(subBots).map((b) => ({ id: b.id, def: b.definition }))];
  const vaultNames = new Set<string>();
  const datasetIds = new Set<string>();
  for (const { def } of all) {
    referencedVaultNames(def).forEach((n) => vaultNames.add(n));
    referencedDatasets(def).forEach((id) => datasetIds.add(id));
    for (const i of def.inputs ?? []) {
      const d = literalName(i.default);
      if (d && i.type === 'secret') vaultNames.add(d);
      if (d && i.type === 'dataset') datasetIds.add(d);
    }
    // Literal values passed to sub-bot secret and dataset inputs.
    for (const step of flattenSteps(def.steps ?? [])) {
      if (step.type !== 'subBot') continue;
      const target = subBots[String(step.args.bot ?? '')];
      for (const [k, v] of Object.entries((step.args.inputs as Record<string, unknown>) ?? {})) {
        const input = target?.definition.inputs?.find((i) => i.name === k);
        const name = literalName(v);
        if (!input || !name) continue;
        if (input.type === 'secret' && VAULT_NAME_RE.test(name)) vaultNames.add(name);
        if (input.type === 'dataset' && UUID_RE.test(name)) datasetIds.add(name);
      }
    }
  }
  for (const i of definition.inputs ?? []) {
    const v = run.inputs[i.name];
    if (typeof v !== 'string' || !v) continue;
    if (i.type === 'secret') vaultNames.add(v);
    if (i.type === 'dataset') datasetIds.add(v);
  }
  const { vault, access } = await vaultForRun(ctx, vaultNames, all.map((a) => a.id));
  const datasets: Record<string, RpaPayloadDataset> = {};
  const ids = [...datasetIds].filter((id) => UUID_RE.test(id));
  if (ids.length) {
    for (const ds of await ctx.db.select().from(rpaDatasets).where(inArray(rpaDatasets.id, ids))) datasets[ds.id] = await datasetForRun(ctx, ds);
  }
  const assets: RpaTaskPayload['assets'] = [];
  const usesAssets = all.some(({ def }) => flattenSteps(def.steps ?? []).some((s) => s.type === 'upload' && s.args.source === 'asset'));
  if (usesAssets) {
    const files = await ctx.db
      .select({ name: rpaFiles.name, mime: rpaFiles.mime, size: rpaFiles.size, data: rpaFiles.data })
      .from(rpaFiles)
      .where(and(inArray(rpaFiles.botId, all.map((a) => a.id)), eq(rpaFiles.kind, 'asset')))
      .orderBy(asc(rpaFiles.createdAt));
    let total = 0;
    for (const f of files) {
      if (total + f.size > RPA_LIMITS.maxRunAssetBytes) continue;
      total += f.size;
      assets.push({ name: f.name, mime: f.mime, data: Buffer.from(f.data).toString('base64') });
    }
  }
  let resume: RpaResumeState | null = null;
  if (run.resumeSealed) {
    try {
      resume = JSON.parse(openValue(ctx.secret, run.resumeSealed)) as RpaResumeState;
    } catch {
      throw new Error('The saved state of the paused run could not be read (was the server secret changed?)');
    }
  }
  const env = await getSetting<Record<string, string>>(ctx.db, 'rpa_env', {});
  await touchVault(ctx, Object.keys(vault)).catch(() => undefined);
  const debug = run.debug as { untilStepId?: string | null; snapshot?: { url: string | null } | null } | null;
  return {
    runId: run.id,
    number: run.number,
    attempt: run.attempt,
    trigger: run.trigger,
    segment: run.segment,
    traceId: run.traceId ?? hex(16),
    rootSpanId: run.rootSpanId ?? hex(8),
    bot: { id: bot.id, name: bot.name, slug: bot.slug, version: run.version, definition },
    subBots,
    inputs: run.inputs,
    env: env && typeof env === 'object' ? env : {},
    vault,
    vaultAccess: access,
    datasets,
    assets,
    settings: { stepTimeoutMs: settings.stepTimeoutMs, screenshots: settings.screenshots, viewport: settings.viewport },
    debug: debug ? { untilStepId: debug.untilStepId ?? null, snapshot: debug.snapshot ?? null } : null,
    resume,
  };
}

// ---------------------------------------------------------------- the task sink

async function liveRun(ctx: Ctx, task: RunnerTask): Promise<{ run: RunRecord; bot: BotRecord } | null> {
  const k = parseKey(task.key);
  if (!k) return null;
  const [r] = await ctx.db.select({ run: rpaRuns, bot: rpaBots }).from(rpaRuns).innerJoin(rpaBots, eq(rpaBots.id, rpaRuns.botId)).where(eq(rpaRuns.id, k.runId));
  if (!r || r.run.status !== 'running' || r.run.segment !== k.segment) return null;
  return r;
}

async function addRunLog(ctx: Ctx, runId: string, level: 'info' | 'warn' | 'error', message: string, seq: number | null = null): Promise<void> {
  await ctx.db.insert(rpaRunLogs).values({ runId, level, message: message.slice(0, 4000), seq });
}

function logStatus(level: string): LogInput['status'] {
  return level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info';
}

function stepSpan(run: RunRecord, bot: BotRecord, u: RpaStepUpdate): SpanInput {
  const svc = serviceName(bot.slug);
  return {
    traceId: run.traceId!,
    spanId: u.spanId,
    parentSpanId: u.parentSpanId || run.rootSpanId,
    service: svc,
    name: `rpa.step.${u.type}`,
    resource: u.label.slice(0, 200),
    kind: u.type === 'http' ? 'client' : 'internal',
    startUs: Math.round(u.startedAt * 1000),
    durationUs: Math.max(0, Math.round((u.durationMs ?? 0) * 1000)),
    status: u.status === 'failed' ? 'error' : 'ok',
    statusMessage: u.error,
    version: run.version !== null ? `v${run.version}` : 'draft',
    attributes: {
      'rpa.bot.id': bot.id,
      'rpa.bot.name': bot.name,
      'rpa.run.id': run.id,
      'rpa.run.number': run.number,
      'rpa.step.id': u.stepId,
      'rpa.step.type': u.type,
      'rpa.step.status': u.status,
      'rpa.step.seq': u.seq,
      ...(u.iteration !== null ? { 'rpa.step.iteration': u.iteration } : {}),
      ...(u.strategyBy ? { 'rpa.selector.by': u.strategyBy, 'rpa.selector.healed': (u.strategy ?? 0) > 0 } : {}),
    },
    resourceAttributes: { 'service.name': svc, 'opsvorn.source': 'rpa' },
    events: [],
    links: [],
  };
}

export type RunLogLine = Pick<RpaLogUpdate, 'at' | 'level' | 'message' | 'seq' | 'spanId'>;

function runLogInputs(run: RunRecord, bot: BotRecord, logs: RunLogLine[]): LogInput[] {
  return logs.map((l) => ({
    timestamp: l.at,
    status: logStatus(l.level),
    message: String(l.message).slice(0, 4000),
    service: serviceName(bot.slug),
    source: 'rpa',
    attributes: { rpa: { bot: bot.name, bot_id: bot.id, run_id: run.id, run_number: run.number, step_seq: l.seq } },
    tags: { bot: bot.slug, trigger: run.trigger },
    traceId: run.traceId,
    spanId: l.spanId ?? run.rootSpanId,
  }));
}

async function onProgress(ctx: Ctx, task: RunnerTask, updates: unknown[]): Promise<void> {
  const hit = await liveRun(ctx, task);
  if (!hit) return;
  const { run, bot } = hit;
  const list = updates as RpaProgress[];
  // Steps: the latest update per seq wins (a step reports "running", then its outcome).
  const bySeq = new Map<number, RpaStepUpdate>();
  for (const u of list) {
    if (u?.t !== 'step') continue;
    const prev = bySeq.get(u.seq);
    bySeq.set(u.seq, prev && !u.screenshot ? { ...u, screenshot: prev.screenshot } : u);
  }
  const steps = [...bySeq.values()];
  if (steps.length) {
    const values = [];
    for (const u of steps) {
      let screenshot: string | null = null;
      if (u.screenshot) screenshot = await ctx.artifacts.save(u.screenshot, 'jpg').catch(() => null);
      values.push({
        runId: run.id,
        segment: run.segment,
        seq: u.seq,
        stepId: u.stepId.slice(0, 200),
        label: u.label.slice(0, 300),
        type: u.type,
        depth: u.depth,
        iteration: u.iteration,
        status: u.status,
        startedAt: new Date(u.startedAt),
        durationMs: u.durationMs === null ? null : Math.round(u.durationMs),
        detail: u.detail ?? {},
        error: u.error ? u.error.slice(0, 4000) : null,
        screenshot,
        strategy: u.strategy,
        strategyBy: u.strategyBy,
      });
    }
    for (let i = 0; i < values.length; i += 500) {
      await ctx.db
        .insert(rpaRunSteps)
        .values(values.slice(i, i + 500))
        .onConflictDoUpdate({
          target: [rpaRunSteps.runId, rpaRunSteps.segment, rpaRunSteps.seq],
          set: {
            status: sql`excluded.status`,
            label: sql`excluded.label`,
            startedAt: sql`excluded.started_at`,
            durationMs: sql`excluded.duration_ms`,
            detail: sql`excluded.detail`,
            error: sql`excluded.error`,
            screenshot: sql`coalesce(excluded.screenshot, ${rpaRunSteps.screenshot})`,
            strategy: sql`excluded.strategy`,
            strategyBy: sql`excluded.strategy_by`,
          },
        });
    }
    const done = steps.filter((u) => u.status !== 'running');
    if (done.length) {
      await ctx.db
        .update(rpaRuns)
        .set({ stepsDone: sql`${rpaRuns.stepsDone} + ${done.length}` })
        .where(eq(rpaRuns.id, run.id));
      await writeSpans(ctx, done.map((u) => stepSpan(run, bot, u))).catch((err) => ctx.log.warn(`rpa: step spans not stored: ${errorMessage(err)}`));
    }
  }
  const logs = list.filter((u): u is RpaLogUpdate => u?.t === 'log');
  if (logs.length) {
    for (let i = 0; i < logs.length; i += 500) {
      await ctx.db.insert(rpaRunLogs).values(
        logs.slice(i, i + 500).map((l) => ({ runId: run.id, at: new Date(l.at), level: l.level, message: String(l.message).slice(0, 4000), seq: l.seq })),
      );
    }
    await writeLogs(ctx, runLogInputs(run, bot, logs)).catch((err) => ctx.log.warn(`rpa: run logs not stored: ${errorMessage(err)}`));
  }
  for (const u of list) {
    if (u?.t !== 'effect') continue;
    try {
      await applyEffect(ctx, run, bot, u.effect, u.at);
    } catch (err) {
      await addRunLog(ctx, run.id, 'warn', `${u.effect.kind} step: ${errorMessage(err)}`, u.seq);
    }
  }
}

async function applyEffect(ctx: Ctx, run: RunRecord, bot: BotRecord, e: RpaEffect, at: number): Promise<void> {
  switch (e.kind) {
    case 'notify': {
      const ids = e.channels.filter((id) => UUID_RE.test(id));
      if (!ids.length) return;
      const results = await notifyChannels(ctx, ids, noticeMessage(ctx, { title: e.title.slice(0, 200), text: e.message.slice(0, 4000), url: runUrl(run.id), severity: 'info' }));
      const failed = results.filter((r) => !r.ok && !r.skipped);
      if (failed.length) await addRunLog(ctx, run.id, 'warn', `Notification not delivered to ${failed.map((f) => f.name || f.channelId).join(', ')}: ${failed[0]!.error ?? ''}`);
      return;
    }
    case 'metric': {
      const res = await writeMetrics(ctx, [{ name: e.name, kind: e.metricKind, timestamp: at, value: e.value, tags: { ...e.tags, bot: bot.slug } }]);
      if (res.rejected) throw new Error(`Metric ${e.name} rejected: ${res.errors?.[0] ?? 'invalid sample'}`);
      return;
    }
    case 'event':
      await recordChangeEvents(ctx, [
        {
          timestamp: at,
          kind: 'custom',
          title: e.title.slice(0, 300),
          text: e.text.slice(0, 4000),
          service: serviceName(bot.slug),
          tags: { bot: bot.slug, run: String(run.number) },
          source: 'rpa',
          url: runUrl(run.id),
          alertType: e.alertType,
          dedupKey: `rpa:${run.id}:${at}:${crypto.createHash('sha1').update(e.title).digest('hex').slice(0, 8)}`,
        },
      ]);
      return;
    case 'datasetWrite': {
      const err = await applyRunWrite(ctx, e.datasetId, e.mode, e.row);
      if (err) throw new Error(err);
      return;
    }
  }
}

/** Turns a task outcome into the run's final (or waiting) state. */
async function onResult(ctx: Ctx, task: RunnerTask, outcome: TaskOutcome): Promise<void> {
  const st = state(ctx);
  try {
    const hit = await liveRun(ctx, task);
    if (!hit) return;
    const { run, bot } = hit;
    const result = (outcome.result && typeof outcome.result === 'object' ? outcome.result : null) as RpaTaskResult | null;
    if (result?.files?.length) await saveFiles(ctx, run, result.files);
    if (result?.snapshot) await saveSnapshot(ctx, run, result.snapshot);
    if (outcome.status === 'succeeded' && result?.status === 'paused' && result.pause) {
      await pauseRun(ctx, run, bot, result, outcome.durationMs);
      return;
    }
    let status: 'succeeded' | 'failed' | 'cancelled' | 'timed_out';
    let error: string | null = result?.error ?? null;
    switch (outcome.status) {
      case 'succeeded':
        status = !result ? 'failed' : result.status === 'paused' ? 'failed' : result.status;
        if (!result) error = 'The run returned no result';
        break;
      case 'lost':
        status = 'failed';
        error = `The runner stopped responding: ${outcome.error ?? 'no result'}`;
        break;
      case 'failed':
        status = 'failed';
        error = error ?? outcome.error ?? 'The run failed';
        break;
      default:
        status = run.cancelRequest ? 'cancelled' : outcome.status;
        error = run.cancelRequest ?? outcome.error ?? error;
    }
    await finishRun(ctx, run, {
      status,
      message: result?.message ?? null,
      error: status === 'succeeded' ? null : error,
      errorStepId: result?.errorStepId ?? null,
      outputs: result?.outputs ?? null,
      segmentMs: outcome.durationMs,
      bot,
    });
  } finally {
    st.pending.delete(task.key);
    kick(ctx);
  }
}

async function saveFiles(ctx: Ctx, run: RunRecord, files: RpaTaskResult['files']): Promise<void> {
  let total = 0;
  for (const f of files.slice(0, 50)) {
    const data = Buffer.from(f.data ?? '', 'base64');
    total += data.length;
    if (total > RPA_LIMITS.maxDownloadBytes) break;
    await ctx.db.insert(rpaFiles).values({ botId: run.botId, runId: run.id, kind: 'download', name: String(f.name).slice(0, 200), mime: String(f.mime || 'application/octet-stream').slice(0, 100), size: data.length, data });
  }
}

async function saveSnapshot(ctx: Ctx, run: RunRecord, snap: NonNullable<RpaTaskResult['snapshot']>): Promise<void> {
  const image = snap.image ? await ctx.artifacts.save(snap.image, 'jpg').catch(() => null) : null;
  const data = Buffer.from(JSON.stringify({ url: snap.url, title: snap.title, width: snap.width, height: snap.height, screenshot: image, elements: snap.elements }));
  await ctx.db.insert(rpaFiles).values({ botId: run.botId, runId: run.id, kind: 'snapshot', name: 'snapshot.json', mime: 'application/json', size: data.length, data });
}

async function pauseRun(ctx: Ctx, run: RunRecord, bot: BotRecord, result: RpaTaskResult, segmentMs: number): Promise<void> {
  const p = result.pause!;
  const resume: Omit<RpaResumeState, 'decision'> = { stepId: p.stepId, resumeFrom: p.resumeFrom, varName: p.varName, vars: p.vars ?? {}, outputs: p.outputs ?? {} };
  const json = JSON.stringify(resume);
  if (Buffer.byteLength(json) > RPA_LIMITS.maxPausedVarsBytes) {
    await finishRun(ctx, run, {
      status: 'failed',
      error: `The run's variables (${Math.round(Buffer.byteLength(json) / 1024)} KB) are too large to keep while waiting for an approval (limit ${RPA_LIMITS.maxPausedVarsBytes / 1024} KB)`,
      errorStepId: p.stepId,
      outputs: result.outputs,
      segmentMs,
      bot,
    });
    return;
  }
  const screenshot = p.screenshot ? await ctx.artifacts.save(p.screenshot, 'jpg').catch(() => null) : null;
  const timeout = Number(p.timeoutMinutes) > 0 ? Number(p.timeoutMinutes) : 0;
  const [paused] = await ctx.db
    .update(rpaRuns)
    .set({
      status: 'waiting',
      resumeSealed: sealValue(ctx.secret, json),
      durationMs: sql`coalesce(${rpaRuns.durationMs}, 0) + ${Math.round(segmentMs)}`,
      outputs: result.outputs ?? {},
      message: `Waiting for approval: ${p.title}`.slice(0, 500),
      taskId: null,
    })
    .where(and(eq(rpaRuns.id, run.id), eq(rpaRuns.status, 'running'), eq(rpaRuns.segment, run.segment)))
    .returning();
  if (!paused) return;
  const channelIds = [...new Set([...(p.channels ?? []), ...(withDefaultSettings(bot.settings).notify.onApproval ? withDefaultSettings(bot.settings).notify.channelIds : [])])].filter((id) => UUID_RE.test(id));
  const [approval] = await ctx.db
    .insert(rpaApprovals)
    .values({
      runId: run.id,
      botId: bot.id,
      stepId: p.stepId,
      title: p.title.slice(0, 300) || 'Approval needed',
      message: (p.message ?? '').slice(0, 4000),
      data: p.data ?? null,
      screenshot,
      status: 'pending',
      expiresAt: timeout ? new Date(Date.now() + timeout * 60_000) : null,
      onTimeout: p.onTimeout === 'reject' ? 'reject' : 'fail',
      channelIds,
      history: [{ at: new Date().toISOString(), action: 'requested', by: null }],
    })
    .returning();
  if (channelIds.length && approval && run.trigger !== 'debug') {
    await notifyChannels(
      ctx,
      channelIds,
      noticeMessage(ctx, {
        title: `Approval needed: ${approval.title}`,
        text: `${bot.name} run #${run.number} is waiting for a decision.${approval.message ? `\n${approval.message}` : ''}`,
        url: `/rpa/approvals?id=${approval.id}`,
        severity: 'warning',
        fields: [
          { name: 'Bot', value: bot.name },
          { name: 'Run', value: `#${run.number}` },
          ...(approval.expiresAt ? [{ name: 'Expires', value: approval.expiresAt.toISOString() }] : []),
        ],
        dedupKey: `rpa-approval:${approval.id}`,
      }),
    ).catch((err) => ctx.log.warn(`rpa: approval notification failed: ${errorMessage(err)}`));
  }
}

registerTaskSink('rpa', {
  onStart: async (ctx, task) => {
    const k = parseKey(task.key);
    if (!k) return;
    await ctx.db
      .update(rpaRuns)
      .set({ startedAt: sql`coalesce(${rpaRuns.startedAt}, now())` })
      .where(and(eq(rpaRuns.id, k.runId), eq(rpaRuns.segment, k.segment), eq(rpaRuns.status, 'running')));
  },
  onProgress,
  onLog: async (ctx, task, lines) => {
    const k = parseKey(task.key);
    if (!k || !lines.length) return;
    await ctx.db.insert(rpaRunLogs).values(lines.slice(0, 500).map((l) => ({ runId: k.runId, at: new Date(l.at), level: l.level, message: l.message.slice(0, 4000), seq: null })));
  },
  onResult,
});

// ---------------------------------------------------------------- finishing runs

export interface FinishInput {
  status: 'succeeded' | 'failed' | 'cancelled' | 'timed_out';
  message?: string | null;
  error?: string | null;
  errorStepId?: string | null;
  outputs?: Record<string, unknown> | null;
  /** Execution time of the segment that just ended. */
  segmentMs?: number;
  bot?: BotRecord;
}

/**
 * Moves a queued, running or waiting run to a final status (once: concurrent callers lose), then
 * records telemetry, pages, notifies, schedules a retry and settles its work queue item.
 */
export async function finishRun(ctx: Ctx, run: RunRecord, f: FinishInput): Promise<RunRecord | null> {
  const durationMs = f.segmentMs !== undefined ? (run.durationMs ?? 0) + Math.round(f.segmentMs) : run.durationMs;
  const [done] = await ctx.db
    .update(rpaRuns)
    .set({
      status: f.status,
      finishedAt: sql`now()`,
      durationMs,
      message: f.message === undefined ? run.message : f.message?.slice(0, 2000) ?? null,
      error: f.error ? f.error.slice(0, 4000) : null,
      errorStepId: f.errorStepId ?? null,
      ...(f.outputs ? { outputs: f.outputs } : {}),
      taskId: null,
      resumeSealed: null,
      cancelRequest: null,
    })
    .where(and(eq(rpaRuns.id, run.id), inArray(rpaRuns.status, ['queued', 'running', 'waiting'])))
    .returning();
  if (!done) return null;
  const bot = f.bot ?? (await ctx.db.select().from(rpaBots).where(eq(rpaBots.id, run.botId)))[0];
  if (!bot) return done;
  if (run.status === 'waiting') {
    await ctx.db
      .update(rpaApprovals)
      .set({ status: 'rejected', decidedAt: sql`now()`, comment: f.error ?? 'The run ended', history: sql`${rpaApprovals.history} || ${JSON.stringify([{ at: new Date().toISOString(), action: 'run ended', by: null, comment: f.error ?? null }])}::jsonb` })
      .where(and(eq(rpaApprovals.runId, run.id), eq(rpaApprovals.status, 'pending')));
  }
  const steps = await ctx.db.select({ type: rpaRunSteps.type, durationMs: rpaRunSteps.durationMs, status: rpaRunSteps.status, strategy: rpaRunSteps.strategy }).from(rpaRunSteps).where(eq(rpaRunSteps.runId, run.id));
  await runTelemetry(ctx, bot, done, steps).catch((err) => ctx.log.warn(`rpa: run telemetry not stored: ${errorMessage(err)}`));
  const production = done.version !== null && done.trigger !== 'debug';
  const failed = done.status === 'failed' || done.status === 'timed_out';
  const settings = withDefaultSettings(bot.settings);
  let retrying = false;
  if (production && failed && !done.itemId && bot.enabled && done.attempt < Math.min(10, settings.retry.maxAttempts)) {
    try {
      await createRun(ctx, {
        bot,
        trigger: 'retry',
        triggerDetail: { retryOf: done.retryOf ?? done.id, previousRun: done.id, previousNumber: done.number },
        inputs: done.inputs,
        version: done.version,
        attempt: done.attempt + 1,
        retryOf: done.retryOf ?? done.id,
        notBefore: new Date(Date.now() + Math.max(0, settings.retry.backoffSec) * 1000),
        priority: done.priority,
        createdBy: done.createdBy,
        noKick: true,
      });
      retrying = true;
      await addRunLog(ctx, done.id, 'warn', `Retrying in ${settings.retry.backoffSec}s (attempt ${done.attempt + 1} of ${settings.retry.maxAttempts})`);
    } catch (err) {
      await addRunLog(ctx, done.id, 'warn', `Could not schedule a retry: ${errorMessage(err)}`);
    }
  }
  if (production && !retrying) {
    await pageAndNotify(ctx, bot, done).catch((err) => ctx.log.warn(`rpa: paging failed for run ${done.id}: ${errorMessage(err)}`));
  }
  if (done.itemId) await settleItem(ctx, done).catch((err) => ctx.log.warn(`rpa: queue item not updated: ${errorMessage(err)}`));
  return done;
}

/** A run recorded outside the engine (imported or demo history), with its steps and log lines. */
export interface RecordedRun {
  bot: BotRecord;
  run: RunRecord;
  steps: RpaStepUpdate[];
  logs?: RunLogLine[];
}

/**
 * Writes the telemetry of runs recorded outside the engine: their step spans and log lines, then what
 * finishRun records for each (run span, run log line, metrics), in a few batched writes.
 */
export async function backfillRunsTelemetry(ctx: Ctx, items: RecordedRun[]): Promise<void> {
  const spans: SpanInput[] = [];
  const logs: LogInput[] = [];
  const samples: MetricSampleInput[] = [];
  let oldest = Date.now();
  for (const { bot, run, steps, logs: lines = [] } of items) {
    const done = steps.filter((u) => u.status !== 'running');
    if (run.traceId && run.rootSpanId) for (const u of done) spans.push(stepSpan(run, bot, u));
    logs.push(...runLogInputs(run, bot, lines));
    const parts = runTelemetryParts(bot, run, done);
    if (parts.span) spans.push(parts.span);
    logs.push(parts.log);
    samples.push(...parts.samples);
    oldest = Math.min(oldest, (run.finishedAt ?? run.queuedAt).getTime());
  }
  const BATCH = 2000;
  for (let i = 0; i < spans.length; i += BATCH) await writeSpans(ctx, spans.slice(i, i + BATCH));
  for (let i = 0; i < logs.length; i += BATCH) await writeLogs(ctx, logs.slice(i, i + BATCH));
  if (samples.length) await ingestMetrics(ctx, samples, { maxPastMs: Math.max(0, Date.now() - oldest) + 3_600_000 });
}

export async function backfillRunTelemetry(ctx: Ctx, bot: BotRecord, run: RunRecord, steps: RpaStepUpdate[], logs: RunLogLine[] = []): Promise<void> {
  await backfillRunsTelemetry(ctx, [{ bot, run, steps, logs }]);
}

async function runTelemetry(
  ctx: Ctx,
  bot: BotRecord,
  run: RunRecord,
  steps: Array<{ type: string; durationMs: number | null; status: string; strategy: number | null }>,
): Promise<void> {
  const parts = runTelemetryParts(bot, run, steps);
  if (parts.span) await writeSpans(ctx, [parts.span]);
  await writeLogs(ctx, [parts.log]);
  if (parts.samples.length) await ingestMetrics(ctx, parts.samples);
}

/** The run span, the run log line and the run metrics (none for debug runs). */
function runTelemetryParts(
  bot: BotRecord,
  run: RunRecord,
  steps: Array<{ type: string; durationMs: number | null; status: string; strategy: number | null }>,
): { span: SpanInput | null; log: LogInput; samples: MetricSampleInput[] } {
  const svc = serviceName(bot.slug);
  const finished = run.finishedAt ? run.finishedAt.getTime() : Date.now();
  const started = (run.startedAt ?? run.queuedAt).getTime();
  const failed = run.status === 'failed' || run.status === 'timed_out';
  const version = run.version !== null ? `v${run.version}` : 'draft';
  const span: SpanInput | null =
    run.traceId && run.rootSpanId
      ? {
          traceId: run.traceId,
          spanId: run.rootSpanId,
          parentSpanId: null,
          service: svc,
          name: 'rpa.run',
          resource: bot.name,
          kind: 'internal',
          startUs: started * 1000,
          durationUs: Math.max(0, finished - started) * 1000,
          status: failed ? 'error' : 'ok',
          statusMessage: failed ? run.error : null,
          version,
          attributes: {
            'rpa.bot.id': bot.id,
            'rpa.bot.name': bot.name,
            'rpa.run.id': run.id,
            'rpa.run.number': run.number,
            'rpa.run.trigger': run.trigger,
            'rpa.run.attempt': run.attempt,
            'rpa.run.status': run.status,
            'rpa.run.steps': run.stepsDone,
            'rpa.run.active_ms': run.durationMs ?? 0,
            ...(run.errorStepId ? { 'rpa.run.error_step': run.errorStepId } : {}),
          },
          resourceAttributes: { 'service.name': svc, 'opsvorn.source': 'rpa' },
          events: [],
          links: [],
        }
      : null;
  const log: LogInput = {
    timestamp: finished,
    status: failed ? 'error' : run.status === 'cancelled' ? 'warn' : 'info',
    message: `Run #${run.number} of ${bot.name} ${run.status.replace('_', ' ')}${run.durationMs !== null ? ` in ${(run.durationMs / 1000).toFixed(1)}s` : ''}${run.error ? `: ${run.error}` : ''}`.slice(0, 4000),
    service: svc,
    source: 'rpa',
    attributes: { rpa: { bot: bot.name, bot_id: bot.id, run_id: run.id, run_number: run.number, status: run.status, trigger: run.trigger, duration_ms: run.durationMs } },
    tags: { bot: bot.slug, status: run.status, trigger: run.trigger },
    traceId: run.traceId,
    spanId: run.rootSpanId,
  };
  if (run.trigger === 'debug') return { span, log, samples: [] };
  const at = finished;
  const tags = { bot: bot.slug, status: run.status, trigger: run.trigger };
  const samples: MetricSampleInput[] = [
    { name: 'rpa.run.count', kind: 'count', timestamp: at, value: 1, tags },
    { name: 'rpa.run.steps', kind: 'gauge', timestamp: at, value: run.stepsDone, tags: { bot: bot.slug } },
  ];
  if (run.durationMs !== null) samples.push({ name: 'rpa.run.duration', kind: 'distribution', timestamp: at, value: run.durationMs, tags, unit: 'ms' });
  if (run.startedAt) samples.push({ name: 'rpa.run.queue_time', kind: 'distribution', timestamp: at, value: Math.max(0, run.startedAt.getTime() - run.queuedAt.getTime()), tags: { bot: bot.slug }, unit: 'ms' });
  const byType = new Map<string, number[]>();
  let healed = 0;
  for (const s of steps) {
    if (s.status === 'running' || s.durationMs === null) continue;
    if ((s.strategy ?? 0) > 0) healed++;
    byType.set(s.type, [...(byType.get(s.type) ?? []), s.durationMs]);
  }
  for (const [type, obs] of byType) {
    samples.push({ name: 'rpa.step.duration', kind: 'distribution', timestamp: at, value: obs[0]!, observations: obs.slice(0, 5000), tags: { bot: bot.slug, step_type: type }, unit: 'ms' });
  }
  if (healed) samples.push({ name: 'rpa.step.healed', kind: 'count', timestamp: at, value: healed, tags: { bot: bot.slug } });
  return { span, log, samples };
}

async function bumpFailures(ctx: Ctx, botId: string): Promise<number> {
  const res = await ctx.db.execute(sql`update rpa_bots set state = jsonb_set(coalesce(state, '{}'::jsonb), '{consecutiveFailures}',
      to_jsonb(coalesce((state->>'consecutiveFailures')::int, 0) + 1)) where id = ${botId}
    returning (state->>'consecutiveFailures')::int as n`);
  return Number(rows<{ n: number }>(res)[0]?.n ?? 1);
}

async function resetFailures(ctx: Ctx, botId: string): Promise<void> {
  await ctx.db.execute(sql`update rpa_bots set state = jsonb_set(coalesce(state, '{}'::jsonb), '{consecutiveFailures}', '0'::jsonb)
    where id = ${botId} and coalesce((state->>'consecutiveFailures')::int, 0) <> 0`);
}

function fmtMs(ms: number | null): string {
  if (ms === null) return '–';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 120_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

async function pageAndNotify(ctx: Ctx, bot: BotRecord, run: RunRecord): Promise<void> {
  const settings = withDefaultSettings(bot.settings);
  const failed = run.status === 'failed' || run.status === 'timed_out';
  const dedupKey = `rpa:${bot.id}`;
  const url = `${ctx.config.baseUrl.replace(/\/$/, '')}${runUrl(run.id)}`;
  if (run.status === 'succeeded') {
    await resetFailures(ctx, bot.id);
    if (bot.serviceId) {
      await resolveServiceAlerts(ctx, bot.serviceId, dedupKey, 'rpa');
      // A late success delivers what a missed deadline paged about.
      if (settings.sla?.type === 'deadline') await resolveServiceAlerts(ctx, bot.serviceId, `${dedupKey}:sla`, 'rpa');
    }
  } else if (failed) {
    const count = await bumpFailures(ctx, bot.id);
    if (settings.alert.enabled && count >= Math.max(1, settings.alert.afterFailures)) {
      if (bot.serviceId) {
        await createAlert(ctx, {
          serviceId: bot.serviceId,
          summary: `RPA bot "${bot.name}" ${run.status === 'timed_out' ? 'timed out' : 'failed'}${count > 1 ? ` (${count} runs in a row)` : ''}`,
          details: [`Run #${run.number} (${run.trigger}) ${run.status.replace('_', ' ')}.`, run.error ? `Error: ${run.error}` : '', run.errorStepId ? `Step: ${run.errorStepId}` : '', `Run: ${url}`]
            .filter(Boolean)
            .join('\n'),
          severity: settings.alert.severity,
          source: 'rpa',
          dedupKey,
          meta: { botId: bot.id, botName: bot.name, runId: run.id, runNumber: run.number, url, traceId: run.traceId },
        });
      } else {
        await addRunLog(ctx, run.id, 'warn', 'Not paging: link the bot to a service (Settings → Alerting) to page its on-call');
      }
    }
  }
  if (settings.sla?.type === 'duration' && (run.status === 'succeeded' || failed)) {
    const total = (run.finishedAt ?? new Date()).getTime() - run.queuedAt.getTime();
    const breached = total > settings.sla.minutes * 60_000;
    if (breached) {
      await ctx.db.update(rpaRuns).set({ slaBreached: true }).where(eq(rpaRuns.id, run.id));
      if (settings.alert.enabled && bot.serviceId) {
        await createAlert(ctx, {
          serviceId: bot.serviceId,
          summary: `RPA bot "${bot.name}" missed its SLA: run #${run.number} took ${fmtMs(total)} (limit ${settings.sla.minutes} min)`,
          details: `Run: ${url}`,
          severity: settings.alert.severity,
          source: 'rpa',
          dedupKey: `${dedupKey}:sla`,
          meta: { botId: bot.id, runId: run.id, url },
        });
      }
    } else if (run.status === 'succeeded' && bot.serviceId) {
      await resolveServiceAlerts(ctx, bot.serviceId, `${dedupKey}:sla`, 'rpa');
    }
  }
  const channels = settings.notify.channelIds.filter((id) => UUID_RE.test(id));
  if (channels.length && ((failed && settings.notify.onFailure) || (run.status === 'succeeded' && settings.notify.onSuccess))) {
    await notifyChannels(
      ctx,
      channels,
      noticeMessage(ctx, {
        title: `${bot.name} run #${run.number} ${run.status.replace('_', ' ')}`,
        text: run.error ?? run.message ?? (run.status === 'succeeded' ? 'The run finished successfully.' : ''),
        url: runUrl(run.id),
        state: failed ? 'down' : 'up',
        severity: failed ? settings.alert.severity : 'info',
        fields: [
          { name: 'Trigger', value: run.trigger },
          { name: 'Duration', value: fmtMs(run.durationMs) },
          ...(run.errorStepId ? [{ name: 'Failed step', value: run.errorStepId }] : []),
        ],
        dedupKey: `rpa-run:${run.id}`,
      }),
    );
  }
}

async function settleItem(ctx: Ctx, run: RunRecord): Promise<void> {
  const [item] = await ctx.db.select({ item: rpaQueueItems, maxAttempts: rpaQueues.maxAttempts }).from(rpaQueueItems).innerJoin(rpaQueues, eq(rpaQueues.id, rpaQueueItems.queueId)).where(eq(rpaQueueItems.id, run.itemId!));
  // The item learns its run id just after the run is created: a quick run may finish before that.
  if (!item || item.item.status !== 'in_progress' || (item.item.runId !== null && item.item.runId !== run.id)) return;
  if (run.status === 'succeeded') {
    await ctx.db.update(rpaQueueItems).set({ status: 'done', output: run.outputs, lastError: null, runId: run.id, finishedAt: sql`now()` }).where(eq(rpaQueueItems.id, item.item.id));
    return;
  }
  const error = run.status === 'cancelled' ? `Run #${run.number} was cancelled${run.error ? `: ${run.error}` : ''}` : (run.error ?? `Run #${run.number} ${run.status}`);
  const again = run.status !== 'cancelled' && item.item.attempts < item.maxAttempts;
  await ctx.db
    .update(rpaQueueItems)
    .set(again ? { status: 'new', lastError: error.slice(0, 2000), runId: null } : { status: 'failed', lastError: error.slice(0, 2000), runId: run.id, finishedAt: sql`now()` })
    .where(eq(rpaQueueItems.id, item.item.id));
}

// ---------------------------------------------------------------- cancel, rerun, approvals

/** Cancels a run: queued and waiting runs end at once, running ones when their task stops. */
export async function cancelRun(ctx: Ctx, run: RunRecord, byName: string): Promise<'cancelled' | 'stopping'> {
  const reason = `Cancelled by ${byName}`;
  if (run.status === 'queued' || run.status === 'waiting') {
    const done = await finishRun(ctx, run, { status: 'cancelled', error: reason });
    if (done) return 'cancelled';
    const [now] = await ctx.db.select().from(rpaRuns).where(eq(rpaRuns.id, run.id));
    if (!now || FINAL.includes(now.status as RpaRunStatus)) throw conflict('The run already finished');
    return cancelRun(ctx, now, byName);
  }
  if (run.status !== 'running') throw conflict('The run already finished');
  const key = taskKey(run);
  if (state(ctx).pending.has(key)) {
    await ctx.db.update(rpaRuns).set({ cancelRequest: reason }).where(and(eq(rpaRuns.id, run.id), eq(rpaRuns.status, 'running')));
    cancelTaskByKey(ctx, 'rpa', key, reason);
    return 'stopping';
  }
  if (ctx.isLeader()) {
    // Nobody runs it here although we lead: its instance is gone.
    await finishRun(ctx, run, { status: 'cancelled', error: reason });
    return 'cancelled';
  }
  await ctx.db.update(rpaRuns).set({ cancelRequest: reason }).where(and(eq(rpaRuns.id, run.id), eq(rpaRuns.status, 'running')));
  return 'stopping';
}

export interface Decider {
  id: string;
  name: string;
}

/** Approves (the run resumes) or rejects (the run is cancelled) a pending approval. */
export async function decideApproval(ctx: Ctx, approvalId: string, approved: boolean, comment: string | null, by: Decider): Promise<void> {
  await ctx.mutex.run(`rpa-approval:${approvalId}`, async () => {
    const [a] = await ctx.db.select().from(rpaApprovals).where(eq(rpaApprovals.id, approvalId));
    if (!a) throw notFound('Approval');
    if (a.status !== 'pending') throw conflict(`This approval was already ${a.status}`);
    const [run] = await ctx.db.select().from(rpaRuns).where(eq(rpaRuns.id, a.runId));
    if (!run || run.status !== 'waiting') throw conflict('The run is no longer waiting for this approval');
    const at = new Date().toISOString();
    const entry = { at, action: approved ? 'approved' : 'rejected', by: by.name, comment };
    await ctx.db
      .update(rpaApprovals)
      .set({ status: approved ? 'approved' : 'rejected', decidedBy: by.id, decidedAt: sql`now()`, comment, history: sql`${rpaApprovals.history} || ${JSON.stringify([entry])}::jsonb` })
      .where(eq(rpaApprovals.id, a.id));
    if (!approved) {
      const why = `Rejected by ${by.name}${comment ? `: ${comment}` : ''}`;
      await finishRun(ctx, run, { status: 'cancelled', message: why, error: why, errorStepId: a.stepId });
      return;
    }
    let saved: Omit<RpaResumeState, 'decision'>;
    try {
      saved = JSON.parse(openValue(ctx.secret, run.resumeSealed ?? '')) as Omit<RpaResumeState, 'decision'>;
    } catch {
      await finishRun(ctx, run, { status: 'failed', error: 'The saved state of the paused run could not be read', errorStepId: a.stepId });
      return;
    }
    const resume: RpaResumeState = { ...saved, decision: { approved: true, comment, by: by.name, at } };
    await ctx.db
      .update(rpaRuns)
      .set({ status: 'queued', segment: run.segment + 1, resumeSealed: sealValue(ctx.secret, JSON.stringify(resume)), message: `Approved by ${by.name}`, notBefore: null })
      .where(and(eq(rpaRuns.id, run.id), eq(rpaRuns.status, 'waiting')));
    await addRunLog(ctx, run.id, 'info', `Approved by ${by.name}${comment ? `: ${comment}` : ''}`);
  });
  kick(ctx);
}

/** Ends runs whose approval expired (leader loop). */
export async function expireApprovals(ctx: Ctx): Promise<number> {
  const due = await ctx.db
    .select()
    .from(rpaApprovals)
    .where(and(eq(rpaApprovals.status, 'pending'), lte(rpaApprovals.expiresAt, sql`now()`)))
    .limit(100);
  let n = 0;
  for (const a of due) {
    await ctx.mutex.run(`rpa-approval:${a.id}`, async () => {
      const [cur] = await ctx.db.select().from(rpaApprovals).where(eq(rpaApprovals.id, a.id));
      if (!cur || cur.status !== 'pending') return;
      await ctx.db
        .update(rpaApprovals)
        .set({ status: 'expired', decidedAt: sql`now()`, history: sql`${rpaApprovals.history} || ${JSON.stringify([{ at: new Date().toISOString(), action: 'expired', by: null }])}::jsonb` })
        .where(eq(rpaApprovals.id, a.id));
      const [run] = await ctx.db.select().from(rpaRuns).where(eq(rpaRuns.id, a.runId));
      if (!run || run.status !== 'waiting') return;
      const reject = a.onTimeout === 'reject';
      const why = reject ? `Nobody decided on "${a.title}" in time; treated as rejected` : `Nobody decided on "${a.title}" in time`;
      await finishRun(ctx, run, { status: reject ? 'cancelled' : 'failed', message: why, error: why, errorStepId: a.stepId });
      n++;
    });
  }
  return n;
}

// ---------------------------------------------------------------- SLA deadlines and retention

/** Checks "succeeds by HH:mm" SLAs once their deadline has passed (leader loop). */
export async function checkDeadlines(ctx: Ctx, now = DateTime.now()): Promise<number> {
  const bots = await ctx.db.select().from(rpaBots).where(eq(rpaBots.enabled, true));
  let missed = 0;
  for (const bot of bots) {
    const settings = withDefaultSettings(bot.settings);
    const sla = settings.sla;
    if (!sla || sla.type !== 'deadline' || bot.publishedVersion === null) continue;
    const deadline = deadlineOn(sla, now);
    if (!deadline || now < deadline) continue;
    const period = deadline.toISODate()!;
    const checked = Array.isArray(bot.state?.slaPeriods) ? (bot.state.slaPeriods as string[]) : [];
    if (checked.includes(period)) continue;
    const [ok] = await ctx.db
      .select({ id: rpaRuns.id })
      .from(rpaRuns)
      .where(
        and(
          eq(rpaRuns.botId, bot.id),
          eq(rpaRuns.status, 'succeeded'),
          sql`${rpaRuns.trigger} <> 'debug'`,
          sql`${rpaRuns.finishedAt} >= ${deadline.startOf('day').toJSDate()}`,
          sql`${rpaRuns.finishedAt} <= ${deadline.toJSDate()}`,
        ),
      )
      .limit(1);
    const periods = [...checked, period].slice(-30);
    await ctx.db.execute(sql`update rpa_bots set state = jsonb_set(coalesce(state, '{}'::jsonb), '{slaPeriods}', ${JSON.stringify(periods)}::jsonb) where id = ${bot.id}`);
    const dedupKey = `rpa:${bot.id}:sla`;
    if (ok) {
      if (bot.serviceId) await resolveServiceAlerts(ctx, bot.serviceId, dedupKey, 'rpa');
      continue;
    }
    missed++;
    const url = `${ctx.config.baseUrl.replace(/\/$/, '')}/rpa/bots/${bot.id}?tab=health`;
    if (settings.alert.enabled && bot.serviceId) {
      await createAlert(ctx, {
        serviceId: bot.serviceId,
        summary: `RPA bot "${bot.name}" missed its SLA: no successful run by ${sla.time} ${sla.timezone}`,
        details: `The bot must succeed by ${sla.time} (${sla.timezone}) on ${period}.\nHealth: ${url}`,
        severity: settings.alert.severity,
        source: 'rpa',
        dedupKey,
        meta: { botId: bot.id, period, url },
      });
    }
    const channels = settings.notify.channelIds.filter((id) => UUID_RE.test(id));
    if (channels.length && settings.notify.onFailure) {
      await notifyChannels(ctx, channels, noticeMessage(ctx, { title: `${bot.name} missed its ${sla.time} deadline`, text: `No successful run by ${sla.time} ${sla.timezone} on ${period}.`, url: `/rpa/bots/${bot.id}?tab=health`, state: 'down', severity: settings.alert.severity }));
    }
  }
  return missed;
}

/** Deletes run history older than each bot's retention (leader loop). */
export async function pruneRuns(ctx: Ctx): Promise<number> {
  const res = await ctx.db.execute(sql`delete from rpa_runs r using rpa_bots b
    where b.id = r.bot_id and r.finished_at is not null
      and r.finished_at < now() - make_interval(days => greatest(1, least(3650, coalesce((b.settings->>'retentionDays')::int, 30))))
    returning r.id`);
  await ctx.db.execute(sql`delete from rpa_queue_items where status in ('done','failed') and finished_at < now() - interval '30 days'`);
  return rows(res).length;
}

export function pendingCount(ctx: Ctx): number {
  return state(ctx).pending.size;
}
