// Configuration templates and their versions, and which configuration each agent should run.
import { and, asc, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { fleetAgents, fleetConfigs, fleetConfigVersions, fleetRollouts, fleetRolloutTargets, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, notFound } from '../lib/util';
import {
  lineDiff,
  type DiffLine,
  type FleetConfigDetail,
  type FleetConfigKind,
  type FleetConfigState,
  type FleetConfigSummary,
  type FleetConfigVersion,
  type FleetRolloutStatus,
  type FleetSelector,
  type FleetValidation,
} from '../shared/fleet';
import {
  agentMatches,
  computeConfigState,
  configKindAccepts,
  isConfigurable,
  loadAgents,
  recordEvent,
  templateAgent,
  type AgentRow,
  type ConfigRow,
  type VersionRow,
} from './store';
import { renderTemplate, sha256hex, validateTemplate, versionHash } from './template';

export interface ConfigInput {
  name: string;
  description?: string;
  kind: FleetConfigKind;
  selector?: FleetSelector;
  variables?: Record<string, string>;
  priority?: number;
  body: string;
  message?: string;
}

export type ConfigPatch = Partial<Omit<ConfigInput, 'kind'>>;

export const ACTIVE_ROLLOUT = ['running', 'paused'];

export async function findConfig(ctx: Ctx, id: string): Promise<ConfigRow | null> {
  const [row] = await ctx.db.select().from(fleetConfigs).where(eq(fleetConfigs.id, id));
  return row ?? null;
}

export async function getVersion(ctx: Ctx, configId: string, version: number): Promise<VersionRow | null> {
  const [row] = await ctx.db
    .select()
    .from(fleetConfigVersions)
    .where(and(eq(fleetConfigVersions.configId, configId), eq(fleetConfigVersions.version, version)));
  return row ?? null;
}

export async function versionById(ctx: Ctx, id: string): Promise<VersionRow | null> {
  const [row] = await ctx.db.select().from(fleetConfigVersions).where(eq(fleetConfigVersions.id, id));
  return row ?? null;
}

export async function activeRollout(ctx: Ctx, configId: string): Promise<{ id: string; name: string; status: FleetRolloutStatus } | null> {
  const [row] = await ctx.db
    .select({ id: fleetRollouts.id, name: fleetRollouts.name, status: fleetRollouts.status })
    .from(fleetRollouts)
    .where(and(eq(fleetRollouts.configId, configId), inArray(fleetRollouts.status, ACTIVE_ROLLOUT)))
    .limit(1);
  return row ? { ...row, status: row.status as FleetRolloutStatus } : null;
}

/** Agents that are targets of a running or paused rollout. */
export async function busyAgents(ctx: Ctx): Promise<Set<string>> {
  const rows = await ctx.db
    .select({ id: fleetRolloutTargets.agentId })
    .from(fleetRolloutTargets)
    .innerJoin(fleetRollouts, eq(fleetRollouts.id, fleetRolloutTargets.rolloutId))
    .where(inArray(fleetRollouts.status, ACTIVE_ROLLOUT));
  return new Set(rows.map((r) => r.id));
}

/** The configuration rendered for one agent and its hash. */
export function renderFor(v: Pick<VersionRow, 'body' | 'variables'>, a: AgentRow): { text: string; hash: string } {
  const { text } = renderTemplate(v.body, v.variables, templateAgent(a));
  return { text, hash: sha256hex(text) };
}

// ------------------------------------------------------------------------------ CRUD

async function assertNameFree(ctx: Ctx, name: string, exceptId?: string): Promise<void> {
  const [row] = await ctx.db.select({ id: fleetConfigs.id }).from(fleetConfigs).where(eq(fleetConfigs.name, name));
  if (row && row.id !== exceptId) throw conflict(`A configuration named "${name}" already exists`);
}

export async function createConfig(ctx: Ctx, input: ConfigInput, userId: string | null): Promise<{ config: ConfigRow; validation: FleetValidation }> {
  await assertNameFree(ctx, input.name);
  const variables = input.variables ?? {};
  const validation = validateTemplate(input.kind, input.body, variables);
  const config = await ctx.db.transaction(async (tx) => {
    const [config] = await tx
      .insert(fleetConfigs)
      .values({
        name: input.name,
        description: input.description ?? '',
        kind: input.kind,
        selector: input.selector ?? {},
        variables,
        priority: input.priority ?? 0,
        currentVersion: 1,
        createdBy: userId,
      })
      .returning();
    await tx.insert(fleetConfigVersions).values({
      configId: config!.id,
      version: 1,
      body: input.body,
      variables,
      hash: versionHash(input.body, variables),
      message: input.message?.trim() || 'Initial version',
      valid: validation.valid,
      issues: validation.issues,
      createdBy: userId,
    });
    return config!;
  });
  return { config, validation };
}

/** Updates metadata in place; a changed template or variables become a new version. */
export async function updateConfig(
  ctx: Ctx,
  id: string,
  patch: ConfigPatch,
  userId: string | null,
): Promise<{ config: ConfigRow; validation: FleetValidation; newVersion: number | null }> {
  return ctx.mutex.run(`fleet:config:${id}`, async () => {
    const config = await findConfig(ctx, id);
    if (!config) throw notFound('Configuration');
    if (patch.name !== undefined && patch.name !== config.name) await assertNameFree(ctx, patch.name, id);
    const current = await getVersion(ctx, id, config.currentVersion);
    if (!current) throw notFound('Configuration version');
    const body = patch.body ?? current.body;
    const variables = patch.variables ?? current.variables;
    const validation = validateTemplate(config.kind as FleetConfigKind, body, variables);
    const hash = versionHash(body, variables);
    const changed = hash !== current.hash;
    const next = config.currentVersion + 1;
    const updated = await ctx.db.transaction(async (tx) => {
      if (changed) {
        await tx.insert(fleetConfigVersions).values({
          configId: id,
          version: next,
          body,
          variables,
          hash,
          message: patch.message?.trim() || `Version ${next}`,
          valid: validation.valid,
          issues: validation.issues,
          createdBy: userId,
        });
      }
      const [row] = await tx
        .update(fleetConfigs)
        .set({
          name: patch.name ?? config.name,
          description: patch.description ?? config.description,
          selector: patch.selector ?? config.selector,
          priority: patch.priority ?? config.priority,
          variables,
          currentVersion: changed ? next : config.currentVersion,
          updatedAt: new Date(),
        })
        .where(eq(fleetConfigs.id, id))
        .returning();
      return row!;
    });
    return { config: updated, validation, newVersion: changed ? next : null };
  });
}

/** Deletes a configuration; its agents keep what they run but are no longer managed. */
export async function deleteConfig(ctx: Ctx, id: string): Promise<ConfigRow> {
  const config = await findConfig(ctx, id);
  if (!config) throw notFound('Configuration');
  const active = await activeRollout(ctx, id);
  if (active) throw conflict(`Rollout "${active.name}" is still ${active.status}; roll it back or let it finish first`);
  const versionIds = (await ctx.db.select({ id: fleetConfigVersions.id }).from(fleetConfigVersions).where(eq(fleetConfigVersions.configId, id))).map((v) => v.id);
  await ctx.db.transaction(async (tx) => {
    if (versionIds.length) {
      await tx
        .update(fleetAgents)
        .set({ desiredVersionId: null, desiredHash: null, desiredAt: null, baselineEffectiveHash: null, updatedAt: new Date() })
        .where(inArray(fleetAgents.desiredVersionId, versionIds));
    }
    await tx.delete(fleetConfigs).where(eq(fleetConfigs.id, id));
  });
  return config;
}

// ------------------------------------------------------------------------------ views

export function versionDto(v: VersionRow, names: Map<string, string>, withBody = false): FleetConfigVersion {
  return {
    version: v.version,
    hash: v.hash,
    message: v.message,
    valid: v.valid,
    issues: v.issues,
    createdBy: v.createdBy ? (names.get(v.createdBy) ?? null) : null,
    createdAt: v.createdAt.toISOString(),
    ...(withBody ? { body: v.body, variables: v.variables } : {}),
  };
}

export async function userNames(ctx: Ctx, ids: Array<string | null>): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter((i): i is string => Boolean(i)))];
  if (!list.length) return new Map();
  const rows = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, list));
  return new Map(rows.map((r) => [r.id, r.name]));
}

