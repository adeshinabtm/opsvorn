// Progressive rollouts and guarded releases. A rollout moves one rule (or the default rule) from a
// baseline variation to a new one in timed steps. Guards watch linked monitors, SLOs and (optionally)
// the error rate of spans tagged with the variant; when one trips, the rollout is paused or rolled
// back, the change lands on the events timeline, and channels, the owner and on-call are told.
import { and, asc, desc, eq, gte, inArray, lte, ne, or, sql } from 'drizzle-orm';
import { alerts, auditLog, contactMethods, featureFlags, flagRollouts, monitors } from '../db/schema';
import { createAlert } from '../engine/alerts';
import { loadSystemSettings, type Ctx } from '../engine/context';
import { badRequest, conflict, errorMessage, forbidden, notFound } from '../lib/util';
import { providers } from '../notify/providers';
import { PAGING_CHANNEL_TYPES, noticeMessage, notifyChannels } from '../notify/send';
import {
  DEFAULT_ROLLOUT_STEPS,
  describeServe,
  getServe,
  rolloutServe,
  servePercent,
  withServe,
  type FlagGuard,
  type FlagRolloutInfo,
  type FlagServe,
  type RolloutEvent,
  type RolloutStatus,
  type RolloutStep,
} from '../shared/flags';
import { applyEnvChange, auditFlag, flagChangeEvent, systemActor, type FlagActor } from './changes';
import { configOf, envConfigRow, getEnvironment, guardOf, iso, userRefs, type FlagRow } from './store';
import { variantErrorRates } from './usage';

export type RolloutRow = typeof flagRollouts.$inferSelect;

const ACTIVE: RolloutStatus[] = ['running', 'paused'];
const MAX_EVENTS = 100;

export function validateSteps(steps: RolloutStep[]): RolloutStep[] {
  if (!steps.length || steps.length > 10) throw badRequest('A rollout has 1 to 10 steps');
  let prev = 0;
  return steps.map((s, i) => {
    const percent = Number(s.percent);
    const minutes = Math.round(Number(s.minutes ?? 0));
    if (!(percent > prev) || percent > 100) throw badRequest('Step percentages must increase, from above 0 up to 100');
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 10_080) throw badRequest('Each step lasts 0 to 10080 minutes (a week)');
    prev = percent;
    return { percent: Math.round(percent * 1000) / 1000, minutes };
  });
}

export async function toRollouts(ctx: Ctx, list: RolloutRow[]): Promise<FlagRolloutInfo[]> {
  const ids = [...new Set(list.map((r) => r.flagId))];
  const flags = ids.length ? await ctx.db.select({ id: featureFlags.id, key: featureFlags.key, name: featureFlags.name }).from(featureFlags).where(inArray(featureFlags.id, ids)) : [];
  const byId = new Map(flags.map((f) => [f.id, f]));
  const people = await userRefs(ctx.db, list.map((r) => r.startedBy));
  return list.map((r) => ({
    id: r.id,
    flagKey: byId.get(r.flagId)?.key ?? '',
    flagName: byId.get(r.flagId)?.name ?? '',
    envKey: r.envKey,
    ruleId: r.ruleId,
    variation: r.variation,
    baseline: r.baseline,
    steps: r.steps,
    currentStep: r.currentStep,
    percent: r.percent,
    status: r.status as RolloutStatus,
    nextStepAt: iso(r.nextStepAt),
    guard: guardOf(r.guard),
    reason: r.reason,
    events: r.events,
    startedBy: (r.startedBy && people.get(r.startedBy)) || null,
    createdAt: r.createdAt.toISOString(),
    finishedAt: iso(r.finishedAt),
  }));
}

export async function listRollouts(ctx: Ctx, opts: { flagId?: string; active?: boolean; limit?: number }): Promise<FlagRolloutInfo[]> {
  const where = [];
  if (opts.flagId) where.push(eq(flagRollouts.flagId, opts.flagId));
  if (opts.active) where.push(inArray(flagRollouts.status, ACTIVE));
  const list = await ctx.db
    .select()
    .from(flagRollouts)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(flagRollouts.createdAt))
    .limit(opts.limit ?? 100);
  return toRollouts(ctx, list);
}

export async function rolloutById(ctx: Ctx, id: string): Promise<RolloutRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Rollout');
  const [row] = await ctx.db.select().from(flagRollouts).where(eq(flagRollouts.id, id));
  if (!row) throw notFound('Rollout');
  return row;
}

