// Read models for the RPA API: bots with their stats, runs with steps and logs, health, approvals,
// datasets, vault entries (never their values), triggers and queues.
import { and, asc, desc, eq, inArray, isNotNull, lt, sql, type SQL } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { rows } from '../api/helpers';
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
  rpaTriggers,
  rpaVault,
  services,
  users,
} from '../db/schema';
import type { Ctx } from '../engine/context';
import {
  findStep,
  flattenSteps,
  needsBrowser,
  referencedDatasets,
  referencedVaultNames,
  sameJson,
  stepTitle,
  validateDefinition,
  withDefaultSettings,
  type RpaApproval,
  type RpaBot,
  type RpaBotListItem,
  type RpaDataset,
  type RpaDefinition,
  type RpaFileInfo,
  type RpaHealth,
  type RpaOverview,
  type RpaQueue,
  type RpaQueueItem,
  type RpaRun,
  type RpaRunDetail,
  type RpaRunDiff,
  type RpaRunLog,
  type RpaRunStatus,
  type RpaRunStep,
  type RpaRunTrigger,
  type RpaSla,
  type RpaStepStatus,
  type RpaTrigger,
  type RpaTriggerType,
  type RpaVaultEntry,
  type RpaVaultType,
} from '../shared/rpa';

export type BotRecord = typeof rpaBots.$inferSelect;
export type RunRecord = typeof rpaRuns.$inferSelect;
export type TriggerRecord = typeof rpaTriggers.$inferSelect;
export type ApprovalRecord = typeof rpaApprovals.$inferSelect;

const DAY = 86_400_000;

export function iso(d: Date | string | null | undefined): string | null {
  return d ? new Date(d).toISOString() : null;
}

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function idList(ids: string[]): SQL {
  return sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
}

const EMPTY_DEFINITION: RpaDefinition = { inputs: [], outputs: [], steps: [] };

// ---------------------------------------------------------------- bots

/** The published definition of each bot that has one. */
export async function publishedDefinitions(ctx: Ctx, botIds?: string[]): Promise<Map<string, RpaDefinition>> {
  if (botIds && !botIds.length) return new Map();
  const list = await ctx.db
    .select({ botId: rpaBotVersions.botId, definition: rpaBotVersions.definition })
    .from(rpaBotVersions)
    .innerJoin(rpaBots, and(eq(rpaBots.id, rpaBotVersions.botId), eq(rpaBots.publishedVersion, rpaBotVersions.version)))
    .where(botIds ? inArray(rpaBots.id, botIds) : undefined);
  return new Map(list.map((r) => [r.botId, r.definition]));
}

export function triggerLabel(t: Pick<TriggerRecord, 'type' | 'config' | 'name'>): string {
  if (t.name) return t.name;
  const c = t.config as Record<string, unknown>;
  switch (t.type) {
    case 'schedule':
      return `${String(c.cron ?? '')}${c.timezone && c.timezone !== 'UTC' ? ` (${String(c.timezone)})` : ''}`;
    case 'webhook':
      return 'Webhook';
    case 'alert':
      return 'When an alert fires';
    default:
      return 'Work queue';
  }
}

export function triggerOut(t: TriggerRecord): RpaTrigger {
  return {
    id: t.id,
    botId: t.botId,
    type: t.type as RpaTriggerType,
    name: t.name,
    enabled: t.enabled,
    config: t.config,
    nextRunAt: iso(t.nextRunAt),
    lastFiredAt: iso(t.lastFiredAt),
    lastError: t.lastError,
    tokenPrefix: t.tokenPrefix,
    createdAt: iso(t.createdAt)!,
  };
}

function lastDays(days: number, now = Date.now()): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) out.push(new Date(now - i * DAY).toISOString().slice(0, 10));
  return out;
}

