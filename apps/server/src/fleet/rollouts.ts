// Staged configuration rollouts: an optional canary batch, then the rest in batches. Each agent must
// apply the configuration, stay healthy through a wait and keep sending data; failures put the agent
// back on its previous configuration and pause the rollout once more fail than the strategy allows.
import { and, desc, eq, inArray, type SQL } from 'drizzle-orm';
import { fleetAgents, fleetConfigs, fleetConfigVersions, fleetRollouts, fleetRolloutTargets } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, errorMessage, notFound } from '../lib/util';
import {
  DEFAULT_ROLLOUT_STRATEGY,
  describeSelector,
  FLEET_HEALTH_LABELS,
  planBatches,
  type FleetConfigKind,
  type FleetHealth,
  type FleetKind,
  type FleetRollout,
  type FleetRolloutBatch,
  type FleetRolloutDetail,
  type FleetRolloutPlan,
  type FleetRolloutStatus,
  type FleetRolloutStrategy,
  type FleetSelector,
  type FleetTargetStatus,
} from '../shared/fleet';
import { recordChangeEvents } from '../telemetry/intake/changes';
import { ACTIVE_ROLLOUT, activeRollout, assignVersion, busyAgents, convergeConfig, findConfig, getVersion, renderFor, setDesired, userNames, versionById } from './configs';
import {
  agentMatches,
  componentProblems,
  computeHealth,
  configKindAccepts,
  DATA_SILENT_MS,
  isConfigurable,
  listEvents,
  loadAgents,
  recordEvents,
  type AgentRow,
  type ConfigRow,
  type EventInput,
  type RolloutRow,
  type TargetRow,
  type VersionRow,
} from './store';
import { EMPTY_HASH } from './template';

/** After the health wait, an agent that sent data before the change gets this long to send some again. */
export const DATA_GRACE_MS = 3 * 60_000;

const TERMINAL: FleetTargetStatus[] = ['succeeded', 'failed', 'rolled_back', 'skipped'];
const FAILED: FleetTargetStatus[] = ['failed', 'rolled_back'];
const isTerminal = (s: string) => TERMINAL.includes(s as FleetTargetStatus);
const isFailed = (s: string) => FAILED.includes(s as FleetTargetStatus);

const HEALTH_RANK: Record<FleetHealth, number> = { healthy: 0, unknown: 1, degraded: 2, unhealthy: 3, silent: 4, disconnected: 5 };

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

function seconds(n: number): string {
  if (n < 120) return plural(n, 'second');
  if (n < 7200) return plural(Math.round(n / 60), 'minute');
  return plural(Math.round(n / 3600), 'hour');
}

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : fallback;
  return Math.min(max, Math.max(min, n));
}

/** Fills in defaults and clamps a (partial) strategy to sane bounds. */
export function normalizeStrategy(s: Partial<FleetRolloutStrategy> | null | undefined): FleetRolloutStrategy {
  const d = DEFAULT_ROLLOUT_STRATEGY;
  const canaryUnit = s?.canaryUnit === 'percent' ? 'percent' : 'agents';
  return {
    canary: clampInt(s?.canary, d.canary, 0, canaryUnit === 'percent' ? 100 : 10_000),
    canaryUnit,
    batches: clampInt(s?.batches, d.batches, 1, 20),
    waitSeconds: clampInt(s?.waitSeconds, d.waitSeconds, 0, 3600),
    applyTimeoutSeconds: clampInt(s?.applyTimeoutSeconds, d.applyTimeoutSeconds, 10, 3600),
    maxFailures: clampInt(s?.maxFailures, d.maxFailures, 0, 10_000),
    autoRollback: typeof s?.autoRollback === 'boolean' ? s.autoRollback : d.autoRollback,
    requireData: typeof s?.requireData === 'boolean' ? s.requireData : d.requireData,
  };
}

const isScoped = (s: FleetSelector | null | undefined) => describeSelector(s) !== 'All agents';

/** Whether the first batch of a rollout over `total` agents is a canary (see planBatches). */
function hasCanary(total: number, r: Pick<RolloutRow, 'strategy' | 'batchCount'>): boolean {
  const s = normalizeStrategy(r.strategy);
  const size = s.canaryUnit === 'percent' ? Math.ceil((total * s.canary) / 100) : s.canary;
  return r.batchCount > 1 && size > 0 && size < total;
}