async function flagOf(ctx: Ctx, r: RolloutRow): Promise<FlagRow> {
  const [flag] = await ctx.db.select().from(featureFlags).where(eq(featureFlags.id, r.flagId));
  if (!flag) throw notFound('Flag');
  return flag;
}

function event(type: RolloutEvent['type'], percent: number, message: string, actor: FlagActor | null): RolloutEvent {
  return { at: new Date().toISOString(), type, percent, message, actor: actor ? actor.name : null };
}

async function updateRollout(ctx: Ctx, r: RolloutRow, set: Partial<typeof flagRollouts.$inferInsert>, ev?: RolloutEvent): Promise<RolloutRow> {
  const events = ev ? [...r.events, ev].slice(-MAX_EVENTS) : r.events;
  const [row] = await ctx.db
    .update(flagRollouts)
    .set({ ...set, events, updatedAt: new Date() })
    .where(eq(flagRollouts.id, r.id))
    .returning();
  return row!;
}

/** Whether a serve is still the split this rollout last applied (nobody edited it by hand). */
function serveIsOurs(s: FlagServe | null, r: RolloutRow): boolean {
  if (!s) return false;
  const allowed = new Set([r.variation, r.baseline]);
  const used = s.variation !== undefined ? [s.variation] : (s.rollout?.weights ?? []).filter((w) => w.weight > 0).map((w) => w.variation);
  if (used.some((v) => !allowed.has(v))) return false;
  return Math.abs(servePercent(s, r.variation) - r.percent) < 0.01;
}

function bucketByOf(s: FlagServe | null): string | undefined {
  return s?.rollout?.bucketBy;
}

// ----------------------------------------------------------------------------- guard checks

interface GuardState {
  ok: boolean;
  reason: string | null;
}

/** Problems that block starting or resuming a rollout: a guard monitor down, an SLO alert open. */
async function guardPreflight(ctx: Ctx, guard: FlagGuard): Promise<GuardState> {
  if (guard.monitorIds.length) {
    const down = await ctx.db
      .select({ name: monitors.name })
      .from(monitors)
      .where(and(inArray(monitors.id, guard.monitorIds), eq(monitors.status, 'down')));
    if (down.length) return { ok: false, reason: `Monitor "${down[0]!.name}" is down` };
  }
  if (guard.sloIds.length) {
    const open = await ctx.db
      .select({ id: alerts.id, summary: alerts.summary })
      .from(alerts)
      .where(and(eq(alerts.source, 'slo'), ne(alerts.status, 'resolved'), inArray(sql<string>`${alerts.meta} ->> 'sloId'`, guard.sloIds)));
    if (open.length) return { ok: false, reason: open[0]!.summary };
  }
  return { ok: true, reason: null };
}

/** When the rollout was last (re)started: alerts before then do not trip its guard. */
function armedSince(r: RolloutRow): Date {
  for (let i = r.events.length - 1; i >= 0; i--) {
    const e = r.events[i]!;
    if (e.type === 'started' || e.type === 'resumed') return new Date(e.at);
  }
  return r.createdAt;
}

async function guardTrip(ctx: Ctx, r: RolloutRow, flag: FlagRow): Promise<string | null> {
  const guard = guardOf(flag.guard);
  const pre = await guardPreflight(ctx, guard);
  if (!pre.ok) return pre.reason;
  const since = armedSince(r);
  const conds = [];
  if (guard.monitorIds.length) conds.push(inArray(alerts.monitorId, guard.monitorIds));
  if (guard.sloIds.length) conds.push(and(eq(alerts.source, 'slo'), inArray(sql<string>`${alerts.meta} ->> 'sloId'`, guard.sloIds)));
  if (conds.length) {
    const [hit] = await ctx.db
      .select({ id: alerts.id, summary: alerts.summary })
      .from(alerts)
      .where(and(gte(alerts.createdAt, since), or(...conds)))
      .orderBy(asc(alerts.createdAt))
      .limit(1);
    if (hit) return `Alert #${hit.id}: ${hit.summary}`;
  }
  if (guard.errorRateDelta !== null && r.status === 'running') {
    const now = Date.now();
    const from = Math.max(since.getTime(), now - 15 * 60_000);
    if (now - from >= 60_000) {
      try {
        const rates = await variantErrorRates(ctx, flag.key, from, now);
        const a = rates.get(r.variation);
        const b = rates.get(r.baseline);
        if (a && b && a.n >= guard.minSamples && b.n >= guard.minSamples && a.rate - b.rate > guard.errorRateDelta) {
          return `Error rate of "${r.variation}" is ${a.rate.toFixed(2)}% vs ${b.rate.toFixed(2)}% for "${r.baseline}" (threshold +${guard.errorRateDelta} points)`;
        }
      } catch (err) {
        ctx.log.warn(`flag guard error-rate check for ${flag.key} failed: ${errorMessage(err)}`);
      }
    }
  }
  return null;
}