/** Bots with their recent outcomes (14 days), triggers and live counts. */
export async function listBots(ctx: Ctx, onlyId?: string): Promise<RpaBotListItem[]> {
  const bots = await ctx.db
    .select()
    .from(rpaBots)
    .where(onlyId ? eq(rpaBots.id, onlyId) : undefined)
    .orderBy(asc(rpaBots.name));
  if (!bots.length) return [];
  const ids = bots.map((b) => b.id);
  const botFilter = onlyId ? sql`and bot_id = ${onlyId}` : sql``;
  const since = new Date(Date.now() - 14 * DAY);
  const [published, trig, svc, stats, daily, last, live, approvals] = await Promise.all([
    publishedDefinitions(ctx, ids),
    ctx.db.select().from(rpaTriggers).where(onlyId ? eq(rpaTriggers.botId, onlyId) : undefined).orderBy(asc(rpaTriggers.createdAt)),
    ctx.db.select({ id: services.id, name: services.name }).from(services),
    ctx.db.execute(sql`select bot_id,
        count(*) filter (where status in ('succeeded','failed','timed_out'))::int as runs,
        count(*) filter (where status = 'succeeded')::int as succeeded,
        count(*) filter (where status in ('failed','timed_out'))::int as failed,
        percentile_cont(0.5) within group (order by duration_ms) filter (where status = 'succeeded') as p50
      from rpa_runs where queued_at >= ${since} and trigger <> 'debug' ${botFilter} group by bot_id`),
    ctx.db.execute(sql`select bot_id, to_char(finished_at at time zone 'UTC', 'YYYY-MM-DD') as day,
        count(*) filter (where status = 'succeeded')::int as succeeded,
        count(*) filter (where status in ('failed','timed_out'))::int as failed
      from rpa_runs where finished_at >= ${since} and trigger <> 'debug' ${botFilter} group by 1, 2`),
    ctx.db.execute(sql`select distinct on (bot_id) bot_id, id, number, status, queued_at, finished_at, duration_ms
      from rpa_runs where trigger <> 'debug' ${botFilter} order by bot_id, queued_at desc`),
    ctx.db.execute(sql`select bot_id, status, count(*)::int as n from rpa_runs
      where status in ('queued','running','waiting') ${botFilter} group by 1, 2`),
    ctx.db.execute(sql`select bot_id, count(*)::int as n from rpa_approvals where status = 'pending' ${botFilter} group by 1`),
  ]);
  const svcNames = new Map(svc.map((s) => [s.id, s.name]));
  const statBy = new Map(rows<{ bot_id: string; runs: number; succeeded: number; failed: number; p50: number | null }>(stats).map((r) => [r.bot_id, r]));
  const dailyBy = new Map<string, Map<string, { succeeded: number; failed: number }>>();
  for (const r of rows<{ bot_id: string; day: string; succeeded: number; failed: number }>(daily)) {
    if (!dailyBy.has(r.bot_id)) dailyBy.set(r.bot_id, new Map());
    dailyBy.get(r.bot_id)!.set(r.day, { succeeded: Number(r.succeeded), failed: Number(r.failed) });
  }
  const lastBy = new Map(
    rows<{ bot_id: string; id: string; number: number; status: RpaRunStatus; queued_at: Date; finished_at: Date | null; duration_ms: number | null }>(last).map((r) => [r.bot_id, r]),
  );
  const liveBy = new Map<string, Record<string, number>>();
  for (const r of rows<{ bot_id: string; status: string; n: number }>(live)) {
    if (!liveBy.has(r.bot_id)) liveBy.set(r.bot_id, {});
    liveBy.get(r.bot_id)![r.status] = Number(r.n);
  }
  const approvalsBy = new Map(rows<{ bot_id: string; n: number }>(approvals).map((r) => [r.bot_id, Number(r.n)]));
  const days = lastDays(14);
  return bots.map((b) => {
    const pub = published.get(b.id) ?? null;
    const def = pub ?? b.draft ?? EMPTY_DEFINITION;
    const triggers = trig.filter((t) => t.botId === b.id);
    const s = statBy.get(b.id);
    const l = lastBy.get(b.id);
    const lv = liveBy.get(b.id) ?? {};
    const runs = Number(s?.runs ?? 0);
    const succeeded = Number(s?.succeeded ?? 0);
    const schedules = b.enabled && b.publishedVersion ? triggers.filter((t) => t.type === 'schedule' && t.enabled && t.nextRunAt) : [];
    const next = schedules.map((t) => t.nextRunAt!.getTime()).sort((x, y) => x - y)[0];
    return {
      id: b.id,
      slug: b.slug,
      name: b.name,
      description: b.description,
      ownerTeam: b.ownerTeam,
      serviceId: b.serviceId,
      serviceName: b.serviceId ? (svcNames.get(b.serviceId) ?? null) : null,
      tags: b.tags,
      kind: needsBrowser(def) ? 'browser' : 'api',
      enabled: b.enabled,
      publishedVersion: b.publishedVersion,
      draftChanged: pub ? !sameJson(pub, b.draft) : true,
      stepCount: flattenSteps(def.steps ?? []).length,
      triggers: triggers.map((t) => ({ id: t.id, type: t.type as RpaTriggerType, enabled: t.enabled, label: triggerLabel(t) })),
      nextRunAt: next ? new Date(next).toISOString() : null,
      lastRun: l ? { id: l.id, number: l.number, status: l.status, at: iso(l.finished_at ?? l.queued_at)!, durationMs: num(l.duration_ms) } : null,
      stats: { runs, succeeded, failed: Number(s?.failed ?? 0), successRate: runs ? succeeded / runs : null, p50Ms: num(s?.p50) },
      daily: days.map((day) => ({ day, ...(dailyBy.get(b.id)?.get(day) ?? { succeeded: 0, failed: 0 }) })),
      pendingApprovals: approvalsBy.get(b.id) ?? 0,
      running: lv.running ?? 0,
      queued: lv.queued ?? 0,
      createdAt: iso(b.createdAt)!,
      updatedAt: iso(b.updatedAt)!,
    } satisfies RpaBotListItem;
  });
}

/** Names that validation and the designer may reference. */
export async function validationContext(ctx: Ctx, botId?: string) {
  const [ds, bots, vault] = await Promise.all([
    ctx.db.select({ id: rpaDatasets.id }).from(rpaDatasets),
    ctx.db.select({ id: rpaBots.id }).from(rpaBots).where(isNotNull(rpaBots.publishedVersion)),
    ctx.db.select({ name: rpaVault.name, access: rpaVault.access, botIds: rpaVault.botIds }).from(rpaVault),
  ]);
  return {
    datasets: ds.map((d) => d.id),
    bots: bots.map((b) => b.id),
    vault: vault.filter((v) => !botId || v.access !== 'selected' || v.botIds.includes(botId)).map((v) => v.name),
    botId,
  };
}

