// Alert policies and error-budget policies, run on every tick's fresh status.
//
// Alert policies (multi-window multi-burn-rate, or a budget threshold) page or open a ticket on the
// SLO's service through the alert pipeline, notify channels, and resolve once they recover. They act
// on transitions only (state lives in slo_policy_state), so an SLO that keeps burning pages once.
// Error-budget policies act when the budget runs low or out: notify, declare an incident, freeze
// releases of the service and call a webhook; the freeze ends when the budget recovers.
import { createHash } from 'node:crypto';
import { and, eq, like, ne, or } from 'drizzle-orm';
import { alerts, sloPolicyState } from '../db/schema';
import { createAlert, resolveAlert } from '../engine/alerts';
import type { Ctx } from '../engine/context';
import { SYSTEM_ACTOR } from '../engine/incident-core';
import { declareIncident } from '../engine/incidents';
import { errorMessage } from '../lib/util';
import { noticeMessage, notifyChannels, type NoticeInput } from '../notify/send';
import { incidentKey } from '../shared/incidents';
import {
  budgetPolicyActive,
  describeBudgetPolicy,
  effectivePolicies,
  formatSli,
  judgePolicy,
  minutesLabel,
  pct,
  windowLabel,
  type SloAlertPolicy,
  type SloBudgetPolicy,
} from '../shared/slo';
import { writeSloEvent } from './events';
import { createFreeze, endFreezes, freezeServiceNames } from './freeze';
import type { SloRow } from './sources';
import type { SloEvaluation, SloNumbers } from './status';

type StateRow = typeof sloPolicyState.$inferSelect;

interface Target {
  grp: string;
  label: string;
  numbers: SloNumbers;
}

const RECOVERY = 'SLO burn rate recovery';
const WEBHOOK_TIMEOUT_MS = 10_000;

/** Dedup key of a policy's alert; the pre-v2 fast-burn page keeps its old key. */
export function policyDedupKey(sloId: string, policyId: string, grp = ''): string {
  if (policyId === 'legacy' && !grp) return `slo:${sloId}`;
  const g = grp.length > 100 ? createHash('sha256').update(grp).digest('hex').slice(0, 24) : grp;
  return `slo:${sloId}:${policyId}${g ? `:${g}` : ''}`;
}

const burnText = (v: number | null | undefined) => (v === null || v === undefined ? 'no data' : `${v.toFixed(1)}x`);
const sloUrl = (slo: SloRow) => `/slos/${slo.id}`;

export async function runPolicies(ctx: Ctx, slo: SloRow, ev: SloEvaluation, now: number): Promise<void> {
  const states = await ctx.db.select().from(sloPolicyState).where(eq(sloPolicyState.sloId, slo.id));
  const byKey = new Map(states.map((s) => [`${s.policyId}\u0000${s.grp}`, s]));
  const seen = new Set<string>();
  for (const p of effectivePolicies(slo).filter((x) => x.enabled)) {
    const targets: Target[] = [{ grp: '', label: '', numbers: ev.overall }];
    if (p.perGroup) for (const g of ev.groups) targets.push({ grp: g.grp, label: g.label, numbers: g });
    for (const t of targets) {
      const key = `${p.id}\u0000${t.grp}`;
      seen.add(key);
      const st = byKey.get(key);
      const firing = st?.state === 'firing';
      const verdict = judgePolicy(p, (m) => t.numbers.burn[minutesLabel(m)] ?? null, t.numbers.budgetRemaining, firing);
      try {
        if (verdict === 'fire' && !firing) await fire(ctx, slo, p, t, now);
        else if (verdict === 'ok' && firing) await recover(ctx, slo, p, t, st!, now);
        else if (verdict === 'ok' && !st && !t.grp) {
          // first look at this policy: an alert left open by the pre-v2 engine (or a lost state) is stale
          await resolveOpen(ctx, policyDedupKey(slo.id, p.id), RECOVERY);
          await saveState(ctx, slo.id, p.id, '', { state: 'ok', since: now, lastValue: valueOf(t) });
        }
      } catch (err) {
        ctx.log.error(`SLO "${slo.name}" alert policy "${p.name}" failed: ${errorMessage(err)}`);
      }
    }
  }
  // policies that were removed or disabled, and groups that went quiet, resolve and are forgotten
  for (const s of states) {
    if (s.policyId.startsWith('budget:') || seen.has(`${s.policyId}\u0000${s.grp}`)) continue;
    if (s.state === 'firing') await resolveOpen(ctx, policyDedupKey(slo.id, s.policyId, s.grp), s.grp ? 'SLO group has no data' : 'SLO alert policy removed');
    await ctx.db.delete(sloPolicyState).where(and(eq(sloPolicyState.sloId, slo.id), eq(sloPolicyState.policyId, s.policyId), eq(sloPolicyState.grp, s.grp)));
  }
  await runBudgetPolicies(ctx, slo, ev, states, now);
}