async function notifyOwner(ctx: Ctx, ownerId: string | null, msg: ReturnType<typeof noticeMessage>): Promise<void> {
  if (!ownerId) return;
  const methods = await ctx.db
    .select()
    .from(contactMethods)
    .where(and(eq(contactMethods.userId, ownerId), eq(contactMethods.enabled, true)));
  if (!methods.length) return;
  const settings = await loadSystemSettings(ctx.db);
  for (const m of methods) {
    const provider = providers[m.type];
    if (!provider || PAGING_CHANNEL_TYPES.has(m.type)) continue;
    try {
      await provider.send(m.config as Record<string, unknown>, msg, { settings, baseUrl: ctx.config.baseUrl });
      ctx.metrics.notificationsSent += 1;
    } catch (err) {
      ctx.metrics.notificationsFailed += 1;
      ctx.log.warn(`telling the owner of a flag about a guard failed (${m.type}): ${errorMessage(err)}`);
    }
  }
}

/** Pauses or rolls back a rollout whose guard tripped and tells everyone who should know. */
async function tripGuard(ctx: Ctx, r: RolloutRow, flag: FlagRow, reason: string): Promise<void> {
  const guard = guardOf(flag.guard);
  const actor = systemActor('guard', 'Opsvorn guard');
  const action = r.status === 'paused' || guard.action === 'pause' ? 'pause' : 'rollback';
  if (action === 'pause' && r.status === 'paused') return;
  const verb = action === 'pause' ? 'paused' : 'rolled back';
  if (action === 'pause') await pauseRollout(ctx, r, actor, reason, { guard: true });
  else await rollbackRollout(ctx, r, actor, reason, { guard: true });
  await ctx.db.insert(auditLog).values({
    userId: null,
    action: 'flag.guard_tripped',
    entityType: 'feature_flag',
    entityId: flag.id,
    meta: { key: flag.key, env: r.envKey, rolloutId: r.id, action, reason },
  });
  const path = `/feature-flags/${encodeURIComponent(flag.key)}?env=${encodeURIComponent(r.envKey)}&tab=rollouts`;
  const title = `Rollout of ${flag.key} ${verb} in ${r.envKey}`;
  const msg = noticeMessage(ctx, {
    title,
    text: `${reason}. ${action === 'pause' ? `The rollout is held at ${r.percent}% of "${r.variation}".` : `Everyone now gets "${r.baseline}".`}`,
    url: path,
    state: 'triggered',
    severity: action === 'pause' ? 'warning' : 'high',
    fields: [
      { name: 'Flag', value: flag.name },
      { name: 'Environment', value: r.envKey },
      { name: 'Variation', value: `${r.variation} at ${r.percent}%` },
    ],
    data: { flagKey: flag.key, env: r.envKey, rolloutId: r.id, action },
    dedupKey: `flags:${flag.key}:${r.id}:guard`,
  });
  try {
    const results = await notifyChannels(ctx, guard.channelIds, msg);
    for (const res of results) if (!res.ok && !res.skipped) ctx.log.warn(`flag guard notice to channel ${res.name} failed: ${res.error ?? ''}`);
    await notifyOwner(ctx, flag.ownerId, msg);
  } catch (err) {
    ctx.log.warn(`flag guard notices failed: ${errorMessage(err)}`);
  }
  if (guard.page && flag.serviceId) {
    try {
      await createAlert(
        ctx,
        {
          serviceId: flag.serviceId,
          summary: `Flag ${flag.key}: rollout ${verb} in ${r.envKey}`,
          details: `${reason}\n\n${action === 'pause' ? `Held at ${r.percent}% of "${r.variation}".` : `Rolled back to "${r.baseline}".`}\n\n${msg.url}`,
          severity: 'high',
          source: 'flags',
          dedupKey: `flags:${flag.key}:guard`,
          meta: { flagKey: flag.key, env: r.envKey, rolloutId: r.id },
        },
        { via: 'flags', name: 'Opsvorn flags' },
      );
    } catch (err) {
      ctx.log.warn(`paging for the guard of flag ${flag.key} failed: ${errorMessage(err)}`);
    }
  }
}