export async function getBot(ctx: Ctx, bot: BotRecord): Promise<RpaBot> {
  const [item] = await listBots(ctx, bot.id);
  const published = bot.publishedVersion ? ((await publishedDefinitions(ctx, [bot.id])).get(bot.id) ?? null) : null;
  const vctx = await validationContext(ctx, bot.id);
  const [creator] = bot.createdBy ? await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, bot.createdBy)) : [];
  const draft = bot.draft ?? EMPTY_DEFINITION;
  const names = new Set([...referencedVaultNames(draft), ...(published ? referencedVaultNames(published) : [])]);
  for (const i of draft.inputs ?? []) if (i.type === 'secret' && typeof i.default === 'string' && i.default) names.add(i.default);
  return {
    ...item!,
    draft,
    published,
    settings: withDefaultSettings(bot.settings),
    vaultEntries: [...names].sort(),
    issues: validateDefinition(draft, vctx),
    createdByName: creator?.name ?? null,
  };
}

// ---------------------------------------------------------------- runs

interface RunJoin {
  run: RunRecord;
  botName: string;
  botSlug: string;
  createdByName: string | null;
}

export function runOut({ run, botName, botSlug, createdByName }: RunJoin): RpaRun {
  return {
    id: run.id,
    botId: run.botId,
    botName,
    botSlug,
    number: run.number,
    version: run.version,
    status: run.status as RpaRunStatus,
    trigger: run.trigger as RpaRunTrigger,
    triggerDetail: run.triggerDetail,
    inputs: run.inputs,
    outputs: run.outputs,
    message: run.message,
    error: run.error,
    errorStepId: run.errorStepId,
    priority: run.priority,
    locationId: run.locationId,
    attempt: run.attempt,
    retryOf: run.retryOf,
    rerunOf: run.rerunOf,
    queuedAt: iso(run.queuedAt)!,
    startedAt: iso(run.startedAt),
    finishedAt: iso(run.finishedAt),
    durationMs: run.durationMs,
    traceId: run.traceId,
    stepsDone: run.stepsDone,
    createdByName,
    debugUntil: typeof run.debug?.untilStepId === 'string' ? run.debug.untilStepId : null,
    itemId: run.itemId,
    slaBreached: run.slaBreached,
  };
}

const runSelect = { run: rpaRuns, botName: rpaBots.name, botSlug: rpaBots.slug, createdByName: users.name };

export interface RunFilter {
  botId?: string;
  status?: string[];
  trigger?: string;
  before?: Date;
  limit?: number;
  includeDebug?: boolean;
}

export async function listRuns(ctx: Ctx, f: RunFilter = {}): Promise<RpaRun[]> {
  const where: SQL[] = [];
  if (f.botId) where.push(eq(rpaRuns.botId, f.botId));
  if (f.status?.length) where.push(inArray(rpaRuns.status, f.status));
  if (f.trigger) where.push(eq(rpaRuns.trigger, f.trigger));
  else if (!f.includeDebug) where.push(sql`${rpaRuns.trigger} <> 'debug'`);
  if (f.before) where.push(lt(rpaRuns.queuedAt, f.before));
  const list = await ctx.db
    .select(runSelect)
    .from(rpaRuns)
    .innerJoin(rpaBots, eq(rpaBots.id, rpaRuns.botId))
    .leftJoin(users, eq(users.id, rpaRuns.createdBy))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(rpaRuns.queuedAt))
    .limit(Math.min(500, f.limit ?? 50));
  return list.map(runOut);
}

export async function getRunRow(ctx: Ctx, id: string): Promise<RunJoin | null> {
  const [r] = await ctx.db
    .select(runSelect)
    .from(rpaRuns)
    .innerJoin(rpaBots, eq(rpaBots.id, rpaRuns.botId))
    .leftJoin(users, eq(users.id, rpaRuns.createdBy))
    .where(eq(rpaRuns.id, id));
  return r ?? null;
}

export function stepOut(s: typeof rpaRunSteps.$inferSelect): RpaRunStep {
  const healed = typeof s.strategy === 'number' && s.strategy > 0;
  return {
    seq: s.seq,
    stepId: s.stepId,
    label: s.label,
    type: s.type,
    depth: s.depth,
    iteration: s.iteration,
    segment: s.segment,
    status: s.status as RpaStepStatus,
    startedAt: iso(s.startedAt)!,
    durationMs: s.durationMs,
    detail: s.detail,
    error: s.error,
    screenshot: s.screenshot,
    strategy: s.strategyBy ? (healed ? `${s.strategyBy} (fallback #${s.strategy! + 1})` : s.strategyBy) : null,
    healed,
  };
}

export function approvalOut(a: ApprovalRecord, extra: { runNumber: number; botName: string; decidedByName: string | null }): RpaApproval {
  return {
    id: a.id,
    runId: a.runId,
    runNumber: extra.runNumber,
    botId: a.botId,
    botName: extra.botName,
    stepId: a.stepId,
    title: a.title,
    message: a.message,
    data: a.data ?? null,
    screenshot: a.screenshot,
    status: a.status as RpaApproval['status'],
    requestedAt: iso(a.createdAt)!,
    expiresAt: iso(a.expiresAt),
    onTimeout: a.onTimeout === 'reject' ? 'reject' : 'fail',
    decidedByName: extra.decidedByName,
    decidedAt: iso(a.decidedAt),
    comment: a.comment,
    history: a.history,
  };
}