const valueOf = (t: Target): Record<string, unknown> => ({ sli: t.numbers.sli, budgetRemaining: t.numbers.budgetRemaining, burn: t.numbers.burn });

function subjectOf(slo: SloRow, t: Target): string {
  return `SLO "${slo.name}"${t.grp ? ` (${t.label})` : ''}`;
}

function alertText(slo: SloRow, p: SloAlertPolicy, t: Target): { summary: string; details: string } {
  const subject = subjectOf(slo, t);
  const budget = t.numbers.budgetRemaining;
  const budgetLine = budget !== null ? `Error budget remaining: ${(budget * 100).toFixed(1)}%.` : '';
  if (p.kind === 'budget') {
    return {
      summary: `${subject} has ${pct(Math.max(0, budget ?? 0), 1)} of its error budget left`,
      details: [`Target ${slo.target}% over ${windowLabel(slo)}.`, `SLI ${formatSli(t.numbers.sli)}.`, budgetLine, `Policy: ${p.name}.`].filter(Boolean).join('\n'),
    };
  }
  const long = p.longWindowMinutes ?? 60;
  const short = p.shortWindowMinutes ?? 5;
  const longBurn = t.numbers.burn[minutesLabel(long)] ?? null;
  const shortBurn = t.numbers.burn[minutesLabel(short)] ?? null;
  return {
    summary: `${subject} is burning its error budget ${(longBurn ?? 0).toFixed(1)}x too fast`,
    details: [
      `Target ${slo.target}% over ${windowLabel(slo)}.`,
      `Burn rate: ${minutesLabel(long)} ${burnText(longBurn)}, ${minutesLabel(short)} ${burnText(shortBurn)} (${p.action} threshold ${p.burnRate ?? 1}x).`,
      budgetLine,
      `Policy: ${p.name}.`,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

async function fire(ctx: Ctx, slo: SloRow, p: SloAlertPolicy, t: Target, now: number): Promise<void> {
  const dedupKey = policyDedupKey(slo.id, p.id, t.grp);
  const { summary, details } = alertText(slo, p, t);
  let alertId: number | null = null;
  // pages and tickets go to the SLO's service when paging is on; without it policies only notify and record
  if ((p.action === 'page' || p.action === 'ticket') && slo.burnAlert && slo.serviceId) {
    const { alert } = await createAlert(ctx, {
      serviceId: slo.serviceId,
      dedupKey,
      summary,
      details,
      severity: p.action === 'page' ? 'high' : 'warning',
      source: 'slo',
      meta: { sloId: slo.id, policyId: p.id, action: p.action, urgency: p.action === 'page' ? 'high' : 'low', ...(t.grp ? { group: t.grp } : {}) },
    });
    alertId = alert.id;
  }
  await notify(ctx, p.channelIds ?? [], {
    title: summary,
    text: details,
    url: sloUrl(slo),
    state: 'triggered',
    severity: p.action === 'page' ? 'high' : p.action === 'ticket' ? 'warning' : 'info',
    dedupKey,
  });
  await saveState(ctx, slo.id, p.id, t.grp, { state: 'firing', since: now, alertId, lastValue: valueOf(t) });
  const what = p.kind === 'budget' ? `${pct(Math.max(0, t.numbers.budgetRemaining ?? 0), 1)} of the budget left` : summary.slice(subjectOf(slo, t).length + 1);
  await writeSloEvent(
    ctx,
    slo.id,
    'policy_fired',
    `${p.name}${t.grp ? ` (${t.label})` : ''} fired: ${what}${alertId ? ` — ${p.action === 'page' ? 'paged' : 'ticket'} alert #${alertId}` : ''}`,
    { policyId: p.id, grp: t.grp, action: p.action, alertId, burn: t.numbers.burn, budgetRemaining: t.numbers.budgetRemaining },
    now,
  );
}

async function recover(ctx: Ctx, slo: SloRow, p: SloAlertPolicy, t: Target, st: StateRow, now: number): Promise<void> {
  const dedupKey = policyDedupKey(slo.id, p.id, t.grp);
  const resolved = await resolveOpen(ctx, dedupKey, RECOVERY);
  const minutes = Math.max(1, Math.round((now - st.since.getTime()) / 60_000));
  await notify(ctx, p.channelIds ?? [], {
    title: `${subjectOf(slo, t)} recovered`,
    text: `${p.name} stopped firing after ${minutesLabel(minutes)}.`,
    url: sloUrl(slo),
    state: 'resolved',
    severity: 'info',
    dedupKey,
  });
  await saveState(ctx, slo.id, p.id, t.grp, { state: 'ok', since: now, lastValue: valueOf(t) });
  await writeSloEvent(
    ctx,
    slo.id,
    'policy_resolved',
    `${p.name}${t.grp ? ` (${t.label})` : ''} recovered after ${minutesLabel(minutes)}${resolved ? `; resolved ${resolved} alert${resolved === 1 ? '' : 's'}` : ''}`,
    { policyId: p.id, grp: t.grp, alertId: st.alertId, burn: t.numbers.burn },
    now,
  );
}

async function resolveOpen(ctx: Ctx, dedupKey: string, reason: string): Promise<number> {
  const open = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.dedupKey, dedupKey), ne(alerts.status, 'resolved')));
  for (const { id } of open) await resolveAlert(ctx, id, { via: reason, name: 'Opsvorn' });
  return open.length;
}