/** Checks the guard of every active rollout. Returns how many tripped. */
export async function checkGuards(ctx: Ctx): Promise<number> {
  return ctx.mutex.run('flags:guards', async () => {
    const list = await ctx.db.select().from(flagRollouts).where(inArray(flagRollouts.status, ACTIVE));
    let tripped = 0;
    for (const r of list) {
      try {
        const flag = await flagOf(ctx, r);
        const guard = guardOf(flag.guard);
        // A paused rollout is already held; only a rollback guard still acts on it.
        if (r.status === 'paused' && guard.action === 'pause') continue;
        if (!guard.monitorIds.length && !guard.sloIds.length && guard.errorRateDelta === null) continue;
        const reason = await guardTrip(ctx, r, flag);
        if (!reason) continue;
        await ctx.mutex.run(`flags:rollout:${r.id}`, async () => {
          const [fresh] = await ctx.db.select().from(flagRollouts).where(eq(flagRollouts.id, r.id));
          if (!fresh || !ACTIVE.includes(fresh.status as RolloutStatus)) return;
          await tripGuard(ctx, fresh, flag, reason);
          tripped++;
        });
      } catch (err) {
        ctx.log.warn(`checking the guard of rollout ${r.id} failed: ${errorMessage(err)}`);
      }
    }
    return tripped;
  });
}

// --------------------------------------------------------------------------------- lifecycle

export interface StartRolloutInput {
  envKey: string;
  ruleId: string | null;
  variation: string;
  baseline?: string;
  steps?: RolloutStep[];
  bucketBy?: string;
  comment?: string;
}

export async function startRollout(ctx: Ctx, flag: FlagRow, input: StartRolloutInput, actor: FlagActor): Promise<FlagRolloutInfo> {
  if (flag.archivedAt) throw conflict('This flag is archived');
  const env = await getEnvironment(ctx, input.envKey);
  if (env.requireApproval && !actor.admin) throw forbidden(`Changes in ${env.name} need approval, so only admins can start rollouts there`);
  const keys = new Set(flag.variations.map((v) => v.key));
  if (!keys.has(input.variation)) throw badRequest(`Unknown variation "${input.variation}"`);
  const steps = validateSteps(input.steps?.length ? input.steps : DEFAULT_ROLLOUT_STEPS);
  return ctx.mutex.run(`flags:${flag.id}:${input.envKey}:rollout`, async () => {
    const [active] = await ctx.db
      .select({ id: flagRollouts.id })
      .from(flagRollouts)
      .where(and(eq(flagRollouts.flagId, flag.id), eq(flagRollouts.envKey, input.envKey), inArray(flagRollouts.status, ACTIVE)));
    if (active) throw conflict('A rollout of this flag is already in progress in this environment');
    const row = await envConfigRow(ctx.db, flag.id, input.envKey);
    const cfg = configOf(flag, row);
    const serve = getServe(cfg, input.ruleId);
    if (!serve) throw badRequest('That rule does not exist in this environment');
    const current = serve.variation ?? null;
    const baseline = input.baseline ?? (current && current !== input.variation ? current : cfg.offVariation);
    if (!keys.has(baseline)) throw badRequest(`Unknown variation "${baseline}"`);
    if (baseline === input.variation) throw badRequest('The baseline must differ from the variation being rolled out');
    const guard = guardOf(flag.guard);
    const pre = await guardPreflight(ctx, guard);
    if (!pre.ok) throw conflict(`${pre.reason}; fix it before starting a rollout`);
    const first = steps[0]!;
    const next = withServe({ ...cfg, enabled: true }, input.ruleId, rolloutServe(input.variation, baseline, first.percent, input.bucketBy || undefined));
    const where = input.ruleId ? `rule ${cfg.rules.findIndex((r) => r.id === input.ruleId) + 1}` : 'the default rule';
    await applyEnvChange(ctx, flag, input.envKey, next, actor, {
      kind: 'rollout',
      comment: input.comment,
      summary: `Started rollout of ${input.variation}: ${first.percent}% on ${where}${cfg.enabled ? '' : ' (turned on)'}`,
      expectVersion: row?.version ?? null,
    });
    const final = steps.length === 1;
    const now = new Date();
    const [created] = await ctx.db
      .insert(flagRollouts)
      .values({
        flagId: flag.id,
        envKey: input.envKey,
        ruleId: input.ruleId,
        variation: input.variation,
        baseline,
        steps,
        currentStep: 0,
        percent: first.percent,
        status: final ? 'completed' : 'running',
        nextStepAt: final ? null : new Date(now.getTime() + first.minutes * 60_000),
        guard,
        events: [event('started', first.percent, `Started at ${first.percent}% (${describeServe(getServe(next, input.ruleId)!)})`, actor), ...(final ? [event('completed', first.percent, 'Completed', actor)] : [])],
        startedBy: actor.userId,
        finishedAt: final ? now : null,
      })
      .returning();
    return (await toRollouts(ctx, [created!]))[0]!;
  });
}