export async function listApprovals(ctx: Ctx, f: { status?: string; runId?: string; botId?: string; limit?: number } = {}): Promise<RpaApproval[]> {
  const where: SQL[] = [];
  if (f.status) where.push(eq(rpaApprovals.status, f.status));
  if (f.runId) where.push(eq(rpaApprovals.runId, f.runId));
  if (f.botId) where.push(eq(rpaApprovals.botId, f.botId));
  const list = await ctx.db
    .select({ a: rpaApprovals, runNumber: rpaRuns.number, botName: rpaBots.name, decidedByName: users.name })
    .from(rpaApprovals)
    .innerJoin(rpaRuns, eq(rpaRuns.id, rpaApprovals.runId))
    .innerJoin(rpaBots, eq(rpaBots.id, rpaApprovals.botId))
    .leftJoin(users, eq(users.id, rpaApprovals.decidedBy))
    .where(where.length ? and(...where) : undefined)
    .orderBy(f.status === 'pending' ? asc(rpaApprovals.createdAt) : desc(rpaApprovals.createdAt))
    .limit(Math.min(500, f.limit ?? 200));
  return list.map((r) => approvalOut(r.a, r));
}

export async function runDefinition(ctx: Ctx, run: RunRecord): Promise<RpaDefinition | null> {
  if (run.definition) return run.definition;
  if (run.version === null) return null;
  const [v] = await ctx.db
    .select({ definition: rpaBotVersions.definition })
    .from(rpaBotVersions)
    .where(and(eq(rpaBotVersions.botId, run.botId), eq(rpaBotVersions.version, run.version)));
  return v?.definition ?? null;
}

export async function getRunDetail(ctx: Ctx, join: RunJoin): Promise<RpaRunDetail> {
  const run = join.run;
  const root = run.retryOf ?? run.id;
  const [steps, logs, files, approvals, retries, definition] = await Promise.all([
    ctx.db.select().from(rpaRunSteps).where(eq(rpaRunSteps.runId, run.id)).orderBy(asc(rpaRunSteps.segment), asc(rpaRunSteps.seq)),
    ctx.db.select().from(rpaRunLogs).where(eq(rpaRunLogs.runId, run.id)).orderBy(asc(rpaRunLogs.id)).limit(2000),
    ctx.db
      .select({ id: rpaFiles.id, name: rpaFiles.name, mime: rpaFiles.mime, size: rpaFiles.size, kind: rpaFiles.kind, createdAt: rpaFiles.createdAt })
      .from(rpaFiles)
      .where(and(eq(rpaFiles.runId, run.id), eq(rpaFiles.kind, 'download')))
      .orderBy(asc(rpaFiles.createdAt)),
    listApprovals(ctx, { runId: run.id }),
    ctx.db
      .select({ id: rpaRuns.id, number: rpaRuns.number, status: rpaRuns.status, attempt: rpaRuns.attempt })
      .from(rpaRuns)
      .where(sql`${rpaRuns.id} = ${root} or ${rpaRuns.retryOf} = ${root}`)
      .orderBy(asc(rpaRuns.attempt)),
    runDefinition(ctx, run),
  ]);
  return {
    ...runOut(join),
    steps: steps.map(stepOut),
    logs: logs.map((l) => ({ at: iso(l.at)!, level: l.level as RpaRunLog['level'], message: l.message, seq: l.seq })),
    files: files.map((f) => ({ id: f.id, name: f.name, mime: f.mime, size: f.size, kind: f.kind as RpaFileInfo['kind'], createdAt: iso(f.createdAt)! })),
    approvals,
    retries: retries.length > 1 ? retries.map((r) => ({ ...r, status: r.status as RpaRunStatus })) : [],
    definition,
  };
}

