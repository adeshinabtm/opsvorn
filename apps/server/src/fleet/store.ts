// Fleet inventory: agent rows, their computed health and configuration state, the API shape and
// the event log.
import { and, desc, eq, inArray, lt, type SQL } from 'drizzle-orm';
import { fleetAgents, fleetConfigs, fleetConfigVersions, fleetEvents, fleetRollouts, fleetRolloutTargets, fleetTargets } from '../db/schema';
import type { Ctx } from '../engine/context';
import {
  FLEET_CONFIG_KIND_AGENTS,
  matchesSelector,
  targetKey,
  versionLag,
  type FleetAgent,
  type FleetAgentDetail,
  type FleetAgentList,
  type FleetConfigKind,
  type FleetConfigRef,
  type FleetConfigState,
  type FleetEvent,
  type FleetHealth,
  type FleetKind,
  type FleetRemoteStatus,
  type FleetRolloutStatus,
  type FleetSelector,
  type FleetSource,
  type FleetTargetStatus,
  type SelectorSubject,
} from '../shared/fleet';
import { AgentCapabilities, capabilityNames } from './opamp-proto';
import { EMPTY_HASH, renderTemplate, type TemplateAgent } from './template';

export type AgentRow = typeof fleetAgents.$inferSelect;
export type ConfigRow = typeof fleetConfigs.$inferSelect;
export type VersionRow = typeof fleetConfigVersions.$inferSelect;
export type RolloutRow = typeof fleetRollouts.$inferSelect;
export type TargetRow = typeof fleetRolloutTargets.$inferSelect;

/** OpAMP agents poll every 30 seconds by default; runners every few seconds. */
export const HEARTBEAT_SILENT_MS = 3 * 60_000;
/** SDKs and shippers are only known from their data. */
export const DATA_SILENT_MS = 15 * 60_000;
/** An agent that keeps talking to Opsvorn without taking its configuration this long has drifted. */
export const DRIFT_GRACE_MS = 10 * 60_000;
/** A configuration offered to an agent is not offered again before this, unless it reconnects. */
export const OFFER_RETRY_MS = 5 * 60_000;
export const EVENT_RETENTION_MS = 30 * 24 * 3600_000;

export const CONFIG_KIND_AGENTS = FLEET_CONFIG_KIND_AGENTS;

export const configKindAccepts = (kind: string, agentKind: string) => (CONFIG_KIND_AGENTS[kind as FleetConfigKind] ?? []).includes(agentKind as FleetKind);

export function isConfigurable(a: Pick<AgentRow, 'capabilities'>): boolean {
  return (Number(a.capabilities) & AgentCapabilities.AcceptsRemoteConfig) !== 0;
}

/** Commands waiting for the agent's next OpAMP poll ('restart', 'resend'), stored comma-separated. */
export type PendingCommand = 'restart' | 'resend';

export const hasCommand = (a: Pick<AgentRow, 'pendingCommand'>, command: PendingCommand) => (a.pendingCommand ?? '').split(',').includes(command);

export function withCommand(current: string | null, command: PendingCommand, on: boolean): string | null {
  const set = new Set((current ?? '').split(',').filter(Boolean));
  if (on) set.add(command);
  else set.delete(command);
  return set.size ? [...set].sort().join(',') : null;
}

/** Heartbeat-based kinds (OpAMP agents and runners) versus data-based ones (SDKs, shippers). */
const heartbeats = (a: Pick<AgentRow, 'source'>) => a.source === 'opamp' || a.source === 'runner';

export function componentProblems(a: Pick<AgentRow, 'health'>): string[] {
  const out: string[] = [];
  for (const [name, c] of Object.entries(a.health.components ?? {})) {
    if (!c.healthy) out.push(c.lastError ? `${name}: ${c.lastError}` : `${name}: ${c.status || 'unhealthy'}`);
  }
  return out;
}

/** The last time anything was heard from the agent (heartbeat or data). */
export function lastActivity(a: Pick<AgentRow, 'source' | 'lastSeenAt' | 'lastDataAt'>): number {
  const seen = a.lastSeenAt.getTime();
  return heartbeats(a) ? seen : Math.max(a.lastDataAt?.getTime() ?? 0, seen);
}

export function computeHealth(a: AgentRow, now = Date.now()): FleetHealth {
  if (heartbeats(a)) {
    if (a.source === 'opamp' && !a.connected && a.disconnectedAt) return 'disconnected';
    if (now - a.lastSeenAt.getTime() > HEARTBEAT_SILENT_MS) return 'silent';
    if (a.healthy === false) return 'unhealthy';
    if (a.remoteStatus === 'failed' || componentProblems(a).length) return 'degraded';
    return 'healthy';
  }
  if (now - lastActivity(a) > DATA_SILENT_MS) return 'silent';
  if (a.remoteStatus === 'failed') return 'degraded';
  return 'healthy';
}

/** Whether the agent is being told to drop Opsvorn's configuration. */
export const isRemoval = (a: Pick<AgentRow, 'desiredHash' | 'desiredVersionId'>) => a.desiredHash === EMPTY_HASH && !a.desiredVersionId;