/** Moves to the next step, or completes. `forceFinal` jumps straight to the last step. */
async function stepRollout(ctx: Ctx, r: RolloutRow, actor: FlagActor, forceFinal: boolean): Promise<RolloutRow> {
  const flag = await flagOf(ctx, r);
  const row = await envConfigRow(ctx.db, flag.id, r.envKey);
  const cfg = configOf(flag, row);
  const serve = getServe(cfg, r.ruleId);
  if (!serveIsOurs(serve, r)) {
    return updateRollout(
      ctx,
      r,
      { status: 'cancelled', nextStepAt: null, finishedAt: new Date(), reason: 'The targeting was changed by hand, so the rollout stopped' },
      event('cancelled', r.percent, 'Stopped: the targeting was changed by hand', actor),
    );
  }
  const index = forceFinal ? r.steps.length - 1 : Math.min(r.currentStep + 1, r.steps.length - 1);
  const step = r.steps[index]!;
  const final = index === r.steps.length - 1;
  await applyEnvChange(ctx, flag, r.envKey, withServe(cfg, r.ruleId, rolloutServe(r.variation, r.baseline, step.percent, bucketByOf(serve))), actor, {
    kind: 'rollout',
    summary: `Rollout of ${r.variation}: ${r.percent}% → ${step.percent}%${final ? ' (complete)' : ''}`,
    expectVersion: row?.version ?? null,
    alertType: final ? 'success' : 'info',
  });
  const now = new Date();
  return updateRollout(
    ctx,
    r,
    {
      currentStep: index,
      percent: step.percent,
      status: final ? 'completed' : r.status,
      nextStepAt: final || r.status !== 'running' ? null : new Date(now.getTime() + step.minutes * 60_000),
      finishedAt: final ? now : null,
    },
    event(final ? 'completed' : 'step', step.percent, final ? `Completed at ${step.percent}%` : `Step ${index + 1} of ${r.steps.length}: ${step.percent}%`, actor),
  );
}

export async function advanceRollout(ctx: Ctx, id: string, actor: FlagActor, toFinal = false): Promise<FlagRolloutInfo> {
  return ctx.mutex.run(`flags:rollout:${id}`, async () => {
    const r = await rolloutById(ctx, id);
    if (!ACTIVE.includes(r.status as RolloutStatus)) throw conflict(`This rollout is ${r.status.replace('_', ' ')}`);
    const flag = await flagOf(ctx, r);
    const env = await getEnvironment(ctx, r.envKey);
    if (env.requireApproval && !actor.admin && !actor.system) throw forbidden(`Only admins can move rollouts in ${env.name}`);
    if (!actor.system) {
      const pre = await guardPreflight(ctx, guardOf(flag.guard));
      if (!pre.ok) throw conflict(`${pre.reason}; the guard blocks moving forward`);
    }
    return (await toRollouts(ctx, [await stepRollout(ctx, r, actor, toFinal)]))[0]!;
  });
}

export async function pauseRollout(ctx: Ctx, r: RolloutRow, actor: FlagActor, reason: string, opts: { guard?: boolean } = {}): Promise<RolloutRow> {
  if (r.status !== 'running') throw conflict(`This rollout is ${r.status.replace('_', ' ')}`);
  const flag = await flagOf(ctx, r);
  const row = await updateRollout(ctx, r, { status: 'paused', nextStepAt: null, reason: reason || null }, event(opts.guard ? 'guard' : 'paused', r.percent, opts.guard ? `Paused by guard: ${reason}` : reason ? `Paused: ${reason}` : 'Paused', actor));
  await auditFlag(ctx, actor, 'flag.rollout_paused', flag, { env: r.envKey, rolloutId: r.id, reason });
  await flagChangeEvent(ctx, flag, {
    env: r.envKey,
    kind: 'rollout',
    title: `Flag ${flag.key} (${r.envKey}): rollout paused at ${r.percent}%`,
    text: reason,
    actor,
    alertType: opts.guard ? 'warning' : 'info',
  });
  return row;
}