export async function configSummaries(ctx: Ctx, only?: string): Promise<FleetConfigSummary[]> {
  const configs = only ? await ctx.db.select().from(fleetConfigs).where(eq(fleetConfigs.id, only)) : await ctx.db.select().from(fleetConfigs).orderBy(asc(fleetConfigs.name));
  if (!configs.length) return [];
  const agents = await loadAgents(ctx);
  const versions = await ctx.db
    .select({ id: fleetConfigVersions.id, configId: fleetConfigVersions.configId })
    .from(fleetConfigVersions)
    .where(
      inArray(
        fleetConfigVersions.configId,
        configs.map((c) => c.id),
      ),
    );
  const versionConfig = new Map(versions.map((v) => [v.id, v.configId]));
  const rollouts = await ctx.db
    .select({ id: fleetRollouts.id, name: fleetRollouts.name, status: fleetRollouts.status, configId: fleetRollouts.configId })
    .from(fleetRollouts)
    .where(inArray(fleetRollouts.status, ACTIVE_ROLLOUT));
  const now = Date.now();
  return configs.map((c) => {
    const states: Partial<Record<FleetConfigState, number>> = {};
    let matching = 0;
    for (const a of agents) {
      if (configKindAccepts(c.kind, a.kind) && agentMatches(a, c.selector)) matching++;
      if (a.desiredVersionId && versionConfig.get(a.desiredVersionId) === c.id) {
        const s = computeConfigState(a, now);
        states[s] = (states[s] ?? 0) + 1;
      }
    }
    const r = rollouts.find((x) => x.configId === c.id);
    return {
      id: c.id,
      name: c.name,
      description: c.description,
      kind: c.kind as FleetConfigKind,
      selector: c.selector,
      variables: c.variables,
      priority: c.priority,
      currentVersion: c.currentVersion,
      deployedVersion: c.deployedVersion,
      deployedAt: c.deployedAt?.toISOString() ?? null,
      matching,
      states,
      activeRollout: r ? { id: r.id, name: r.name, status: r.status as FleetRolloutStatus } : null,
      createdAt: c.createdAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
    };
  });
}