/** Compares a run with an earlier one (by default the last successful run of the same bot). */
export async function runDiff(ctx: Ctx, run: RunRecord, baseId?: string): Promise<RpaRunDiff> {
  const [base] = baseId
    ? await ctx.db.select().from(rpaRuns).where(and(eq(rpaRuns.id, baseId), eq(rpaRuns.botId, run.botId)))
    : await ctx.db
        .select()
        .from(rpaRuns)
        .where(
          and(
            eq(rpaRuns.botId, run.botId),
            eq(rpaRuns.status, 'succeeded'),
            lt(rpaRuns.queuedAt, run.queuedAt),
            sql`${rpaRuns.trigger} <> 'debug'`,
            sql`${rpaRuns.id} <> ${run.id}`,
          ),
        )
        .orderBy(desc(rpaRuns.queuedAt))
        .limit(1);
  if (!base) return { baseRun: null, firstDifference: null, outputs: [], durationDeltaMs: null, stepDeltas: [] };
  const [a, b] = await Promise.all(
    [run.id, base.id].map((id) =>
      ctx.db
        .select()
        .from(rpaRunSteps)
        .where(and(eq(rpaRunSteps.runId, id), sql`${rpaRunSteps.status} <> 'running'`))
        .orderBy(asc(rpaRunSteps.segment), asc(rpaRunSteps.seq)),
    ),
  );
  let firstDifference: RpaRunDiff['firstDifference'] = null;
  const n = Math.max(a!.length, b!.length);
  for (let i = 0; i < n; i++) {
    const x = a![i];
    const y = b![i];
    if (x && y && x.stepId === y.stepId && x.status === y.status) continue;
    const ref = x ?? y!;
    const status = (x?.status ?? 'missing') as RpaStepStatus | 'missing';
    const baseStatus = (y?.status ?? 'missing') as RpaStepStatus | 'missing';
    let message: string;
    if (x && y && x.stepId !== y.stepId) message = `This run went to "${x.label}" where run #${base.number} went to "${y.label}"`;
    else if (!y) message = `"${ref.label}" ran here but not in run #${base.number}`;
    else if (!x) message = `This run stopped before "${ref.label}", which run #${base.number} reached`;
    else message = `"${ref.label}" ${status === 'failed' ? 'failed' : status} here but ${baseStatus === 'failed' ? 'failed' : baseStatus} in run #${base.number}`;
    firstDifference = { seq: ref.seq, stepId: ref.stepId, label: ref.label, status, baseStatus, message };
    break;
  }
  const outputs = [...new Set([...Object.keys(run.outputs ?? {}), ...Object.keys(base.outputs ?? {})])]
    .sort()
    .map((name) => ({ name, value: run.outputs?.[name] ?? null, baseValue: base.outputs?.[name] ?? null }));
  const sum = (list: typeof a) => {
    const m = new Map<string, { label: string; ms: number }>();
    for (const s of list ?? []) {
      const e = m.get(s.stepId) ?? { label: s.label, ms: 0 };
      e.ms += s.durationMs ?? 0;
      m.set(s.stepId, e);
    }
    return m;
  };
  const da = sum(a);
  const db = sum(b);
  const stepDeltas = [...da.entries()]
    .filter(([id]) => db.has(id))
    .map(([stepId, e]) => ({ stepId, label: e.label, durationMs: e.ms, baseDurationMs: db.get(stepId)!.ms }))
    .filter((d) => Math.abs(d.durationMs - d.baseDurationMs) >= 50)
    .sort((x, y) => Math.abs(y.durationMs - y.baseDurationMs) - Math.abs(x.durationMs - x.baseDurationMs))
    .slice(0, 8);
  return {
    baseRun: { id: base.id, number: base.number, finishedAt: iso(base.finishedAt) },
    firstDifference,
    outputs,
    durationDeltaMs: run.durationMs !== null && base.durationMs !== null ? run.durationMs - base.durationMs : null,
    stepDeltas,
  };
}

// ---------------------------------------------------------------- health

const WEEKDAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export function describeDays(days: number[]): string {
  const d = [...new Set(days)].filter((x) => x >= 1 && x <= 7).sort();
  if (d.length === 7 || !d.length) return 'every day';
  if (d.join() === '1,2,3,4,5') return 'Mon–Fri';
  return d.map((x) => WEEKDAYS[x]).join(', ');
}

export function describeSla(sla: RpaSla): string {
  return sla.type === 'duration' ? `Each run finishes within ${sla.minutes} min of being queued` : `Succeeds by ${sla.time} ${sla.timezone}, ${describeDays(sla.days)}`;
}

