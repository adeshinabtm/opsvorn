// Agent health tracking and fleet alert rules: an agent that turns unhealthy, goes quiet, falls behind
// its target version or drifts from its configuration can page a service or post to channels.
import { and, eq, inArray } from 'drizzle-orm';
import { channels, fleetAgents, fleetAlertRules, fleetAlertStates, fleetTargets, services } from '../db/schema';
import { createAlert, resolveServiceAlerts } from '../engine/alerts';
import type { Ctx } from '../engine/context';
import { badRequest, errorMessage, notFound } from '../lib/util';
import { noticeMessage, notifyChannels } from '../notify/send';
import {
  describeSelector,
  FLEET_HEALTH_LABELS,
  FLEET_KIND_LABELS,
  FLEET_RULE_THRESHOLDS,
  FLEET_RULE_TYPE_LABELS,
  FLEET_RULE_TYPES,
  targetKey,
  versionLag,
  type FleetAlertRule,
  type FleetHealth,
  type FleetKind,
  type FleetRuleType,
  type FleetSelector,
} from '../shared/fleet';
import type { Severity } from '../shared/types';
import { agentMatches, componentProblems, computeConfigState, computeHealth, lastActivity, loadAgents, recordEvents, type AgentRow, type EventInput } from './store';

type RuleRow = typeof fleetAlertRules.$inferSelect;
type StateRow = typeof fleetAlertStates.$inferSelect;

const SOURCE = 'fleet';

function ago(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 120) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hours`;
  return `${Math.round(h / 24)} days`;
}

// ------------------------------------------------------------------------------ health

function healthMessage(a: AgentRow, from: FleetHealth, to: FleetHealth, now: number): string {
  switch (to) {
    case 'healthy':
      return `${a.name} recovered (was ${FLEET_HEALTH_LABELS[from].toLowerCase()})`;
    case 'unhealthy':
      return `${a.name} is unhealthy${a.health.lastError ? `: ${a.health.lastError}` : ''}`;
    case 'degraded': {
      if (a.remoteStatus === 'failed') return `${a.name} is degraded: it rejected its configuration${a.remoteError ? ` (${a.remoteError})` : ''}`;
      const problems = componentProblems(a);
      return `${a.name} is degraded${problems.length ? `: ${problems.slice(0, 3).join('; ')}` : ''}`;
    }
    case 'silent':
      return `${a.name} went silent (nothing heard for ${ago(now - lastActivity(a))})`;
    case 'disconnected':
      return `${a.name} disconnected`;
    default:
      return `${a.name}'s health is unknown`;
  }
}

/** Stores each agent's computed health and records the transitions. Returns how many changed. */
export async function refreshHealth(ctx: Ctx, now = Date.now()): Promise<number> {
  const events: EventInput[] = [];
  const at = new Date(now);
  let changed = 0;
  for (const a of await loadAgents(ctx)) {
    const health = computeHealth(a, now);
    if (health === a.healthState) continue;
    await ctx.db.update(fleetAgents).set({ healthState: health, healthChangedAt: at }).where(eq(fleetAgents.id, a.id));
    changed++;
    const from = a.healthState as FleetHealth;
    if (from === 'unknown' && health === 'healthy') continue;
    events.push({ agentId: a.id, type: 'health_changed', message: healthMessage(a, from, health, now), meta: { from, to: health }, at });
  }
  await recordEvents(ctx, events);
  return changed;
}

// ------------------------------------------------------------------------------ rules

export interface RuleInput {
  name: string;
  type: FleetRuleType;
  selector?: FleetSelector;
  threshold?: number;
  action?: 'page' | 'notify';
  serviceId?: string | null;
  channelIds?: string[];
  severity?: Severity;
  enabled?: boolean;
}

export type RulePatch = Partial<RuleInput>;