export async function rollbackRollout(ctx: Ctx, r: RolloutRow, actor: FlagActor, reason: string, opts: { guard?: boolean } = {}): Promise<RolloutRow> {
  if (!ACTIVE.includes(r.status as RolloutStatus)) throw conflict(`This rollout is ${r.status.replace('_', ' ')}`);
  const flag = await flagOf(ctx, r);
  const row = await envConfigRow(ctx.db, flag.id, r.envKey);
  const cfg = configOf(flag, row);
  const serve = getServe(cfg, r.ruleId);
  if (serve && serveIsOurs(serve, r)) {
    await applyEnvChange(ctx, flag, r.envKey, withServe(cfg, r.ruleId, { variation: r.baseline }), actor, {
      kind: 'rollout',
      summary: `Rolled back ${r.variation} (${r.percent}%) to ${r.baseline}`,
      comment: reason,
      alertType: opts.guard ? 'error' : 'warning',
    });
  }
  return updateRollout(
    ctx,
    r,
    { status: 'rolled_back', nextStepAt: null, finishedAt: new Date(), reason: reason || null },
    event(opts.guard ? 'guard' : 'rolled_back', 0, opts.guard ? `Rolled back by guard: ${reason}` : reason ? `Rolled back: ${reason}` : 'Rolled back', actor),
  );
}

export async function resumeRollout(ctx: Ctx, id: string, actor: FlagActor): Promise<FlagRolloutInfo> {
  return ctx.mutex.run(`flags:rollout:${id}`, async () => {
    const r = await rolloutById(ctx, id);
    if (r.status !== 'paused') throw conflict(`This rollout is ${r.status.replace('_', ' ')}`);
    const flag = await flagOf(ctx, r);
    const env = await getEnvironment(ctx, r.envKey);
    if (env.requireApproval && !actor.admin) throw forbidden(`Only admins can resume rollouts in ${env.name}`);
    const pre = await guardPreflight(ctx, guardOf(flag.guard));
    if (!pre.ok) throw conflict(`${pre.reason}; the guard still blocks this rollout`);
    const step = r.steps[r.currentStep]!;
    const row = await updateRollout(
      ctx,
      r,
      { status: 'running', reason: null, nextStepAt: new Date(Date.now() + step.minutes * 60_000) },
      event('resumed', r.percent, `Resumed at ${r.percent}%`, actor),
    );
    await auditFlag(ctx, actor, 'flag.rollout_resumed', flag, { env: r.envKey, rolloutId: r.id });
    return (await toRollouts(ctx, [row]))[0]!;
  });
}

export async function pauseRolloutById(ctx: Ctx, id: string, actor: FlagActor, reason: string): Promise<FlagRolloutInfo> {
  return ctx.mutex.run(`flags:rollout:${id}`, async () => (await toRollouts(ctx, [await pauseRollout(ctx, await rolloutById(ctx, id), actor, reason)]))[0]!);
}

export async function rollbackRolloutById(ctx: Ctx, id: string, actor: FlagActor, reason: string): Promise<FlagRolloutInfo> {
  // Rolling back only reduces exposure, like the kill switch, so it never needs an admin.
  return ctx.mutex.run(`flags:rollout:${id}`, async () => (await toRollouts(ctx, [await rollbackRollout(ctx, await rolloutById(ctx, id), actor, reason)]))[0]!);
}

/** Advances rollouts whose step time has come. */
export async function runRollouts(ctx: Ctx): Promise<number> {
  const due = await ctx.db
    .select()
    .from(flagRollouts)
    .where(and(eq(flagRollouts.status, 'running'), lte(flagRollouts.nextStepAt, new Date())))
    .limit(50);
  let n = 0;
  for (const r of due) {
    try {
      await ctx.mutex.run(`flags:rollout:${r.id}`, async () => {
        const [fresh] = await ctx.db.select().from(flagRollouts).where(eq(flagRollouts.id, r.id));
        if (!fresh || fresh.status !== 'running' || !fresh.nextStepAt || fresh.nextStepAt.getTime() > Date.now()) return;
        await stepRollout(ctx, fresh, systemActor('rollout', 'Opsvorn rollout', fresh.startedBy), false);
        n++;
      });
    } catch (err) {
      ctx.log.warn(`advancing rollout ${r.id} failed: ${errorMessage(err)}`);
    }
  }
  return n;
}