// ------------------------------------------------------------------------------ planning

export interface RolloutInput {
  name?: string;
  configId: string;
  /** Defaults to the configuration's current version. */
  version?: number;
  /** Narrows the configuration's own selector (e.g. staging first). */
  selector?: FleetSelector;
  strategy?: Partial<FleetRolloutStrategy>;
}

interface Plan {
  config: ConfigRow;
  version: VersionRow;
  strategy: FleetRolloutStrategy;
  batches: AgentRow[][];
  excluded: Array<{ agent: AgentRow; reason: string }>;
  blockedBy: { id: string; name: string; status: FleetRolloutStatus } | null;
}

async function computePlan(ctx: Ctx, input: RolloutInput, now = Date.now()): Promise<Plan> {
  const config = await findConfig(ctx, input.configId);
  if (!config) throw notFound('Configuration');
  const version = await getVersion(ctx, config.id, input.version ?? config.currentVersion);
  if (!version) throw notFound('Configuration version');
  const strategy = normalizeStrategy(input.strategy);
  const busy = await busyAgents(ctx);
  const candidates: AgentRow[] = [];
  const excluded: Plan['excluded'] = [];
  for (const a of await loadAgents(ctx)) {
    if (!configKindAccepts(config.kind, a.kind) || !agentMatches(a, config.selector) || !agentMatches(a, input.selector)) continue;
    const health = computeHealth(a, now);
    let reason: string | null = null;
    if (!isConfigurable(a)) reason = a.kind === 'sdk' ? 'Has not asked for remote configuration' : 'Does not accept remote configuration';
    else if (busy.has(a.id)) reason = 'Part of another rollout';
    else if (health === 'silent' || health === 'disconnected') reason = `${FLEET_HEALTH_LABELS[health]}; it gets the version when the rollout completes`;
    else if (a.desiredVersionId === version.id && a.desiredHash === renderFor(version, a).hash) reason = `Already on v${version.version}`;
    if (reason) excluded.push({ agent: a, reason });
    else candidates.push(a);
  }
  candidates.sort((x, y) => HEALTH_RANK[computeHealth(x, now)] - HEALTH_RANK[computeHealth(y, now)] || x.name.localeCompare(y.name));
  const batches: AgentRow[][] = [];
  let at = 0;
  for (const size of planBatches(candidates.length, strategy)) {
    batches.push(candidates.slice(at, at + size));
    at += size;
  }
  return { config, version, strategy, batches, excluded, blockedBy: await activeRollout(ctx, config.id) };
}

export async function planRollout(ctx: Ctx, input: RolloutInput): Promise<FleetRolloutPlan> {
  const p = await computePlan(ctx, input);
  const now = Date.now();
  return {
    config: { id: p.config.id, name: p.config.name, version: p.version.version, kind: p.config.kind as FleetConfigKind },
    version: p.version.version,
    valid: p.version.valid,
    strategy: p.strategy,
    batches: p.batches.map((agents, index) => ({
      index,
      agents: agents.map((a) => ({ id: a.id, name: a.name, kind: a.kind as FleetKind, health: computeHealth(a, now) })),
    })),
    excluded: p.excluded.map(({ agent, reason }) => ({ id: agent.id, name: agent.name, reason })),
    total: p.batches.reduce((n, b) => n + b.length, 0),
    blockedBy: p.blockedBy,
  };
}

// ------------------------------------------------------------------------------ lifecycle

export interface RolloutActor {
  id: string | null;
  name: string;
}

export async function getRolloutRow(ctx: Ctx, id: string): Promise<RolloutRow | null> {
  const [row] = await ctx.db.select().from(fleetRollouts).where(eq(fleetRollouts.id, id));
  return row ?? null;
}

async function targetsOf(ctx: Ctx, rolloutId: string, where?: SQL): Promise<TargetRow[]> {
  return ctx.db
    .select()
    .from(fleetRolloutTargets)
    .where(where ? and(eq(fleetRolloutTargets.rolloutId, rolloutId), where) : eq(fleetRolloutTargets.rolloutId, rolloutId));
}

async function agentsById(ctx: Ctx, ids: string[]): Promise<Map<string, AgentRow>> {
  if (!ids.length) return new Map();
  return new Map((await loadAgents(ctx, inArray(fleetAgents.id, ids))).map((a) => [a.id, a]));
}