export function computeConfigState(a: AgentRow, now = Date.now()): FleetConfigState {
  if (!a.desiredHash) return isConfigurable(a) ? 'unmanaged' : 'unsupported';
  if (a.remoteHash === a.desiredHash) {
    if (a.remoteStatus === 'failed') return 'failed';
    if (a.remoteStatus === 'applying') return 'applying';
    if (isRemoval(a)) return 'unmanaged';
    if (a.baselineEffectiveHash && a.effectiveConfigHash && a.effectiveConfigHash !== a.baselineEffectiveHash) return 'drifted';
    return 'applied';
  }
  const since = a.desiredAt?.getTime() ?? 0;
  if (since && a.lastSeenAt.getTime() - since > DRIFT_GRACE_MS && now - since > DRIFT_GRACE_MS) return 'drifted';
  return 'pending';
}

export function subjectOf(a: AgentRow): SelectorSubject {
  return { kind: a.kind, name: a.name, env: a.env, host: a.host, service: a.service, version: a.version, tags: a.tags, attributes: a.attributes };
}

export const agentMatches = (a: AgentRow, s: FleetSelector | null | undefined) => matchesSelector(subjectOf(a), s);

export function templateAgent(a: AgentRow): TemplateAgent {
  return { id: a.id, name: a.name, host: a.host, env: a.env, version: a.version, os: a.os, arch: a.arch, service: a.service, kind: a.kind };
}

// ------------------------------------------------------------------------------ events

export interface EventInput {
  agentId?: string | null;
  rolloutId?: string | null;
  type: string;
  message: string;
  actor?: string | null;
  meta?: Record<string, unknown>;
  at?: Date;
}

export async function recordEvents(ctx: Ctx, events: EventInput[]): Promise<void> {
  if (!events.length) return;
  for (let i = 0; i < events.length; i += 500) {
    await ctx.db.insert(fleetEvents).values(
      events.slice(i, i + 500).map((e) => ({
        agentId: e.agentId ?? null,
        rolloutId: e.rolloutId ?? null,
        type: e.type,
        message: e.message.slice(0, 2000),
        actor: e.actor ?? null,
        meta: e.meta ?? {},
        at: e.at ?? new Date(),
      })),
    );
  }
}

export const recordEvent = (ctx: Ctx, e: EventInput) => recordEvents(ctx, [e]);