/** Resolves every open alert an SLO raised (all policies and groups). */
export async function resolveSloAlerts(ctx: Ctx, sloId: string, reason: string): Promise<number> {
  const open = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(ne(alerts.status, 'resolved'), or(eq(alerts.dedupKey, `slo:${sloId}`), like(alerts.dedupKey, `slo:${sloId}:%`))));
  for (const { id } of open) await resolveAlert(ctx, id, { via: reason, name: 'Opsvorn' });
  return open.length;
}

/** An SLO is deleted or disabled: resolve its alerts, end its freezes and forget policy state. */
export async function retireSlo(ctx: Ctx, sloId: string, reason: string): Promise<void> {
  await resolveSloAlerts(ctx, sloId, reason);
  await endFreezes(ctx, { sloId }, reason);
  await ctx.db.delete(sloPolicyState).where(eq(sloPolicyState.sloId, sloId));
}

async function saveState(
  ctx: Ctx,
  sloId: string,
  policyId: string,
  grp: string,
  v: { state: 'ok' | 'firing'; since: number; alertId?: number | null; incidentId?: string | null; lastValue?: Record<string, unknown> },
): Promise<void> {
  const set = {
    state: v.state,
    since: new Date(v.since),
    alertId: v.alertId ?? null,
    incidentId: v.incidentId ?? null,
    lastValue: v.lastValue ?? {},
    updatedAt: new Date(),
  };
  await ctx.db
    .insert(sloPolicyState)
    .values({ sloId, policyId, grp, ...set })
    .onConflictDoUpdate({ target: [sloPolicyState.sloId, sloPolicyState.policyId, sloPolicyState.grp], set });
}