/** The deadline of a day (in the SLA timezone), or null when the SLA does not apply that day. */
export function deadlineOn(sla: Extract<RpaSla, { type: 'deadline' }>, day: DateTime): DateTime | null {
  const d = day.setZone(sla.timezone || 'UTC');
  if (!d.isValid) return null;
  if (sla.days?.length && !sla.days.includes(d.weekday)) return null;
  const [h, m] = sla.time.split(':').map(Number);
  return d.set({ hour: h ?? 0, minute: m ?? 0, second: 0, millisecond: 0 });
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((x, y) => x - y);
  const idx = (s.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return Math.round(s[lo]! + (s[hi]! - s[lo]!) * (idx - lo));
}

export async function botHealth(ctx: Ctx, bot: BotRecord, days: number): Promise<RpaHealth> {
  const since = new Date(Date.now() - days * DAY);
  const settings = withDefaultSettings(bot.settings);
  const [runs, failures, strategies, slow, published] = await Promise.all([
    ctx.db
      .select({
        id: rpaRuns.id,
        number: rpaRuns.number,
        status: rpaRuns.status,
        queuedAt: rpaRuns.queuedAt,
        finishedAt: rpaRuns.finishedAt,
        durationMs: rpaRuns.durationMs,
        slaBreached: rpaRuns.slaBreached,
      })
      .from(rpaRuns)
      .where(and(eq(rpaRuns.botId, bot.id), sql`${rpaRuns.finishedAt} >= ${since}`, sql`${rpaRuns.trigger} <> 'debug'`))
      .orderBy(asc(rpaRuns.finishedAt)),
    ctx.db.execute(sql`select error_step_id, count(*)::int as n, max(finished_at) as last_at,
        (array_agg(error order by finished_at desc))[1] as last_error
      from rpa_runs where bot_id = ${bot.id} and status in ('failed','timed_out') and finished_at >= ${since}
        and error_step_id is not null and trigger <> 'debug'
      group by 1 order by 2 desc limit 10`),
    ctx.db.execute(sql`select s.step_id, max(s.label) as label, s.strategy_by, (s.strategy > 0) as healed, count(*)::int as n
      from rpa_run_steps s join rpa_runs r on r.id = s.run_id
      where r.bot_id = ${bot.id} and s.started_at >= ${since} and s.strategy is not null
      group by s.step_id, s.strategy_by, (s.strategy > 0)`),
    ctx.db.execute(sql`select s.step_id, max(s.label) as label, count(*)::int as n,
        percentile_cont(0.5) within group (order by s.duration_ms) as p50
      from rpa_run_steps s join rpa_runs r on r.id = s.run_id
      where r.bot_id = ${bot.id} and s.started_at >= ${since} and s.status = 'succeeded' and s.duration_ms is not null
        and s.type not in ('loop','paginate','group','try','if','subBot','approval','wait')
      group by s.step_id order by p50 desc limit 6`),
    publishedDefinitions(ctx, [bot.id]),
  ]);
  const def = published.get(bot.id) ?? bot.draft ?? EMPTY_DEFINITION;
  const labelOf = (id: string, fallback?: string | null) => {
    const hit = findStep(def.steps ?? [], id.split('/').pop() ?? id);
    return hit ? stepTitle(hit.step) : (fallback ?? id);
  };
  const final = runs.filter((r) => r.status === 'succeeded' || r.status === 'failed' || r.status === 'timed_out');
  const succeeded = final.filter((r) => r.status === 'succeeded');
  const okDurations = succeeded.map((r) => r.durationMs ?? 0);
  const byDay = new Map<string, { succeeded: number; failed: number; other: number; ms: number[] }>();
  for (const r of runs) {
    const day = r.finishedAt!.toISOString().slice(0, 10);
    const e = byDay.get(day) ?? { succeeded: 0, failed: 0, other: 0, ms: [] };
    if (r.status === 'succeeded') {
      e.succeeded++;
      e.ms.push(r.durationMs ?? 0);
    } else if (r.status === 'failed' || r.status === 'timed_out') e.failed++;
    else e.other++;
    byDay.set(day, e);
  }
  const fragile = new Map<string, { label: string; healed: number; total: number; strategies: Record<string, number> }>();
  for (const r of rows<{ step_id: string; label: string; strategy_by: string | null; healed: boolean; n: number }>(strategies)) {
    const e = fragile.get(r.step_id) ?? { label: labelOf(r.step_id, r.label), healed: 0, total: 0, strategies: {} };
    e.total += Number(r.n);
    if (r.healed) e.healed += Number(r.n);
    const key = r.strategy_by ?? 'unknown';
    e.strategies[key] = (e.strategies[key] ?? 0) + Number(r.n);
    fragile.set(r.step_id, e);
  }
  return {
    days,
    runs: final.length,
    succeeded: succeeded.length,
    failed: final.length - succeeded.length,
    successRate: final.length ? succeeded.length / final.length : null,
    p50Ms: percentile(okDurations, 0.5),
    p95Ms: percentile(okDurations, 0.95),
    daily: lastDays(days).map((day) => {
      const e = byDay.get(day);
      return { day, succeeded: e?.succeeded ?? 0, failed: e?.failed ?? 0, other: e?.other ?? 0, p50Ms: percentile(e?.ms ?? [], 0.5), p95Ms: percentile(e?.ms ?? [], 0.95) };
    }),
    durations: runs
      .filter((r) => r.durationMs !== null)
      .slice(-200)
      .map((r) => ({ at: r.finishedAt!.toISOString(), durationMs: r.durationMs!, status: r.status as RpaRunStatus, number: r.number, id: r.id })),
    failuresByStep: rows<{ error_step_id: string; n: number; last_at: Date | string; last_error: string | null }>(failures).map((r) => ({
      stepId: r.error_step_id,
      label: labelOf(r.error_step_id),
      count: Number(r.n),
      lastError: r.last_error,
      lastAt: iso(r.last_at)!,
    })),
    fragileSteps: [...fragile.entries()]
      .filter(([, e]) => e.healed > 0)
      .map(([stepId, e]) => ({ stepId, ...e }))
      .sort((x, y) => y.healed - x.healed)
      .slice(0, 10),
    slowSteps: rows<{ step_id: string; label: string; n: number; p50: number }>(slow).map((r) => ({
      stepId: r.step_id,
      label: labelOf(r.step_id, r.label),
      p50Ms: Math.round(Number(r.p50)),
      count: Number(r.n),
    })),
    sla: settings.sla ? slaReport(settings.sla, runs) : null,
  };
}

type SlaRun = { number: number; status: string; queuedAt: Date; finishedAt: Date | null; durationMs: number | null; slaBreached: boolean };

export function slaReport(sla: RpaSla, runs: SlaRun[], now = DateTime.now()): NonNullable<RpaHealth['sla']> {
  const periods: Array<{ label: string; met: boolean | null; detail: string }> = [];
  if (sla.type === 'duration') {
    const final = runs.filter((r) => r.finishedAt && ['succeeded', 'failed', 'timed_out'].includes(r.status));
    for (const r of final.slice(-14)) {
      const total = r.finishedAt!.getTime() - r.queuedAt.getTime();
      const met = r.status === 'succeeded' && !r.slaBreached && total <= sla.minutes * 60_000;
      periods.push({ label: `#${r.number}`, met, detail: r.status === 'succeeded' ? `Finished in ${Math.round(total / 1000)}s` : `Run ${r.status.replace('_', ' ')}` });
    }
  } else {
    for (let i = 13; i >= 0; i--) {
      const day = now.setZone(sla.timezone || 'UTC').minus({ days: i });
      const deadline = deadlineOn(sla, day);
      if (!deadline) continue;
      const start = deadline.startOf('day');
      const ok = runs.find((r) => r.status === 'succeeded' && r.finishedAt && r.finishedAt.getTime() >= start.toMillis() && r.finishedAt.getTime() <= deadline.toMillis());
      const label = deadline.toFormat('ccc d LLL');
      if (ok) periods.push({ label, met: true, detail: `Succeeded at ${DateTime.fromJSDate(ok.finishedAt!).setZone(sla.timezone || 'UTC').toFormat('HH:mm')}` });
      else if (deadline > now) periods.push({ label, met: null, detail: `Due by ${sla.time}` });
      else periods.push({ label, met: false, detail: `No successful run by ${sla.time}` });
    }
  }
  const met = periods.filter((p) => p.met === true).length;
  const missed = periods.filter((p) => p.met === false).length;
  return { description: describeSla(sla), compliance: met + missed ? met / (met + missed) : null, met, missed, periods };
}

export async function overview(ctx: Ctx): Promise<RpaOverview> {
  const since24 = new Date(Date.now() - DAY);
  const since30 = new Date(Date.now() - 30 * DAY);
  const [botsRes, runsRes, liveRes, apprRes, savedRes, hourlyRes] = await Promise.all([
    ctx.db.execute(sql`select count(*)::int as n, count(*) filter (where enabled)::int as enabled from rpa_bots`),
    ctx.db.execute(sql`select count(*)::int as n, count(*) filter (where status = 'succeeded')::int as ok,
        count(*) filter (where status in ('failed','timed_out'))::int as failed
      from rpa_runs where finished_at >= ${since24} and trigger <> 'debug'`),
    ctx.db.execute(sql`select status, count(*)::int as n from rpa_runs where status in ('queued','running','waiting') group by 1`),
    ctx.db.execute(sql`select count(*)::int as n from rpa_approvals where status = 'pending'`),
    ctx.db.execute(sql`select coalesce(sum(coalesce((b.settings->>'manualMinutes')::float, 0)), 0) as minutes
      from rpa_runs r join rpa_bots b on b.id = r.bot_id
      where r.status = 'succeeded' and r.finished_at >= ${since30} and r.trigger <> 'debug'`),
    ctx.db.execute(sql`select to_char(date_trunc('hour', finished_at at time zone 'UTC'), 'YYYY-MM-DD"T"HH24:00:00"Z"') as at,
        count(*) filter (where status = 'succeeded')::int as ok, count(*) filter (where status in ('failed','timed_out'))::int as failed
      from rpa_runs where finished_at >= ${since24} and trigger <> 'debug' group by 1`),
  ]);
  const b = rows<{ n: number; enabled: number }>(botsRes)[0];
  const r = rows<{ n: number; ok: number; failed: number }>(runsRes)[0];
  const live = Object.fromEntries(rows<{ status: string; n: number }>(liveRes).map((x) => [x.status, Number(x.n)]));
  const hourly = new Map(rows<{ at: string; ok: number; failed: number }>(hourlyRes).map((x) => [x.at, x]));
  const hours: RpaOverview['hourly'] = [];
  const top = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  for (let i = 23; i >= 0; i--) {
    const at = new Date(top - i * 3_600_000).toISOString().replace('.000Z', 'Z');
    const h = hourly.get(at);
    hours.push({ at, succeeded: Number(h?.ok ?? 0), failed: Number(h?.failed ?? 0) });
  }
  return {
    bots: Number(b?.n ?? 0),
    enabledBots: Number(b?.enabled ?? 0),
    runs24h: Number(r?.n ?? 0),
    succeeded24h: Number(r?.ok ?? 0),
    failed24h: Number(r?.failed ?? 0),
    running: live.running ?? 0,
    queued: live.queued ?? 0,
    waiting: live.waiting ?? 0,
    pendingApprovals: Number(rows<{ n: number }>(apprRes)[0]?.n ?? 0),
    hoursSaved30d: Math.round((Number(rows<{ minutes: number }>(savedRes)[0]?.minutes ?? 0) / 60) * 10) / 10,
    hourly: hours,
  };
}

// ---------------------------------------------------------------- datasets, vault, queues

/** For each bot, the vault entries and datasets its draft or published definition uses. */
async function botReferences(ctx: Ctx): Promise<Array<{ id: string; name: string; vault: Set<string>; datasets: Set<string> }>> {
  const [bots, published] = await Promise.all([ctx.db.select({ id: rpaBots.id, name: rpaBots.name, draft: rpaBots.draft }).from(rpaBots), publishedDefinitions(ctx)]);
  return bots.map((b) => {
    const defs = [b.draft, published.get(b.id)].filter(Boolean) as RpaDefinition[];
    const vault = new Set<string>();
    const datasets = new Set<string>();
    for (const d of defs) {
      for (const n of referencedVaultNames(d)) vault.add(n);
      for (const n of referencedDatasets(d)) datasets.add(n);
      for (const i of d.inputs ?? []) {
        if (i.type === 'secret' && typeof i.default === 'string' && i.default) vault.add(i.default);
        if (i.type === 'dataset' && typeof i.default === 'string' && i.default) datasets.add(i.default);
      }
    }
    return { id: b.id, name: b.name, vault, datasets };
  });
}

export function vaultOut(v: typeof rpaVault.$inferSelect, usedBy: Array<{ id: string; name: string }>): RpaVaultEntry {
  return {
    id: v.id,
    name: v.name,
    type: v.type as RpaVaultType,
    description: v.description,
    fields: v.fieldNames,
    access: v.access === 'selected' ? 'selected' : 'all',
    botIds: v.botIds,
    lastUsedAt: iso(v.lastUsedAt),
    updatedAt: iso(v.updatedAt)!,
    createdAt: iso(v.createdAt)!,
    usedBy,
  };
}

export async function listVault(ctx: Ctx): Promise<RpaVaultEntry[]> {
  const [list, refs] = await Promise.all([ctx.db.select().from(rpaVault).orderBy(asc(rpaVault.name)), botReferences(ctx)]);
  return list.map((v) => vaultOut(v, refs.filter((r) => r.vault.has(v.name)).map((r) => ({ id: r.id, name: r.name }))));
}

export async function listDatasets(ctx: Ctx, onlyId?: string): Promise<RpaDataset[]> {
  const [list, counts, refs] = await Promise.all([
    ctx.db
      .select()
      .from(rpaDatasets)
      .where(onlyId ? eq(rpaDatasets.id, onlyId) : undefined)
      .orderBy(asc(rpaDatasets.name)),
    ctx.db.execute(sql`select dataset_id, count(*)::int as n from rpa_dataset_rows ${onlyId ? sql`where dataset_id = ${onlyId}` : sql``} group by 1`),
    botReferences(ctx),
  ]);
  const countBy = new Map(rows<{ dataset_id: string; n: number }>(counts).map((r) => [r.dataset_id, Number(r.n)]));
  return list.map((d) => ({
    id: d.id,
    name: d.name,
    description: d.description,
    columns: d.columns,
    uniqueKey: d.uniqueKey,
    rowCount: countBy.get(d.id) ?? 0,
    createdAt: iso(d.createdAt)!,
    updatedAt: iso(d.updatedAt)!,
    usedBy: refs.filter((r) => r.datasets.has(d.id)).map((r) => ({ id: r.id, name: r.name })),
  }));
}

export async function listQueues(ctx: Ctx, onlyId?: string): Promise<RpaQueue[]> {
  const since = new Date(Date.now() - DAY);
  const [list, counts] = await Promise.all([
    ctx.db
      .select({ q: rpaQueues, botName: rpaBots.name })
      .from(rpaQueues)
      .leftJoin(rpaBots, eq(rpaBots.id, rpaQueues.botId))
      .where(onlyId ? eq(rpaQueues.id, onlyId) : undefined)
      .orderBy(asc(rpaQueues.name)),
    ctx.db.execute(sql`select queue_id, status, count(*)::int as n,
        count(*) filter (where deadline < now() and status in ('new','in_progress'))::int as overdue,
        count(*) filter (where status = 'done' and finished_at >= ${since})::int as done24
      from rpa_queue_items ${onlyId ? sql`where queue_id = ${onlyId}` : sql``} group by 1, 2`),
  ]);
  const by = new Map<string, { counts: RpaQueue['counts']; overdue: number; done24: number }>();
  for (const r of rows<{ queue_id: string; status: keyof RpaQueue['counts']; n: number; overdue: number; done24: number }>(counts)) {
    const e = by.get(r.queue_id) ?? { counts: { new: 0, in_progress: 0, done: 0, failed: 0 }, overdue: 0, done24: 0 };
    e.counts[r.status] = Number(r.n);
    e.overdue += Number(r.overdue);
    e.done24 += Number(r.done24);
    by.set(r.queue_id, e);
  }
  return list.map(({ q, botName }) => {
    const e = by.get(q.id);
    return {
      id: q.id,
      name: q.name,
      description: q.description,
      maxAttempts: q.maxAttempts,
      slaMinutes: q.slaMinutes,
      botId: q.botId,
      botName: botName ?? null,
      counts: e?.counts ?? { new: 0, in_progress: 0, done: 0, failed: 0 },
      overdue: e?.overdue ?? 0,
      throughput24h: e?.done24 ?? 0,
      createdAt: iso(q.createdAt)!,
    };
  });
}

export function queueItemOut(i: typeof rpaQueueItems.$inferSelect): RpaQueueItem {
  return {
    id: i.id,
    reference: i.reference,
    data: i.data,
    status: i.status as RpaQueueItem['status'],
    priority: i.priority,
    attempts: i.attempts,
    lastError: i.lastError,
    output: i.output ?? null,
    runId: i.runId,
    deadline: iso(i.deadline),
    createdAt: iso(i.createdAt)!,
    startedAt: iso(i.startedAt),
    finishedAt: iso(i.finishedAt),
  };
}