export async function listEvents(
  ctx: Ctx,
  opts: { agentId?: string; rolloutId?: string; type?: string; before?: number; limit?: number } = {},
): Promise<FleetEvent[]> {
  const where: SQL[] = [];
  if (opts.agentId) where.push(eq(fleetEvents.agentId, opts.agentId));
  if (opts.rolloutId) where.push(eq(fleetEvents.rolloutId, opts.rolloutId));
  if (opts.type) where.push(eq(fleetEvents.type, opts.type));
  if (opts.before) where.push(lt(fleetEvents.id, opts.before));
  const rows = await ctx.db
    .select({ e: fleetEvents, name: fleetAgents.name })
    .from(fleetEvents)
    .leftJoin(fleetAgents, eq(fleetAgents.id, fleetEvents.agentId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(fleetEvents.id))
    .limit(Math.min(Math.max(opts.limit ?? 100, 1), 1000));
  return rows.map(({ e, name }) => ({
    id: e.id,
    at: e.at.toISOString(),
    agentId: e.agentId,
    agentName: name ?? null,
    rolloutId: e.rolloutId,
    type: e.type,
    message: e.message,
    actor: e.actor,
    meta: e.meta,
  }));
}

// ------------------------------------------------------------------------------ API shape

export interface AgentLookups {
  now: number;
  /** Configuration version id -> configuration reference. */
  versions: Map<string, FleetConfigRef>;
  /** Upgrade target key -> version. */
  targets: Map<string, string>;
}

export async function loadLookups(ctx: Ctx, agents: AgentRow[], now = Date.now()): Promise<AgentLookups> {
  const ids = [...new Set(agents.map((a) => a.desiredVersionId).filter((v): v is string => Boolean(v)))];
  const versions = new Map<string, FleetConfigRef>();
  for (let i = 0; i < ids.length; i += 1000) {
    const rows = await ctx.db
      .select({ id: fleetConfigVersions.id, configId: fleetConfigVersions.configId, version: fleetConfigVersions.version, name: fleetConfigs.name })
      .from(fleetConfigVersions)
      .innerJoin(fleetConfigs, eq(fleetConfigs.id, fleetConfigVersions.configId))
      .where(inArray(fleetConfigVersions.id, ids.slice(i, i + 1000)));
    for (const r of rows) versions.set(r.id, { id: r.configId, name: r.name, version: r.version });
  }
  const targets = new Map((await ctx.db.select({ key: fleetTargets.key, version: fleetTargets.version }).from(fleetTargets)).map((t) => [t.key, t.version]));
  return { now, versions, targets };
}

export function agentDto(a: AgentRow, l: AgentLookups): FleetAgent {
  const target = l.targets.get(targetKey(a)) ?? null;
  const health = computeHealth(a, l.now);
  return {
    id: a.id,
    key: a.key,
    kind: a.kind as FleetKind,
    source: a.source as FleetSource,
    instanceUid: a.instanceUid,
    name: a.name,
    version: a.version,
    host: a.host,
    os: a.os,
    arch: a.arch,
    env: a.env,
    service: a.service,
    tags: a.tags,
    attributes: a.attributes,
    capabilities: capabilityNames(Number(a.capabilities)),
    health,
    healthReport: a.health,
    healthChangedAt: a.healthChangedAt?.toISOString() ?? null,
    configState: computeConfigState(a, l.now),
    config: a.desiredVersionId ? (l.versions.get(a.desiredVersionId) ?? null) : null,
    desiredHash: a.desiredHash,
    remoteHash: a.remoteHash,
    remoteStatus: (a.remoteStatus as FleetRemoteStatus | null) ?? null,
    remoteError: a.remoteError,
    effectiveConfigHash: a.effectiveConfigHash,
    packages: a.packages,
    signals: a.signals,
    lastDataAt: a.lastDataAt?.toISOString() ?? null,
    targetVersion: target,
    versionLag: versionLag(a.version, target),
    pendingRestart: hasCommand(a, 'restart'),
    pendingResend: hasCommand(a, 'resend'),
    connected: health !== 'silent' && health !== 'disconnected' && (a.source !== 'opamp' || a.connected),
    firstSeenAt: a.firstSeenAt.toISOString(),
    lastSeenAt: new Date(lastActivity(a)).toISOString(),
  };
}

export interface AgentFilters {
  kind?: string;
  health?: string;
  configState?: string;
  env?: string;
  q?: string;
  /** Configuration id. */
  config?: string;
  limit?: number;
}

export async function loadAgents(ctx: Ctx, where?: SQL): Promise<AgentRow[]> {
  return ctx.db.select().from(fleetAgents).where(where).orderBy(fleetAgents.name).limit(20_000);
}

export async function listAgents(ctx: Ctx, f: AgentFilters = {}): Promise<FleetAgentList> {
  const rows = await loadAgents(ctx, f.kind ? eq(fleetAgents.kind, f.kind) : undefined);
  const lookups = await loadLookups(ctx, rows);
  const q = f.q?.trim().toLowerCase();
  const all = rows.map((r) => agentDto(r, lookups));
  const agents = all.filter((a) => {
    if (f.health && a.health !== f.health) return false;
    if (f.configState && a.configState !== f.configState) return false;
    if (f.env && (a.env ?? '') !== f.env) return false;
    if (f.config && a.config?.id !== f.config) return false;
    if (q) {
      const hay = [a.name, a.host, a.service, a.version, a.env, a.instanceUid, ...Object.values(a.tags)].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const configs = await ctx.db.select({ id: fleetConfigs.id, name: fleetConfigs.name, version: fleetConfigs.currentVersion }).from(fleetConfigs).orderBy(fleetConfigs.name);
  return {
    agents: agents.slice(0, Math.min(Math.max(f.limit ?? 5000, 1), 20_000)),
    facets: {
      envs: [...new Set(all.map((a) => a.env).filter((e): e is string => Boolean(e)))].sort(),
      versions: [...new Set(all.map((a) => a.version).filter((v): v is string => Boolean(v)))].sort(),
      configs,
    },
  };
}

export async function getAgent(ctx: Ctx, id: string): Promise<AgentRow | null> {
  const [row] = await ctx.db.select().from(fleetAgents).where(eq(fleetAgents.id, id));
  return row ?? null;
}

/** The configuration Opsvorn wants the agent to run, rendered for it. */
export async function desiredConfigText(ctx: Ctx, a: AgentRow): Promise<string | null> {
  if (!a.desiredVersionId) return a.desiredHash === EMPTY_HASH ? '' : null;
  const [v] = await ctx.db.select().from(fleetConfigVersions).where(eq(fleetConfigVersions.id, a.desiredVersionId));
  return v ? renderTemplate(v.body, v.variables, templateAgent(a)).text : null;
}

export async function agentDetail(ctx: Ctx, id: string): Promise<FleetAgentDetail | null> {
  const a = await getAgent(ctx, id);
  if (!a) return null;
  const lookups = await loadLookups(ctx, [a]);
  const rollouts = await ctx.db
    .select({ id: fleetRollouts.id, name: fleetRollouts.name, status: fleetRollouts.status, targetStatus: fleetRolloutTargets.status, batch: fleetRolloutTargets.batch })
    .from(fleetRolloutTargets)
    .innerJoin(fleetRollouts, eq(fleetRollouts.id, fleetRolloutTargets.rolloutId))
    .where(eq(fleetRolloutTargets.agentId, id))
    .orderBy(desc(fleetRollouts.createdAt))
    .limit(20);
  return {
    agent: agentDto(a, lookups),
    effectiveConfig: a.effectiveConfig,
    desiredConfig: await desiredConfigText(ctx, a),
    events: await listEvents(ctx, { agentId: id, limit: 50 }),
    rollouts: rollouts.map((r) => ({ ...r, status: r.status as FleetRolloutStatus, targetStatus: r.targetStatus as FleetTargetStatus })),
  };
}