async function notify(ctx: Ctx, channelIds: string[], input: NoticeInput): Promise<void> {
  if (!channelIds.length) return;
  try {
    await notifyChannels(ctx, channelIds, noticeMessage(ctx, input));
  } catch (err) {
    ctx.log.warn(`SLO notification failed: ${errorMessage(err)}`);
  }
}

// ---------------------------------------------------------------- error-budget policies

async function runBudgetPolicies(ctx: Ctx, slo: SloRow, ev: SloEvaluation, states: StateRow[], now: number): Promise<void> {
  const seen = new Set<string>();
  const budget = ev.overall.budgetRemaining;
  for (const p of (slo.budgetPolicies ?? []).filter((x) => x.enabled)) {
    const id = `budget:${p.id}`;
    seen.add(id);
    const st = states.find((s) => s.policyId === id && s.grp === '');
    const active = budgetPolicyActive(p, budget);
    if (active === null) continue;
    try {
      if (active && st?.state !== 'firing') await triggerBudgetPolicy(ctx, slo, p, ev, now);
      else if (!active && st?.state === 'firing') await clearBudgetPolicy(ctx, slo, p, ev, now, 'error budget recovered');
      else if (!active && !st) await saveState(ctx, slo.id, id, '', { state: 'ok', since: now });
    } catch (err) {
      ctx.log.error(`SLO "${slo.name}" budget policy "${p.name}" failed: ${errorMessage(err)}`);
    }
  }
  for (const s of states) {
    if (!s.policyId.startsWith('budget:') || seen.has(s.policyId)) continue;
    if (s.state === 'firing') await endFreezes(ctx, { sloId: slo.id, policyId: s.policyId.slice('budget:'.length) }, 'budget policy removed', now);
    await ctx.db.delete(sloPolicyState).where(and(eq(sloPolicyState.sloId, slo.id), eq(sloPolicyState.policyId, s.policyId), eq(sloPolicyState.grp, s.grp)));
  }
}

function budgetTitle(slo: SloRow, p: SloBudgetPolicy, budget: number | null): string {
  return p.when === 'exhausted'
    ? `SLO "${slo.name}" has exhausted its error budget`
    : `SLO "${slo.name}" has ${pct(Math.max(0, budget ?? 0), 1)} of its error budget left`;
}

function webhookPayload(ctx: Ctx, event: string, slo: SloRow, p: SloBudgetPolicy, ev: SloEvaluation, now: number, extra: Record<string, unknown>) {
  return {
    event,
    at: new Date(now).toISOString(),
    slo: {
      id: slo.id,
      name: slo.name,
      target: slo.target,
      window: windowLabel(slo),
      serviceId: slo.serviceId,
      url: `${ctx.config.baseUrl.replace(/\/$/, '')}${sloUrl(slo)}`,
    },
    policy: { id: p.id, name: p.name, when: p.when, threshold: p.when === 'exhausted' ? 0 : (p.threshold ?? 0.25) },
    status: { sli: ev.overall.sli, budgetRemaining: ev.overall.budgetRemaining, state: ev.overall.state },
    ...extra,
  };
}

async function postWebhook(url: string, payload: unknown): Promise<string | null> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Opsvorn-SLO' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    return res.ok ? null : `HTTP ${res.status}`;
  } catch (err) {
    return errorMessage(err);
  }
}