export async function configDetail(ctx: Ctx, id: string): Promise<FleetConfigDetail | null> {
  const [summary] = await configSummaries(ctx, id);
  if (!summary) return null;
  const versions = await ctx.db.select().from(fleetConfigVersions).where(eq(fleetConfigVersions.configId, id)).orderBy(desc(fleetConfigVersions.version));
  const names = await userNames(
    ctx,
    versions.map((v) => v.createdBy),
  );
  const current = versions.find((v) => v.version === summary.currentVersion);
  return { config: summary, body: current?.body ?? '', versions: versions.map((v) => versionDto(v, names)) };
}

export async function versionDetail(ctx: Ctx, configId: string, version: number): Promise<FleetConfigVersion | null> {
  const v = await getVersion(ctx, configId, version);
  if (!v) return null;
  return versionDto(v, await userNames(ctx, [v.createdBy]), true);
}

export interface ConfigDiff {
  from: number;
  to: number;
  lines: DiffLine[];
  variables: Array<{ name: string; before: string | null; after: string | null }>;
}

export async function diffVersions(ctx: Ctx, configId: string, from: number, to: number): Promise<ConfigDiff> {
  const [a, b] = await Promise.all([getVersion(ctx, configId, from), getVersion(ctx, configId, to)]);
  if (!a || !b) throw notFound('Configuration version');
  const names = [...new Set([...Object.keys(a.variables), ...Object.keys(b.variables)])].sort();
  return {
    from,
    to,
    lines: lineDiff(a.body, b.body),
    variables: names
      .map((name) => ({ name, before: a.variables[name] ?? null, after: b.variables[name] ?? null }))
      .filter((v) => v.before !== v.after),
  };
}

/** Matching agents for a selector of a configuration kind (for previews and rollout plans). */
export async function matchingAgents(ctx: Ctx, kind: FleetConfigKind, selector: FleetSelector | null | undefined): Promise<AgentRow[]> {
  const kinds = new Set<string>(['collector', 'agent', 'runner', 'sdk'].filter((k) => configKindAccepts(kind, k)));
  return (await loadAgents(ctx)).filter((a) => kinds.has(a.kind) && agentMatches(a, selector));
}

// ------------------------------------------------------------------------------ assignment

/** Points an agent at a configuration version; OpAMP delivers it on the agent's next poll. */
export async function assignVersion(ctx: Ctx, a: AgentRow, v: VersionRow, now = new Date()): Promise<string> {
  const { hash } = renderFor(v, a);
  const changed = hash !== a.desiredHash;
  await ctx.db
    .update(fleetAgents)
    .set({ desiredVersionId: v.id, desiredHash: hash, ...(changed ? { desiredAt: now } : {}), updatedAt: now })
    .where(eq(fleetAgents.id, a.id));
  a.desiredVersionId = v.id;
  a.desiredHash = hash;
  if (changed) a.desiredAt = now;
  return hash;
}

/** Sets an explicit desired state (used by rollbacks); `hash` may be the empty-configuration hash. */
export async function setDesired(ctx: Ctx, agentId: string, versionId: string | null, hash: string | null, now = new Date()): Promise<void> {
  await ctx.db
    .update(fleetAgents)
    .set({ desiredVersionId: versionId, desiredHash: hash, desiredAt: hash ? now : null, updatedAt: now })
    .where(eq(fleetAgents.id, agentId));
}