async function checkDestination(ctx: Ctx, action: string, serviceId: string | null, channelIds: string[]): Promise<void> {
  if (action === 'page') {
    if (!serviceId) throw badRequest('Choose the service to page');
    const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
    if (!s) throw badRequest('The service to page does not exist');
  }
  const ids = [...new Set(channelIds)];
  if (action === 'notify' && !ids.length) throw badRequest('Choose at least one channel to notify');
  if (ids.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, ids));
    if (found.length !== ids.length) throw badRequest('One or more notification channels do not exist');
  }
}

async function findRule(ctx: Ctx, id: string): Promise<RuleRow | null> {
  const [row] = await ctx.db.select().from(fleetAlertRules).where(eq(fleetAlertRules.id, id));
  return row ?? null;
}

export async function createRule(ctx: Ctx, input: RuleInput): Promise<FleetAlertRule> {
  if (!FLEET_RULE_TYPES.includes(input.type)) throw badRequest('Unknown rule type');
  const action = input.action ?? 'notify';
  const channelIds = [...new Set(input.channelIds ?? [])];
  const serviceId = action === 'page' ? (input.serviceId ?? null) : null;
  await checkDestination(ctx, action, serviceId, channelIds);
  const [row] = await ctx.db
    .insert(fleetAlertRules)
    .values({
      name: input.name.trim(),
      type: input.type,
      selector: input.selector ?? {},
      threshold: Math.max(0, Math.round(input.threshold ?? FLEET_RULE_THRESHOLDS[input.type].default)),
      action,
      serviceId,
      channelIds,
      severity: input.severity ?? 'warning',
      enabled: input.enabled ?? true,
    })
    .returning();
  return ruleDto(row!, []);
}

export async function updateRule(ctx: Ctx, id: string, patch: RulePatch): Promise<FleetAlertRule> {
  return ctx.mutex.run('fleet:rules', async () => {
    const rule = await findRule(ctx, id);
    if (!rule) throw notFound('Rule');
    const type = patch.type ?? (rule.type as FleetRuleType);
    if (!FLEET_RULE_TYPES.includes(type)) throw badRequest('Unknown rule type');
    const action = patch.action ?? (rule.action as 'page' | 'notify');
    const serviceId = action === 'page' ? (patch.serviceId !== undefined ? patch.serviceId : rule.serviceId) : null;
    const channelIds = patch.channelIds ? [...new Set(patch.channelIds)] : rule.channelIds;
    const rerouted = patch.action !== undefined || patch.serviceId !== undefined || patch.channelIds !== undefined;
    if (rerouted || (patch.enabled ?? rule.enabled)) await checkDestination(ctx, action, serviceId, channelIds);
    const next = {
      name: patch.name?.trim() || rule.name,
      type,
      selector: patch.selector ?? rule.selector,
      threshold: patch.threshold !== undefined ? Math.max(0, Math.round(patch.threshold)) : patch.type && patch.type !== rule.type ? FLEET_RULE_THRESHOLDS[type].default : rule.threshold,
      action,
      serviceId,
      channelIds,
      severity: patch.severity ?? rule.severity,
      enabled: patch.enabled ?? rule.enabled,
    };
    const reset =
      next.type !== rule.type ||
      JSON.stringify(next.selector) !== JSON.stringify(rule.selector) ||
      next.threshold !== rule.threshold ||
      next.action !== rule.action ||
      next.serviceId !== rule.serviceId ||
      next.enabled !== rule.enabled;
    // Open alerts belong to the rule as it was; they are resolved before it changes.
    if (reset) await clearStates(ctx, rule, null, next.enabled ? 'the rule changed' : 'the rule was disabled');
    const [row] = await ctx.db
      .update(fleetAlertRules)
      .set({ ...next, updatedAt: new Date() })
      .where(eq(fleetAlertRules.id, id))
      .returning();
    return (await listRules(ctx, row!.id))[0]!;
  });
}

export async function deleteRule(ctx: Ctx, id: string): Promise<RuleRow> {
  return ctx.mutex.run('fleet:rules', async () => {
    const rule = await findRule(ctx, id);
    if (!rule) throw notFound('Rule');
    await clearStates(ctx, rule, null, 'the rule was deleted');
    await ctx.db.delete(fleetAlertRules).where(eq(fleetAlertRules.id, id));
    return rule;
  });
}