async function triggerBudgetPolicy(ctx: Ctx, slo: SloRow, p: SloBudgetPolicy, ev: SloEvaluation, now: number): Promise<void> {
  const budget = ev.overall.budgetRemaining;
  const title = budgetTitle(slo, p, budget);
  const text = [`${describeBudgetPolicy(p)}.`, `SLI ${formatSli(ev.overall.sli)} against a ${slo.target}% target over ${windowLabel(slo)}.`].join('\n');
  const done: string[] = [];
  let incident: { id: string; ref: string } | null = null;
  if (p.declareIncident) {
    try {
      const inc = await declareIncident(
        ctx,
        {
          title,
          severity: p.incidentSeverity ?? 'SEV-3',
          summary: text,
          serviceIds: slo.serviceId ? [slo.serviceId] : [],
          tags: ['slo', 'error-budget'],
          commanderId: null,
        },
        SYSTEM_ACTOR,
      );
      incident = { id: inc.id, ref: incidentKey(inc.number) };
      done.push(`declared ${incident.ref}`);
    } catch (err) {
      done.push(`could not declare an incident (${errorMessage(err)})`);
    }
  }
  let freeze: { id: string; services: string[] } | null = null;
  if (p.freeze) {
    const names = await freezeServiceNames(ctx, slo.serviceId, slo.tags);
    if (names.length || slo.serviceId) {
      const f = await createFreeze(ctx, { sloId: slo.id, serviceId: slo.serviceId, services: names, reason: title, source: 'policy', policyId: p.id });
      freeze = { id: f.id, services: f.services };
      done.push(`froze releases of ${names.join(', ') || 'the service'}`);
    } else done.push('no service to freeze (set a service or a service: tag)');
  }
  if (p.notifyChannelIds?.length) {
    await notify(ctx, p.notifyChannelIds, { title, text, url: sloUrl(slo), state: 'triggered', severity: p.when === 'exhausted' ? 'high' : 'warning' });
    done.push(`notified ${p.notifyChannelIds.length} channel${p.notifyChannelIds.length === 1 ? '' : 's'}`);
  }
  let webhook: string | null = null;
  if (p.webhookUrl) {
    webhook = await postWebhook(p.webhookUrl, webhookPayload(ctx, 'slo.budget_policy.triggered', slo, p, ev, now, { freeze, incident }));
    done.push(webhook ? `webhook failed (${webhook})` : 'called the webhook');
  }
  await saveState(ctx, slo.id, `budget:${p.id}`, '', {
    state: 'firing',
    since: now,
    incidentId: incident?.id ?? null,
    lastValue: { budgetRemaining: budget, freezeId: freeze?.id ?? null },
  });
  await writeSloEvent(ctx, slo.id, 'budget_policy', `${p.name} triggered: ${done.join(', ') || 'recorded'}`, {
    policyId: p.id,
    state: 'triggered',
    budgetRemaining: budget,
    incidentId: incident?.id ?? null,
    incidentRef: incident?.ref ?? null,
    freezeId: freeze?.id ?? null,
    webhookError: webhook,
  }, now);
}

async function clearBudgetPolicy(ctx: Ctx, slo: SloRow, p: SloBudgetPolicy, ev: SloEvaluation, now: number, why: string): Promise<void> {
  const ended = await endFreezes(ctx, { sloId: slo.id, policyId: p.id }, why, now);
  const done: string[] = [];
  if (ended.length) done.push(`lifted ${ended.length === 1 ? 'the release freeze' : `${ended.length} release freezes`}`);
  if (p.notifyChannelIds?.length) {
    await notify(ctx, p.notifyChannelIds, {
      title: `SLO "${slo.name}" error budget recovered`,
      text: `${p.name} is no longer active (${pct(Math.max(0, ev.overall.budgetRemaining ?? 0), 1)} of the budget left).`,
      url: sloUrl(slo),
      state: 'resolved',
      severity: 'info',
    });
    done.push('notified');
  }
  if (p.webhookUrl) {
    const err = await postWebhook(p.webhookUrl, webhookPayload(ctx, 'slo.budget_policy.cleared', slo, p, ev, now, { freezesLifted: ended.map((f) => f.id) }));
    done.push(err ? `webhook failed (${err})` : 'called the webhook');
  }
  await saveState(ctx, slo.id, `budget:${p.id}`, '', { state: 'ok', since: now, lastValue: { budgetRemaining: ev.overall.budgetRemaining } });
  await writeSloEvent(ctx, slo.id, 'budget_policy', `${p.name} cleared${done.length ? `: ${done.join(', ')}` : ''}`, { policyId: p.id, state: 'cleared', budgetRemaining: ev.overall.budgetRemaining }, now);
}
