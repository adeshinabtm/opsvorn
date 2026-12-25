// The routing simulator: runs a sample alert through every rule (enabled or not) and explains how it would page.
import { eq } from 'drizzle-orm';
import { services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, utcTime } from '../lib/util';
import type { SimulationAlert, SimulationResult, SimulationStep } from '../shared/paging';
import { describeWindow, formatInZone, inWindow, nextWindowStart } from './conditions';
import { effectiveUrgency, findParent, loadServiceSettings } from './gate';
import { allRuleSets, evaluateRules, monitorInfo, toDecision } from './routing';

/** Plain-language paging outcome for the routed alert. */
async function pagingOutcome(
  ctx: Ctx,
  out: { serviceId: string; summary: string; source: string; severity: string; dedupKey: string | null; meta: Record<string, unknown> },
  decision: ReturnType<typeof toDecision>,
  now: Date,
  alertId?: number,
): Promise<SimulationResult['outcome']> {
  const last = decision.rules.at(-1)?.name;
  if (decision.suppress === 'drop') return { pages: false, reason: `Dropped by "${last}": stored as a resolved record and nobody is paged.` };
  if (decision.suppress === 'record') return { pages: false, reason: `Suppressed by "${last}": recorded as an open alert without paging; escalating it manually pages.` };
  const [service] = await ctx.db.select().from(services).where(eq(services.id, out.serviceId));
  if (!service) return { pages: false, reason: 'The target service does not exist.' };
  if (!service.escalationPolicyId) return { pages: false, reason: `${service.name} has no escalation policy, so nobody would be paged.` };
  if (service.maintenanceUntil && service.maintenanceUntil > now) {
    return { pages: false, reason: `${service.name} is in maintenance until ${utcTime(service.maintenanceUntil)}; paging waits until then.` };
  }
  const settings = await loadServiceSettings(ctx, service.id);
  // Content grouping may compare any alert column, so the probe carries them all. A real alert only folds into
  // older alerts (never itself); a sample is newer than every alert (the largest `serial` id).
  const probe = { id: alertId ?? 2_147_483_647, serviceId: service.id, createdAt: now, summary: out.summary, source: out.source, severity: out.severity, meta: out.meta, dedupKey: out.dedupKey };
  const parent = await findParent(ctx, probe, settings);
  if (parent) return { pages: false, reason: `Would be grouped into open alert #${parent.parent.id} "${parent.parent.summary.slice(0, 80)}" (${parent.why}); not paged separately.` };
  const parts: string[] = [];
  if (decision.delayMinutes) parts.push(`waits ${decision.delayMinutes} min first and pages nobody if it resolves in the meantime`);
  const urgency = effectiveUrgency(settings.urgency, out.severity, decision.urgency);
  if (urgency === 'low') {
    const hours = settings.supportHours;
    const at = decision.delayMinutes ? new Date(now.getTime() + decision.delayMinutes * 60_000) : now;
    if (!hours) {
      parts.push('is low urgency: responders get a quiet email or chat notification only and it never escalates');
      return { pages: false, reason: `Low urgency on ${service.name}: ${parts.join('; ')}.` };
    }
    if (!inWindow(at, hours)) {
      const next = nextWindowStart(at, hours);
      const from = next ? formatInZone(next, hours.timezone) : 'the next window';
      parts.push(`is low urgency outside support hours (${describeWindow(hours)}): a quiet notification now, real paging from ${from} if still open`);
      return { pages: true, later: true, reason: `Pages ${service.name} later: it ${parts.join('; ')}.` };
    }
    parts.push('is low urgency but inside support hours, so it pages normally');
  }
  return {
    pages: true,
    later: !!decision.delayMinutes,
    reason: `Pages the ${service.name} escalation policy${parts.length ? `: it ${parts.join('; ')}` : ' right away'}.`,
  };
}

/** `alertId` is set when simulating a real alert, so grouping only considers alerts opened before it. */
export async function simulate(ctx: Ctx, input: SimulationAlert, now = new Date(), alertId?: number): Promise<SimulationResult> {
  const [service] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, input.serviceId));
  if (!service) throw badRequest('Unknown service');
  const sets = await allRuleSets(ctx);
  const steps: SimulationStep[] = [];
  const out = evaluateRules(
    {
      summary: input.summary,
      details: input.details,
      severity: input.severity,
      source: input.source,
      serviceId: input.serviceId,
      dedupKey: input.dedupKey,
      monitor: await monitorInfo(ctx, input.monitorId),
      meta: input.meta,
    },
    { now, trace: steps, rules: sets },
  );
  const decision = toDecision(out);
  const settings = await loadServiceSettings(ctx, out.serviceId);
  const [target] = await ctx.db.select({ name: services.name }).from(services).where(eq(services.id, out.serviceId));
  return {
    input,
    steps,
    result: {
      serviceId: out.serviceId,
      summary: out.summary,
      details: out.details,
      severity: out.severity,
      source: input.source,
      dedupKey: out.dedupKey,
      monitorId: input.monitorId,
      meta: out.meta,
      urgency: effectiveUrgency(settings.urgency, out.severity, decision.urgency),
      suppress: out.suppress,
      delayMinutes: out.delayMinutes,
      notes: out.notes,
      serviceName: target?.name ?? 'Unknown service',
    },
    outcome: await pagingOutcome(ctx, { ...out, source: input.source }, decision, now, alertId),
  };
}