async function setTarget(ctx: Ctx, t: TargetRow, patch: Partial<TargetRow>): Promise<void> {
  Object.assign(t, patch);
  await ctx.db
    .update(fleetRolloutTargets)
    .set(patch)
    .where(and(eq(fleetRolloutTargets.rolloutId, t.rolloutId), eq(fleetRolloutTargets.agentId, t.agentId)));
}

async function setRollout(ctx: Ctx, r: RolloutRow, patch: Partial<RolloutRow>, now: Date): Promise<void> {
  Object.assign(r, patch, { updatedAt: now });
  await ctx.db
    .update(fleetRollouts)
    .set({ ...patch, updatedAt: now })
    .where(eq(fleetRollouts.id, r.id));
}

async function configName(ctx: Ctx, id: string): Promise<string> {
  const [c] = await ctx.db.select({ name: fleetConfigs.name }).from(fleetConfigs).where(eq(fleetConfigs.id, id));
  return c?.name ?? 'configuration';
}

/** Starts a rollout and its first batch. */
export async function createRollout(ctx: Ctx, input: RolloutInput, actor: RolloutActor, now = new Date()): Promise<RolloutRow> {
  const rollout = await ctx.mutex.run('fleet:rollouts', async () => {
    const p = await computePlan(ctx, input, now.getTime());
    if (p.blockedBy) throw conflict(`Rollout "${p.blockedBy.name}" of ${p.config.name} is still ${p.blockedBy.status}; finish or roll it back first`);
    if (!p.version.valid) throw badRequest(`${p.config.name} v${p.version.version} has errors; fix them before rolling it out`);
    const total = p.batches.reduce((n, b) => n + b.length, 0);
    if (!total) {
      const reasons = [...new Set(p.excluded.map((e) => e.reason))].slice(0, 3).join('; ');
      throw badRequest(p.excluded.length ? `No agent can take this rollout (${reasons})` : 'No agents match this rollout');
    }
    const name = input.name?.trim() || `${p.config.name} v${p.version.version}`;
    const selector = input.selector ?? {};
    const row = await ctx.db.transaction(async (tx) => {
      const [r] = await tx
        .insert(fleetRollouts)
        .values({
          name: name.slice(0, 200),
          configId: p.config.id,
          version: p.version.version,
          fromVersion: p.config.deployedVersion,
          selector,
          strategy: p.strategy,
          status: 'running',
          currentBatch: 0,
          batchCount: p.batches.length,
          createdBy: actor.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      const rows = p.batches.flatMap((agents, batch) => agents.map((a) => ({ rolloutId: r!.id, agentId: a.id, batch, status: 'pending' })));
      for (let i = 0; i < rows.length; i += 500) await tx.insert(fleetRolloutTargets).values(rows.slice(i, i + 500));
      return r!;
    });
    const scope = isScoped(selector) ? ` (${describeSelector(selector)})` : '';
    await recordEvents(ctx, [
      {
        rolloutId: row.id,
        type: 'rollout_started',
        actor: actor.name,
        message: `${actor.name} started rolling out ${p.config.name} v${p.version.version}${scope} to ${plural(total, 'agent')} in ${plural(p.batches.length, 'batch', 'batches')}`,
        meta: { configId: p.config.id, version: p.version.version, total },
        at: now,
      },
    ]);
    await recordChangeEvents(ctx, [
      {
        timestamp: now.getTime(),
        kind: 'config',
        title: `Fleet rollout started: ${p.config.name} v${p.version.version}`,
        text: `${actor.name} started rolling out ${p.config.name} v${p.version.version}${scope} to ${plural(total, 'agent')}.`,
        tags: { config: p.config.name, rollout: name, kind: p.config.kind },
        source: 'fleet',
        url: `/fleet/rollouts/${row.id}`,
        author: actor.name,
        alertType: 'info',
        dedupKey: `fleet-rollout:${row.id}:started`,
      },
    ]).catch((err) => ctx.log.warn(`fleet: recording a change event failed: ${errorMessage(err)}`));
    return row;
  });
  await ctx.mutex.run(`fleet:rollout:${rollout.id}`, async () => {
    const r = await getRolloutRow(ctx, rollout.id);
    if (r?.status === 'running' && !r.batchStartedAt) await startBatch(ctx, r, 0, now);
  });
  return (await getRolloutRow(ctx, rollout.id)) ?? rollout;
}

/** Points the pending agents of a batch at the rollout's version. */
async function startBatch(ctx: Ctx, r: RolloutRow, batch: number, now: Date): Promise<void> {
  const version = await getVersion(ctx, r.configId, r.version);
  const all = await targetsOf(ctx, r.id);
  const targets = all.filter((t) => t.batch === batch && t.status === 'pending');
  const agents = await agentsById(
    ctx,
    targets.map((t) => t.agentId),
  );
  const events: EventInput[] = [];
  let started = 0;
  for (const t of targets) {
    const a = agents.get(t.agentId);
    if (!a || !version) {
      await setTarget(ctx, t, { status: 'skipped', error: a ? 'The version no longer exists' : 'The agent was removed', finishedAt: now });
      continue;
    }
    const health = computeHealth(a, now.getTime());
    if (health === 'silent' || health === 'disconnected') {
      await setTarget(ctx, t, { status: 'skipped', error: `${FLEET_HEALTH_LABELS[health]} when its batch started`, finishedAt: now });
      events.push({ agentId: a.id, rolloutId: r.id, type: 'rollout_target_skipped', message: `${a.name} was skipped: ${FLEET_HEALTH_LABELS[health].toLowerCase()} when its batch started`, at: now });
      continue;
    }
    const previousVersionId = a.desiredVersionId;
    const previousHash = a.desiredHash;
    const hash = await assignVersion(ctx, a, version, now);
    await setTarget(ctx, t, {
      status: 'applying',
      hash,
      previousVersionId,
      previousHash,
      startedAt: now,
      hadData: Boolean(a.lastDataAt && now.getTime() - a.lastDataAt.getTime() < DATA_SILENT_MS),
      healthAtStart: health,
    });
    started++;
  }
  await setRollout(ctx, r, { currentBatch: batch, batchStartedAt: now }, now);
  const label = batch === 0 && hasCanary(all.length, r) ? 'Canary batch' : `Batch ${batch + 1} of ${r.batchCount}`;
  events.push({
    rolloutId: r.id,
    type: 'rollout_batch',
    message: `${label} started: ${plural(started, 'agent')} getting v${r.version}${targets.length > started ? `, ${targets.length - started} skipped` : ''}`,
    meta: { batch, started, skipped: targets.length - started },
    at: now,
  });
  await recordEvents(ctx, events);
}

/**
 * Puts an agent back on what it ran before the rollout, if it still runs the rollout's version.
 * Unmanaged OpAMP agents are told to drop the remote configuration (an empty offer).
 */
async function revertAgent(ctx: Ctx, t: TargetRow, a: AgentRow | undefined, rolloutVersionId: string | null, now: Date): Promise<boolean> {
  if (!a || !rolloutVersionId || a.desiredVersionId !== rolloutVersionId) return false;
  const previous = t.previousVersionId ? await versionById(ctx, t.previousVersionId) : null;
  if (previous) {
    await assignVersion(ctx, a, previous, now);
    return true;
  }
  const hash = a.source === 'opamp' ? EMPTY_HASH : null;
  await setDesired(ctx, a.id, null, hash, now);
  a.desiredVersionId = null;
  a.desiredHash = hash;
  return true;
}

async function failTarget(
  ctx: Ctx,
  r: RolloutRow,
  t: TargetRow,
  a: AgentRow,
  versionId: string,
  error: string,
  now: Date,
  events: EventInput[],
): Promise<void> {
  const reverted = r.strategy.autoRollback ? await revertAgent(ctx, t, a, versionId, now) : false;
  await setTarget(ctx, t, { status: reverted ? 'rolled_back' : 'failed', error: error.slice(0, 1000), finishedAt: now });
  events.push({
    agentId: a.id,
    rolloutId: r.id,
    type: 'rollout_target_failed',
    message: `${a.name} failed the rollout: ${error}${reverted ? '. It was put back on its previous configuration' : ''}`,
    meta: { batch: t.batch, reverted },
    at: now,
  });
}

/** Advances every running rollout (and keeps judging the in-flight agents of paused ones). */
export async function tickRollouts(ctx: Ctx, now = new Date()): Promise<void> {
  const rows = await ctx.db.select({ id: fleetRollouts.id }).from(fleetRollouts).where(inArray(fleetRollouts.status, ACTIVE_ROLLOUT));
  for (const { id } of rows) {
    try {
      await ctx.mutex.run(`fleet:rollout:${id}`, () => tickRollout(ctx, id, now));
    } catch (err) {
      ctx.log.warn(`fleet: rollout ${id} tick failed: ${errorMessage(err)}`);
    }
  }
}

export async function tickRollout(ctx: Ctx, id: string, now = new Date()): Promise<void> {
  const r = await getRolloutRow(ctx, id);
  if (!r || !ACTIVE_ROLLOUT.includes(r.status)) return;
  r.strategy = normalizeStrategy(r.strategy);
  if (r.status === 'running' && !r.batchStartedAt) {
    await startBatch(ctx, r, r.currentBatch, now);
    return;
  }
  const version = await getVersion(ctx, r.configId, r.version);
  const targets = await targetsOf(ctx, r.id);
  const live = targets.filter((t) => t.status === 'applying' || t.status === 'verifying');
  const agents = await agentsById(
    ctx,
    live.map((t) => t.agentId),
  );
  const s = r.strategy;
  const events: EventInput[] = [];
  const t0 = now.getTime();
  for (const t of live) {
    const a = agents.get(t.agentId);
    if (!a || !version) {
      await setTarget(ctx, t, { status: 'skipped', error: a ? 'The version no longer exists' : 'The agent was removed', finishedAt: now });
      continue;
    }
    if (a.desiredVersionId !== version.id) {
      await setTarget(ctx, t, { status: 'skipped', error: 'Its configuration was changed outside the rollout', finishedAt: now });
      continue;
    }
    const reported = a.remoteHash !== null && a.remoteHash === a.desiredHash;
    if (t.status === 'applying') {
      if (reported && a.remoteStatus === 'applied') {
        await setTarget(ctx, t, { status: 'verifying', appliedAt: now });
      } else if (reported && a.remoteStatus === 'failed') {
        await failTarget(ctx, r, t, a, version.id, `Rejected the configuration: ${a.remoteError || 'no reason given'}`, now, events);
      } else if (t0 - (t.startedAt?.getTime() ?? t0) > s.applyTimeoutSeconds * 1000) {
        await failTarget(ctx, r, t, a, version.id, `Did not apply the configuration within ${seconds(s.applyTimeoutSeconds)}`, now, events);
      }
      continue;
    }
    // verifying: the agent must stay healthy (and keep sending data) through the wait.
    const health = computeHealth(a, t0);
    const problems = componentProblems(a);
    const appliedAt = t.appliedAt?.getTime() ?? t0;
    if (reported && a.remoteStatus === 'failed') {
      await failTarget(ctx, r, t, a, version.id, `Rejected the configuration: ${a.remoteError || 'no reason given'}`, now, events);
    } else if (health === 'unhealthy') {
      await failTarget(ctx, r, t, a, version.id, `Unhealthy after the change${a.health.lastError ? `: ${a.health.lastError}` : problems[0] ? `: ${problems[0]}` : ''}`, now, events);
    } else if (health === 'silent' || health === 'disconnected') {
      await failTarget(ctx, r, t, a, version.id, `${FLEET_HEALTH_LABELS[health]} after the change`, now, events);
    } else if (health === 'degraded' && t.healthAtStart === 'healthy') {
      await failTarget(ctx, r, t, a, version.id, `Degraded after the change${problems.length ? `: ${problems.slice(0, 3).join('; ')}` : ''}`, now, events);
    } else if (t0 - appliedAt >= s.waitSeconds * 1000) {
      const sending = Boolean(a.lastDataAt && a.lastDataAt.getTime() >= appliedAt);
      if (s.requireData && t.hadData && !sending) {
        if (t0 - appliedAt >= s.waitSeconds * 1000 + DATA_GRACE_MS) {
          await failTarget(ctx, r, t, a, version.id, 'Stopped sending data after the change', now, events);
        }
      } else {
        await setTarget(ctx, t, { status: 'succeeded', finishedAt: now, error: null });
      }
    }
  }

  const failures = targets.filter((t) => isFailed(t.status)).length;
  if (r.status === 'running' && failures - r.acceptedFailures > s.maxFailures) {
    const first = targets.find((t) => isFailed(t.status) && t.error)?.error ?? '';
    const reason = `${plural(failures - r.acceptedFailures, 'agent')} failed (${s.maxFailures} allowed)${first ? `: ${first}` : ''}`;
    await setRollout(ctx, r, { status: 'paused', pausedReason: reason.slice(0, 1000) }, now);
    events.push({ rolloutId: r.id, type: 'rollout_paused', message: `Rollout paused automatically: ${reason}`, at: now });
  }
  if (r.status === 'running') {
    const batch = targets.filter((t) => t.batch === r.currentBatch);
    if (batch.every((t) => isTerminal(t.status))) {
      await recordEvents(ctx, events.splice(0));
      if (r.currentBatch + 1 < r.batchCount) await startBatch(ctx, r, r.currentBatch + 1, now);
      else await completeRollout(ctx, r, targets, now);
    }
  }
  await recordEvents(ctx, events);
}

async function completeRollout(ctx: Ctx, r: RolloutRow, targets: TargetRow[], now: Date): Promise<void> {
  const config = await findConfig(ctx, r.configId);
  const scoped = isScoped(r.selector);
  await setRollout(ctx, r, { status: 'completed', finishedAt: now, pausedReason: null }, now);
  // A rollout over the configuration's whole scope also decides what new agents get.
  if (config && !scoped) {
    await ctx.db.update(fleetConfigs).set({ deployedVersion: r.version, deployedAt: now, updatedAt: now }).where(eq(fleetConfigs.id, config.id));
  }
  const exclude = new Set(targets.filter((t) => t.status !== 'skipped').map((t) => t.agentId));
  const moved = config ? await convergeConfig(ctx, config.id, exclude, { scope: r.selector, version: r.version, now }) : 0;
  const ok = targets.filter((t) => t.status === 'succeeded').length;
  const bad = targets.filter((t) => isFailed(t.status)).length;
  const name = config?.name ?? 'configuration';
  const parts = [`${plural(ok, 'agent')} updated`];
  if (bad) parts.push(`${bad} failed`);
  if (moved) parts.push(`${moved} more assigned`);
  await recordEvents(ctx, [{ rolloutId: r.id, type: 'rollout_completed', message: `Rollout of ${name} v${r.version} completed: ${parts.join(', ')}`, meta: { ok, failed: bad, moved }, at: now }]);
  await recordChangeEvents(ctx, [
    {
      timestamp: now.getTime(),
      kind: 'config',
      title: `Fleet rollout completed: ${name} v${r.version}`,
      text: `${parts.join(', ')}.`,
      tags: { config: name, rollout: r.name, kind: config?.kind ?? '' },
      source: 'fleet',
      url: `/fleet/rollouts/${r.id}`,
      alertType: bad ? 'warning' : 'success',
      dedupKey: `fleet-rollout:${r.id}:completed`,
    },
  ]).catch((err) => ctx.log.warn(`fleet: recording a change event failed: ${errorMessage(err)}`));
}

export async function pauseRollout(ctx: Ctx, id: string, actor: RolloutActor, now = new Date()): Promise<RolloutRow> {
  return ctx.mutex.run(`fleet:rollout:${id}`, async () => {
    const r = await getRolloutRow(ctx, id);
    if (!r) throw notFound('Rollout');
    if (r.status !== 'running') throw conflict(`The rollout is ${r.status.replace('_', ' ')}`);
    await setRollout(ctx, r, { status: 'paused', pausedReason: `Paused by ${actor.name}` }, now);
    await recordEvents(ctx, [{ rolloutId: r.id, type: 'rollout_paused', actor: actor.name, message: `${actor.name} paused the rollout`, at: now }]);
    return r;
  });
}

/** Resumes a paused rollout; the failures so far count as accepted. */
export async function resumeRollout(ctx: Ctx, id: string, actor: RolloutActor, now = new Date()): Promise<RolloutRow> {
  return ctx.mutex.run(`fleet:rollout:${id}`, async () => {
    const r = await getRolloutRow(ctx, id);
    if (!r) throw notFound('Rollout');
    if (r.status !== 'paused') throw conflict(`The rollout is ${r.status.replace('_', ' ')}`);
    const failures = (await targetsOf(ctx, r.id)).filter((t) => isFailed(t.status)).length;
    await setRollout(ctx, r, { status: 'running', pausedReason: null, acceptedFailures: failures }, now);
    await recordEvents(ctx, [
      {
        rolloutId: r.id,
        type: 'rollout_resumed',
        actor: actor.name,
        message: `${actor.name} resumed the rollout${failures ? ` (accepting ${plural(failures, 'failed agent')})` : ''}`,
        at: now,
      },
    ]);
    return r;
  });
}

/** Stops a rollout and puts every agent it changed back on its previous configuration. */
export async function rollbackRollout(ctx: Ctx, id: string, actor: RolloutActor, now = new Date()): Promise<RolloutRow> {
  return ctx.mutex.run(`fleet:rollout:${id}`, async () => {
    const r = await getRolloutRow(ctx, id);
    if (!r) throw notFound('Rollout');
    if (!ACTIVE_ROLLOUT.includes(r.status)) throw conflict(`The rollout is ${r.status.replace('_', ' ')}; roll out the previous version instead`);
    const version = await getVersion(ctx, r.configId, r.version);
    const targets = await targetsOf(ctx, r.id);
    const agents = await agentsById(
      ctx,
      targets.map((t) => t.agentId),
    );
    let reverted = 0;
    for (const t of targets) {
      if (t.status === 'pending') {
        await setTarget(ctx, t, { status: 'skipped', error: 'The rollout was rolled back', finishedAt: now });
      } else if (t.status !== 'skipped' && t.status !== 'rolled_back') {
        if (await revertAgent(ctx, t, agents.get(t.agentId), version?.id ?? null, now)) reverted++;
        await setTarget(ctx, t, { status: 'rolled_back', error: t.error ?? `Rolled back by ${actor.name}`, finishedAt: t.finishedAt ?? now });
      }
    }
    await setRollout(ctx, r, { status: 'rolled_back', finishedAt: now, pausedReason: null }, now);
    const name = await configName(ctx, r.configId);
    await recordEvents(ctx, [
      { rolloutId: r.id, type: 'rollout_rolled_back', actor: actor.name, message: `${actor.name} rolled back the rollout; ${plural(reverted, 'agent')} put back on their previous configuration`, at: now },
    ]);
    await recordChangeEvents(ctx, [
      {
        timestamp: now.getTime(),
        kind: 'config',
        title: `Fleet rollout rolled back: ${name} v${r.version}`,
        text: `${actor.name} rolled back the rollout; ${plural(reverted, 'agent')} put back on their previous configuration.`,
        tags: { config: name, rollout: r.name },
        source: 'fleet',
        url: `/fleet/rollouts/${r.id}`,
        author: actor.name,
        alertType: 'warning',
        dedupKey: `fleet-rollout:${r.id}:rolled_back`,
      },
    ]).catch((err) => ctx.log.warn(`fleet: recording a change event failed: ${errorMessage(err)}`));
    return r;
  });
}

// ------------------------------------------------------------------------------ views

function rolloutDto(r: RolloutRow, config: { name: string; kind: string } | undefined, targets: Array<Pick<TargetRow, 'batch' | 'status'>>, names: Map<string, string>): FleetRollout {
  const counts: Partial<Record<FleetTargetStatus, number>> = {};
  const batches: FleetRolloutBatch[] = Array.from({ length: Math.max(r.batchCount, 0) }, (_, index) => ({ index, size: 0, state: 'waiting', counts: {} }));
  for (const t of targets) {
    const s = t.status as FleetTargetStatus;
    counts[s] = (counts[s] ?? 0) + 1;
    const b = batches[t.batch];
    if (!b) continue;
    b.size++;
    b.counts[s] = (b.counts[s] ?? 0) + 1;
  }
  for (const b of batches) {
    const done = Object.entries(b.counts).reduce((n, [s, c]) => n + (isTerminal(s) ? (c ?? 0) : 0), 0);
    const failed = (b.counts.failed ?? 0) + (b.counts.rolled_back ?? 0);
    if (b.index > r.currentBatch || (b.size > 0 && b.counts.pending === b.size)) b.state = 'waiting';
    else if (done === b.size) b.state = failed ? 'failed' : 'done';
    else b.state = 'running';
  }
  return {
    id: r.id,
    name: r.name,
    config: { id: r.configId, name: config?.name ?? 'Deleted configuration', version: r.version, kind: (config?.kind ?? 'collector') as FleetConfigKind },
    fromVersion: r.fromVersion,
    selector: r.selector,
    strategy: normalizeStrategy(r.strategy),
    status: r.status as FleetRolloutStatus,
    currentBatch: r.currentBatch,
    batches,
    total: targets.length,
    counts,
    pausedReason: r.pausedReason,
    createdBy: r.createdBy ? (names.get(r.createdBy) ?? null) : null,
    createdAt: r.createdAt.toISOString(),
    batchStartedAt: r.batchStartedAt?.toISOString() ?? null,
    finishedAt: r.finishedAt?.toISOString() ?? null,
  };
}

export async function listRollouts(ctx: Ctx, opts: { configId?: string; status?: string; limit?: number } = {}): Promise<FleetRollout[]> {
  const where: SQL[] = [];
  if (opts.configId) where.push(eq(fleetRollouts.configId, opts.configId));
  if (opts.status === 'active') where.push(inArray(fleetRollouts.status, ACTIVE_ROLLOUT));
  else if (opts.status) where.push(eq(fleetRollouts.status, opts.status));
  const rows = await ctx.db
    .select()
    .from(fleetRollouts)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(fleetRollouts.createdAt))
    .limit(Math.min(Math.max(opts.limit ?? 100, 1), 500));
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const targets = await ctx.db
    .select({ rolloutId: fleetRolloutTargets.rolloutId, batch: fleetRolloutTargets.batch, status: fleetRolloutTargets.status })
    .from(fleetRolloutTargets)
    .where(inArray(fleetRolloutTargets.rolloutId, ids));
  const byRollout = new Map<string, Array<{ batch: number; status: string }>>();
  for (const t of targets) {
    const list = byRollout.get(t.rolloutId) ?? [];
    list.push(t);
    byRollout.set(t.rolloutId, list);
  }
  const configs = new Map(
    (
      await ctx.db
        .select({ id: fleetConfigs.id, name: fleetConfigs.name, kind: fleetConfigs.kind })
        .from(fleetConfigs)
        .where(inArray(fleetConfigs.id, [...new Set(rows.map((r) => r.configId))]))
    ).map((c) => [c.id, c]),
  );
  const names = await userNames(
    ctx,
    rows.map((r) => r.createdBy),
  );
  return rows.map((r) => rolloutDto(r, configs.get(r.configId), byRollout.get(r.id) ?? [], names));
}

export async function rolloutDetail(ctx: Ctx, id: string): Promise<FleetRolloutDetail | null> {
  const r = await getRolloutRow(ctx, id);
  if (!r) return null;
  const [config] = await ctx.db.select({ name: fleetConfigs.name, kind: fleetConfigs.kind }).from(fleetConfigs).where(eq(fleetConfigs.id, r.configId));
  const targets = await targetsOf(ctx, r.id);
  const agents = await agentsById(
    ctx,
    targets.map((t) => t.agentId),
  );
  const prevIds = [...new Set(targets.map((t) => t.previousVersionId).filter((v): v is string => Boolean(v)))];
  const prev = new Map(
    prevIds.length
      ? (await ctx.db.select({ id: fleetConfigVersions.id, version: fleetConfigVersions.version }).from(fleetConfigVersions).where(inArray(fleetConfigVersions.id, prevIds))).map((v) => [
          v.id,
          v.version,
        ])
      : [],
  );
  const names = await userNames(ctx, [r.createdBy]);
  const now = Date.now();
  const order: Record<string, number> = { failed: 0, rolled_back: 1, applying: 2, verifying: 3, pending: 4, succeeded: 5, skipped: 6 };
  return {
    rollout: rolloutDto(r, config, targets, names),
    targets: targets
      .map((t) => {
        const a = agents.get(t.agentId);
        return {
          agentId: t.agentId,
          name: a?.name ?? 'Removed agent',
          kind: (a?.kind ?? 'agent') as FleetKind,
          host: a?.host ?? null,
          health: a ? computeHealth(a, now) : ('unknown' as FleetHealth),
          batch: t.batch,
          status: t.status as FleetTargetStatus,
          error: t.error,
          previousVersion: t.previousVersionId ? (prev.get(t.previousVersionId) ?? null) : null,
          startedAt: t.startedAt?.toISOString() ?? null,
          appliedAt: t.appliedAt?.toISOString() ?? null,
          finishedAt: t.finishedAt?.toISOString() ?? null,
        };
      })
      .sort((x, y) => x.batch - y.batch || (order[x.status] ?? 9) - (order[y.status] ?? 9) || x.name.localeCompare(y.name)),
    events: await listEvents(ctx, { rolloutId: r.id, limit: 200 }),
  };
}
