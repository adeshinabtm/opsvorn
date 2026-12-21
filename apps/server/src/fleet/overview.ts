// The fleet overview: counts by kind, health and configuration state, versions against their
// targets, telemetry volume, rollouts in flight, rule violations and recent events.
import { eq, sql } from 'drizzle-orm';
import { fleetAlertRules, fleetAlertStates } from '../db/schema';
import type { Ctx } from '../engine/context';
import { FLEET_HEALTH, FLEET_KINDS, type FleetConfigState, type FleetHealth, type FleetKind, type FleetOverview } from '../shared/fleet';
import { listRollouts } from './rollouts';
import { agentDto, listEvents, loadAgents, loadLookups } from './store';
import { listTargets } from './upgrades';

const PROBLEMS = new Set<FleetHealth>(['degraded', 'unhealthy', 'silent']);
const CONFIG_PROBLEMS = new Set<FleetConfigState>(['failed', 'drifted']);

export async function fleetOverview(ctx: Ctx, now = Date.now()): Promise<FleetOverview> {
  const rows = await loadAgents(ctx);
  const lookups = await loadLookups(ctx, rows, now);
  const agents = rows.map((r) => agentDto(r, lookups));

  const byKind = Object.fromEntries(FLEET_KINDS.map((k) => [k, { total: 0, healthy: 0, problems: 0, configIssues: 0, outdated: 0 }])) as FleetOverview['byKind'];
  const health = Object.fromEntries(FLEET_HEALTH.map((h) => [h, 0])) as Record<FleetHealth, number>;
  const configStates: FleetOverview['configStates'] = {};
  const signals: FleetOverview['signals'] = { spans: 0, logs: 0, metrics: 0, checks: 0, sending: 0, quiet: 0 };
  for (const a of agents) {
    const k = byKind[a.kind as FleetKind];
    if (k) {
      k.total++;
      if (a.health === 'healthy') k.healthy++;
      if (PROBLEMS.has(a.health)) k.problems++;
      if (CONFIG_PROBLEMS.has(a.configState)) k.configIssues++;
      if (a.versionLag?.behind) k.outdated++;
    }
    health[a.health] = (health[a.health] ?? 0) + 1;
    configStates[a.configState] = (configStates[a.configState] ?? 0) + 1;
    const s = a.signals;
    const sent = (s.spans ?? 0) + (s.logs ?? 0) + (s.metrics ?? 0) + (s.checks ?? 0);
    signals.spans += s.spans ?? 0;
    signals.logs += s.logs ?? 0;
    signals.metrics += s.metrics ?? 0;
    signals.checks += s.checks ?? 0;
    if (sent > 0) signals.sending++;
    else if (Object.keys(s).length) signals.quiet++;
  }

  const versions = (await listTargets(ctx))
    .filter((t) => t.agents > 0 || t.version)
    .map((t) => ({ key: t.key, label: t.label, target: t.version, running: t.running }));

  const active = await listRollouts(ctx, { status: 'active', limit: 20 });
  const recent = active.length < 5 ? (await listRollouts(ctx, { limit: 5 })).filter((r) => !active.some((x) => x.id === r.id)) : [];

  const [violations] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(fleetAlertStates)
    .innerJoin(fleetAlertRules, eq(fleetAlertRules.id, fleetAlertStates.ruleId))
    .where(eq(fleetAlertRules.enabled, true));

  return {
    total: agents.length,
    byKind,
    health,
    configStates,
    versions,
    signals,
    rollouts: [...active, ...recent].slice(0, Math.max(5, active.length)),
    violations: Number(violations?.n ?? 0),
    events: await listEvents(ctx, { limit: 15 }),
  };
}