/**
 * Gives a configurable agent without a configuration the deployed version of the highest-priority
 * configuration that matches it. Returns the configuration name, or null.
 */
export async function autoAssign(ctx: Ctx, a: AgentRow, configs?: ConfigRow[], now = new Date()): Promise<string | null> {
  if (a.desiredHash || !isConfigurable(a)) return null;
  const candidates = (configs ?? (await ctx.db.select().from(fleetConfigs).where(isNotNull(fleetConfigs.deployedVersion))))
    .filter((c) => c.deployedVersion !== null && configKindAccepts(c.kind, a.kind) && agentMatches(a, c.selector))
    .sort((x, y) => y.priority - x.priority || x.createdAt.getTime() - y.createdAt.getTime());
  for (const c of candidates) {
    const v = await getVersion(ctx, c.id, c.deployedVersion!);
    if (!v?.valid) continue;
    await assignVersion(ctx, a, v, now);
    await recordEvent(ctx, { agentId: a.id, type: 'config_assigned', message: `Assigned ${c.name} v${v.version} (matches its selector)`, meta: { configId: c.id, version: v.version }, at: now });
    return c.name;
  }
  return null;
}

/**
 * After a rollout completes: agents in its scope that weren't part of it (they appeared later, were
 * offline, or ran an older version) move to the rolled-out version. `scope` is the rollout's own
 * selector, so a rollout limited to staging never moves production agents.
 */
export async function convergeConfig(
  ctx: Ctx,
  configId: string,
  exclude: Set<string>,
  opts: { scope?: FleetSelector | null; version?: number; now?: Date } = {},
): Promise<number> {
  const now = opts.now ?? new Date();
  const config = await findConfig(ctx, configId);
  const target = opts.version ?? config?.deployedVersion;
  if (!config || !target) return 0;
  const version = await getVersion(ctx, configId, target);
  if (!version?.valid) return 0;
  const own = new Set(
    (await ctx.db.select({ id: fleetConfigVersions.id }).from(fleetConfigVersions).where(eq(fleetConfigVersions.configId, configId))).map((v) => v.id),
  );
  const busy = await busyAgents(ctx);
  let moved = 0;
  for (const a of await loadAgents(ctx)) {
    if (exclude.has(a.id) || busy.has(a.id) || !isConfigurable(a)) continue;
    if (!configKindAccepts(config.kind, a.kind) || !agentMatches(a, config.selector) || !agentMatches(a, opts.scope)) continue;
    if (!a.desiredHash) {
      if (await autoAssign(ctx, a, undefined, now)) moved++;
    } else if (a.desiredVersionId && own.has(a.desiredVersionId) && a.desiredVersionId !== version.id) {
      await assignVersion(ctx, a, version, now);
      await recordEvent(ctx, {
        agentId: a.id,
        type: 'config_assigned',
        message: `Moved to ${config.name} v${version.version} after its rollout completed`,
        meta: { configId, version: version.version },
        at: now,
      });
      moved++;
    }
  }
  return moved;
}

/** Renders a template (saved or edited) for one agent, or a sample agent. */
export async function previewConfig(
  ctx: Ctx,
  config: ConfigRow,
  input: { agentId?: string; body?: string; variables?: Record<string, string>; version?: number },
): Promise<{ text: string; hash: string; missing: string[]; agent: { id: string; name: string } | null; validation: FleetValidation }> {
  let body = input.body;
  let variables = input.variables;
  if (body === undefined || variables === undefined) {
    const v = await getVersion(ctx, config.id, input.version ?? config.currentVersion);
    if (!v) throw notFound('Configuration version');
    body ??= v.body;
    variables ??= v.variables;
  }
  let agent: AgentRow | null = null;
  if (input.agentId) {
    const [row] = await ctx.db.select().from(fleetAgents).where(eq(fleetAgents.id, input.agentId));
    if (!row) throw notFound('Agent');
    if (!configKindAccepts(config.kind, row.kind)) throw badRequest(`${row.name} is a ${row.kind}; this configuration is for ${config.kind}`);
    agent = row;
  }
  const { text, missing } = renderTemplate(body, variables, agent ? templateAgent(agent) : {});
  return {
    text,
    hash: sha256hex(text),
    missing,
    agent: agent ? { id: agent.id, name: agent.name } : null,
    validation: validateTemplate(config.kind as FleetConfigKind, body, variables),
  };
}