const dedupKey = (ruleId: string, agentId: string) => `fleet:${ruleId}:${agentId}`;

/** Resolves what a rule raised (for one agent, or all) and forgets its violations. */
async function clearStates(ctx: Ctx, rule: RuleRow, agentId: string | null, reason: string): Promise<void> {
  const where = agentId ? and(eq(fleetAlertStates.ruleId, rule.id), eq(fleetAlertStates.agentId, agentId)) : eq(fleetAlertStates.ruleId, rule.id);
  const states = await ctx.db.select().from(fleetAlertStates).where(where);
  for (const s of states) {
    if (s.firedAt && rule.action === 'page' && rule.serviceId) {
      await resolveServiceAlerts(ctx, rule.serviceId, dedupKey(rule.id, s.agentId), SOURCE).catch((err: unknown) =>
        ctx.log.warn(`fleet: resolving the alert of rule ${rule.name} (${reason}) failed: ${errorMessage(err)}`),
      );
    }
  }
  if (states.length) await ctx.db.delete(fleetAlertStates).where(where);
}

/** Before an agent is removed from the inventory: resolve the alerts it raised. */
export async function clearAgentStates(ctx: Ctx, agentId: string): Promise<void> {
  const rows = await ctx.db
    .select({ rule: fleetAlertRules })
    .from(fleetAlertStates)
    .innerJoin(fleetAlertRules, eq(fleetAlertRules.id, fleetAlertStates.ruleId))
    .where(eq(fleetAlertStates.agentId, agentId));
  for (const { rule } of rows) await clearStates(ctx, rule, agentId, 'the agent was removed');
}

function ruleDto(r: RuleRow, states: Array<StateRow & { name: string }>): FleetAlertRule {
  return {
    id: r.id,
    name: r.name,
    type: r.type as FleetRuleType,
    selector: r.selector,
    threshold: r.threshold,
    action: r.action === 'page' ? 'page' : 'notify',
    serviceId: r.serviceId,
    channelIds: r.channelIds,
    severity: r.severity as Severity,
    enabled: r.enabled,
    violations: states
      .sort((a, b) => a.since.getTime() - b.since.getTime())
      .map((s) => ({ agentId: s.agentId, name: s.name, since: s.since.toISOString(), fired: Boolean(s.firedAt), message: s.message })),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

export async function listRules(ctx: Ctx, only?: string): Promise<FleetAlertRule[]> {
  const rules = only ? await ctx.db.select().from(fleetAlertRules).where(eq(fleetAlertRules.id, only)) : await ctx.db.select().from(fleetAlertRules).orderBy(fleetAlertRules.name);
  if (!rules.length) return [];
  const states = await ctx.db
    .select({ s: fleetAlertStates, name: fleetAgents.name })
    .from(fleetAlertStates)
    .innerJoin(fleetAgents, eq(fleetAgents.id, fleetAlertStates.agentId))
    .where(
      inArray(
        fleetAlertStates.ruleId,
        rules.map((r) => r.id),
      ),
    );
  return rules.map((r) =>
    ruleDto(
      r,
      states.filter((x) => x.s.ruleId === r.id).map((x) => ({ ...x.s, name: x.name })),
    ),
  );
}

// ------------------------------------------------------------------------------ evaluation

interface Violation {
  message: string;
  /** Fires as soon as it is seen (the threshold is part of the condition). */
  immediate: boolean;
}

function violation(rule: RuleRow, a: AgentRow, now: number, targets: Map<string, string>): Violation | null {
  switch (rule.type as FleetRuleType) {
    case 'unhealthy': {
      const health = computeHealth(a, now);
      if (health === 'unhealthy') return { message: `${a.name} is unhealthy${a.health.lastError ? `: ${a.health.lastError}` : ''}`, immediate: false };
      const problems = componentProblems(a);
      if (health === 'degraded' && problems.length) return { message: `${a.name} is degraded: ${problems.slice(0, 3).join('; ')}`, immediate: false };
      return null;
    }
    case 'silent': {
      const quiet = now - lastActivity(a);
      if (rule.threshold <= 0) {
        const health = computeHealth(a, now);
        if (health !== 'silent' && health !== 'disconnected') return null;
      } else if (quiet < rule.threshold * 60_000) return null;
      return { message: `${a.name} has sent nothing for ${ago(quiet)}`, immediate: true };
    }
    case 'version_drift': {
      const target = targets.get(targetKey(a)) ?? null;
      const lag = versionLag(a.version, target);
      if (!lag?.behind || (rule.threshold > 0 && lag.minors < rule.threshold)) return null;
      return { message: `${a.name} runs ${a.version}, ${lag.label.charAt(0).toLowerCase()}${lag.label.slice(1)} the target ${target}`, immediate: true };
    }
    case 'config_drift':
      if (computeConfigState(a, now) !== 'drifted') return null;
      return {
        message:
          a.remoteHash === a.desiredHash
            ? `${a.name} runs a configuration that differs from the one Opsvorn applied`
            : `${a.name} has not taken the configuration Opsvorn assigned`,
        immediate: false,
      };
    case 'config_failed':
      if (computeConfigState(a, now) !== 'failed') return null;
      return { message: `${a.name} rejected its configuration: ${a.remoteError || 'no reason given'}`, immediate: false };
    default:
      return null;
  }
}

function alertDetails(ctx: Ctx, rule: RuleRow, a: AgentRow, message: string): string {
  return [
    message,
    '',
    `Agent: ${a.name} (${FLEET_KIND_LABELS[a.kind as FleetKind] ?? a.kind})`,
    a.host ? `Host: ${a.host}` : null,
    a.env ? `Environment: ${a.env}` : null,
    a.version ? `Version: ${a.version}` : null,
    `Rule: ${rule.name} (${FLEET_RULE_TYPE_LABELS[rule.type as FleetRuleType] ?? rule.type}, ${describeSelector(rule.selector).toLowerCase()})`,
    `${ctx.config.baseUrl.replace(/\/$/, '')}/fleet/inventory?agent=${a.id}`,
  ]
    .filter((l): l is string => l !== null)
    .join('\n');
}

async function fire(ctx: Ctx, rule: RuleRow, a: AgentRow, message: string): Promise<number | null> {
  const key = dedupKey(rule.id, a.id);
  let alertId: number | null = null;
  if (rule.action === 'page') {
    if (rule.serviceId) {
      const { alert } = await createAlert(ctx, {
        serviceId: rule.serviceId,
        summary: `[Fleet] ${message}`,
        details: alertDetails(ctx, rule, a, message),
        severity: rule.severity as Severity,
        source: SOURCE,
        dedupKey: key,
        meta: { ruleId: rule.id, agentId: a.id, kind: a.kind, host: a.host, env: a.env },
      });
      alertId = alert.id;
    } else {
      ctx.log.warn(`fleet: rule ${rule.name} pages a service that no longer exists`);
    }
  }
  if (rule.channelIds.length) {
    await notifyChannels(
      ctx,
      rule.channelIds,
      noticeMessage(ctx, {
        title: `Fleet: ${rule.name}`,
        text: message,
        url: `/fleet/inventory?agent=${a.id}`,
        state: 'triggered',
        severity: rule.severity as Severity,
        fields: fields(a),
        dedupKey: key,
      }),
    );
  }
  return alertId;
}

function fields(a: AgentRow): Array<{ name: string; value: string }> {
  return [
    { name: 'Kind', value: FLEET_KIND_LABELS[a.kind as FleetKind] ?? a.kind },
    ...(a.host ? [{ name: 'Host', value: a.host }] : []),
    ...(a.env ? [{ name: 'Environment', value: a.env }] : []),
    ...(a.version ? [{ name: 'Version', value: a.version }] : []),
  ];
}

async function recover(ctx: Ctx, rule: RuleRow, s: StateRow, a: AgentRow | undefined): Promise<void> {
  if (!s.firedAt) return;
  const key = dedupKey(rule.id, s.agentId);
  if (rule.action === 'page' && rule.serviceId) await resolveServiceAlerts(ctx, rule.serviceId, key, SOURCE);
  if (rule.channelIds.length) {
    await notifyChannels(
      ctx,
      rule.channelIds,
      noticeMessage(ctx, {
        title: `Fleet: ${rule.name}`,
        text: a ? `${a.name} is back to normal` : 'The agent was removed from the inventory',
        url: `/fleet/inventory?agent=${s.agentId}`,
        state: 'resolved',
        severity: rule.severity as Severity,
        fields: a ? fields(a) : [],
        dedupKey: key,
      }),
    );
  }
}

/**
 * Checks every enabled rule against the inventory: new violations start their clock (and fire once
 * they last past the threshold), ones that cleared resolve what they raised.
 */
export async function evaluateRules(ctx: Ctx, now = Date.now()): Promise<{ fired: number; resolved: number }> {
  const result = { fired: 0, resolved: 0 };
  const rules = (await ctx.db.select().from(fleetAlertRules)).filter((r) => r.enabled);
  if (!rules.length) return result;
  return ctx.mutex.run('fleet:rules', async () => {
    const agents = await loadAgents(ctx);
    const byId = new Map(agents.map((a) => [a.id, a]));
    const targets = new Map((await ctx.db.select({ key: fleetTargets.key, version: fleetTargets.version }).from(fleetTargets)).map((t) => [t.key, t.version]));
    const allStates = await ctx.db.select().from(fleetAlertStates);
    const at = new Date(now);
    for (const rule of rules) {
      const events: EventInput[] = [];
      try {
        const states = new Map(allStates.filter((s) => s.ruleId === rule.id).map((s) => [s.agentId, s]));
        const seen = new Set<string>();
        for (const a of agents) {
          if (!agentMatches(a, rule.selector)) continue;
          const v = violation(rule, a, now, targets);
          if (!v) continue;
          seen.add(a.id);
          let state = states.get(a.id);
          if (!state) {
            [state] = await ctx.db.insert(fleetAlertStates).values({ ruleId: rule.id, agentId: a.id, since: at, message: v.message }).returning();
          } else if (state.message !== v.message) {
            await ctx.db
              .update(fleetAlertStates)
              .set({ message: v.message })
              .where(and(eq(fleetAlertStates.ruleId, rule.id), eq(fleetAlertStates.agentId, a.id)));
          }
          if (!state || state.firedAt) continue;
          if (!v.immediate && now - state.since.getTime() < rule.threshold * 60_000) continue;
          const alertId = await fire(ctx, rule, a, v.message);
          await ctx.db
            .update(fleetAlertStates)
            .set({ firedAt: at, alertId })
            .where(and(eq(fleetAlertStates.ruleId, rule.id), eq(fleetAlertStates.agentId, a.id)));
          result.fired++;
          events.push({
            agentId: a.id,
            type: 'alert_fired',
            message: `${rule.action === 'page' ? 'Paged' : 'Alerted'} by rule "${rule.name}": ${v.message}`,
            meta: { ruleId: rule.id, alertId },
            at,
          });
        }
        for (const s of states.values()) {
          if (seen.has(s.agentId)) continue;
          const a = byId.get(s.agentId);
          await recover(ctx, rule, s, a);
          await ctx.db.delete(fleetAlertStates).where(and(eq(fleetAlertStates.ruleId, rule.id), eq(fleetAlertStates.agentId, s.agentId)));
          if (s.firedAt) {
            result.resolved++;
            if (a) events.push({ agentId: a.id, type: 'alert_resolved', message: `Rule "${rule.name}" cleared for ${a.name}`, meta: { ruleId: rule.id }, at });
          }
        }
      } catch (err) {
        ctx.log.warn(`fleet: evaluating rule ${rule.name} failed: ${errorMessage(err)}`);
      }
      await recordEvents(ctx, events).catch((err: unknown) => ctx.log.warn(`fleet: recording rule events failed: ${errorMessage(err)}`));
    }
    return result;
  });
}
