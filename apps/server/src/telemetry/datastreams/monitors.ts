/**
 * Data streams monitors: end-to-end latency of a pathway (or of everything consumed from a queue), lag in
 * seconds, throughput drop versus the same window a week earlier, and stopped consumers. Critical states
 * page the monitor's on-call service through createAlert (dedup `dsm:<target>:<rule>`) and/or notify
 * channels; recoveries resolve the alert and notify again.
 */
import { sql } from 'drizzle-orm';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { notifyChannels, noticeMessage } from '../../notify/send';
import type { Severity } from '../../shared/types';
import { errorMessage } from '../../lib/util';
import { allGroupLags, groupLagAt, loadBacklog, loadRates, type GroupLag } from './lag';
import { SYSTEM_LABELS } from './model';
import { emptyMerged, loadPathways, loadStats, mergeInto, overlapMessages, pathwayName } from './read';
import { sketchCount, sketchQuantile } from './sketch';
import { floorTo, iso, ms, MINUTE_MS, num, numOrNull, rows } from './sql';

export const DSM_RULES = ['e2e_latency', 'lag_seconds', 'throughput_drop', 'consumer_stopped'] as const;
export type DsmRule = (typeof DSM_RULES)[number];
export const DSM_PERCENTILES = ['p50', 'p75', 'p90', 'p95', 'p99'] as const;
export type DsmState = 'ok' | 'warn' | 'alert' | 'no_data';

export const RULE_LABELS: Record<DsmRule, { label: string; unit: string }> = {
  e2e_latency: { label: 'End-to-end latency', unit: 'ms' },
  lag_seconds: { label: 'Consumer lag', unit: 's' },
  throughput_drop: { label: 'Throughput drop', unit: '%' },
  consumer_stopped: { label: 'Consumer stopped', unit: 'messages' },
};

export interface DsmMonitor {
  id: string;
  name: string;
  rule: DsmRule;
  enabled: boolean;
  pathway: string;
  system: string;
  topic: string;
  group: string;
  env: string;
  percentile: string;
  windowMinutes: number;
  critical: number;
  warning: number | null;
  serviceId: string | null;
  channelIds: string[];
  severity: Severity;
  message: string;
  state: DsmState;
  actedState: Exclude<DsmState, 'no_data'>;
  value: number | null;
  baseline: number | null;
  detail: string | null;
  evaluatedAt: number | null;
  changedAt: number | null;
  createdAt: number;
}

export function monitorFrom(r: Record<string, unknown>): DsmMonitor {
  return {
    id: String(r.id),
    name: String(r.name),
    rule: String(r.rule) as DsmRule,
    enabled: r.enabled === true || r.enabled === 't',
    pathway: String(r.pathway ?? ''),
    system: String(r.system ?? ''),
    topic: String(r.topic ?? ''),
    group: String(r.group_name ?? ''),
    env: String(r.env ?? ''),
    percentile: String(r.percentile ?? 'p95'),
    windowMinutes: num(r.window_minutes) || 5,
    critical: num(r.critical),
    warning: numOrNull(r.warning),
    serviceId: r.service_id ? String(r.service_id) : null,
    channelIds: Array.isArray(r.channel_ids) ? (r.channel_ids as unknown[]).map(String) : parsePgArray(r.channel_ids),
    severity: (String(r.severity ?? 'high') as Severity) || 'high',
    message: String(r.message ?? ''),
    state: (String(r.state ?? 'ok') as DsmState) || 'ok',
    actedState: r.acted_state === 'alert' || r.acted_state === 'warn' ? r.acted_state : 'ok',
    value: numOrNull(r.value),
    baseline: numOrNull(r.baseline),
    detail: r.detail ? String(r.detail) : null,
    evaluatedAt: r.evaluated_at ? ms(r.evaluated_at) : null,
    changedAt: r.changed_at ? ms(r.changed_at) : null,
    createdAt: ms(r.created_at),
  };
}

function parsePgArray(v: unknown): string[] {
  if (typeof v !== 'string' || v.length < 2) return [];
  const inner = v.slice(1, -1);
  return inner ? inner.split(',').map((s) => s.replace(/^"|"$/g, '')) : [];
}

export type MonitorTarget = Pick<DsmMonitor, 'rule' | 'pathway' | 'system' | 'topic' | 'group' | 'env' | 'percentile' | 'windowMinutes' | 'critical' | 'warning'>;

export interface Evaluation {
  state: DsmState;
  value: number | null;
  baseline: number | null;
  detail: string;
}

export function dsmDedupKey(m: Pick<DsmMonitor, 'rule' | 'pathway' | 'system' | 'topic' | 'group' | 'env'>): string {
  const target = m.pathway ? `pathway:${m.pathway}` : `queue:${m.system}/${m.topic}${m.group ? `/${m.group}` : ''}`;
  return `dsm:${target}${m.env ? `@${m.env}` : ''}:${m.rule}`;
}

export function targetLabel(m: Pick<DsmMonitor, 'pathway' | 'system' | 'topic' | 'group'>, pathwayName?: string): string {
  if (m.pathway) return pathwayName ? `pathway ${pathwayName}` : `pathway ${m.pathway}`;
  const sys = SYSTEM_LABELS[m.system] ?? m.system;
  return `${sys} ${m.topic}${m.group ? ` (group ${m.group})` : ''}`;
}

const quantileOf = (p: string) => {
  const n = Number(p.replace(/^p/, ''));
  return Number.isFinite(n) && n > 0 && n < 100 ? n / 100 : 0.95;
};

function threshold(value: number, m: MonitorTarget): DsmState {
  if (value >= m.critical) return 'alert';
  if (m.warning !== null && m.warning !== undefined && value >= m.warning) return 'warn';
  return 'ok';
}

const fmtMs = (v: number) => (v >= 60_000 ? `${(v / 60_000).toFixed(1)} min` : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);
const fmtS = (v: number) => (v >= 3600 ? `${(v / 3600).toFixed(1)} h` : v >= 60 ? `${(v / 60).toFixed(1)} min` : `${v.toFixed(1)} s`);

/** Pathways a queue target covers: the consumer side of the topic (and group). */
async function queuePathways(db: Ctx['db'], m: MonitorTarget, direction: 'in' | 'out'): Promise<string[]> {
  const found = await rows<{ hash: string }>(
    db,
    sql`select hash from dsm_pathways where system = ${m.system} and destination = ${m.topic} and direction = ${direction}
        ${m.group && direction === 'in' ? sql`and group_name = ${m.group}` : sql``}`,
  );
  return found.map((r) => r.hash);
}

async function evalLatency(ctx: Pick<Ctx, 'db'>, m: MonitorTarget, now: number): Promise<Evaluation> {
  const pathways = m.pathway ? [m.pathway] : await queuePathways(ctx.db, m, 'in');
  const from = now - m.windowMinutes * MINUTE_MS;
  const stats = await loadStats(ctx.db, { res: 60, from: floorTo(from, MINUTE_MS), to: now + 1, pathways, env: m.env || undefined });
  const merged = emptyMerged();
  for (const s of stats) mergeInto(merged, s);
  if (!sketchCount(merged.path)) return { state: 'no_data', value: null, baseline: null, detail: `No messages in the last ${m.windowMinutes} min` };
  const value = sketchQuantile(merged.path, quantileOf(m.percentile))!;
  return {
    state: threshold(value, m),
    value: Math.round(value * 1000) / 1000,
    baseline: null,
    detail: `${m.percentile} end-to-end latency ${fmtMs(value)} over the last ${m.windowMinutes} min (${Math.round(merged.messages)} messages; critical at ${fmtMs(m.critical)})`,
  };
}

async function lagsFor(ctx: Pick<Ctx, 'db'>, m: MonitorTarget, now: number, from = now - 30 * MINUTE_MS) {
  const data = await loadBacklog(ctx.db, { from, to: now, system: m.system, topic: m.topic, group: m.group || undefined, env: m.env || undefined });
  const rates = await loadRates(ctx.db, now, undefined, { system: m.system, topic: m.topic, env: m.env || undefined });
  return { data, rates };
}

async function evalLag(ctx: Pick<Ctx, 'db'>, m: MonitorTarget, now: number): Promise<Evaluation> {
  const { data, rates } = await lagsFor(ctx, m, now);
  const lags = allGroupLags(data, now, rates).filter((l) => l.topic === m.topic && (!m.group || l.group === m.group));
  const withSeconds = lags.filter((l) => l.lagSeconds !== null);
  if (!withSeconds.length) return { state: 'no_data', value: null, baseline: null, detail: 'No lag data in the last 30 min' };
  const worst = withSeconds.reduce((a, b) => (b.lagSeconds! > a.lagSeconds! ? b : a));
  const value = worst.lagSeconds!;
  return {
    state: threshold(value, m),
    value: Math.round(value * 1000) / 1000,
    baseline: worst.lag,
    detail: `${worst.group ? `Group ${worst.group}` : 'Queue'} is ${fmtS(value)} behind (${Math.round(worst.lag)} messages${worst.drainSeconds ? `, drains in ${fmtS(worst.drainSeconds)}` : worst.trend === 'growing' ? ', growing' : ''}; critical at ${fmtS(m.critical)})`,
  };
}

async function evalThroughputDrop(ctx: Pick<Ctx, 'db'>, m: MonitorTarget, now: number): Promise<Evaluation> {
  // The last two minutes are still linking; compare complete minutes only.
  const end = floorTo(now, MINUTE_MS) - 2 * MINUTE_MS;
  const start = end - m.windowMinutes * MINUTE_MS;
  const pathways = m.pathway ? [m.pathway] : await queuePathways(ctx.db, m, m.group ? 'in' : 'out');
  const env = m.env || undefined;
  const current = (await loadStats(ctx.db, { res: 60, from: start, to: end, pathways, env }, { light: true })).reduce((s, r) => s + r.messages, 0);
  const week = 7 * 24 * 3600_000;
  const hourRows = await loadStats(ctx.db, { res: 3600, from: floorTo(start - week, 3600_000), to: end - week, pathways, env }, { light: true });
  const baseline = overlapMessages(hourRows, start - week, end - week);
  if (baseline < 1) return { state: 'no_data', value: null, baseline: Math.round(baseline), detail: 'No traffic in the same window last week to compare with' };
  const drop = Math.max(0, ((baseline - current) / baseline) * 100);
  const perMin = (n: number) => (n / m.windowMinutes).toFixed(1);
  return {
    state: threshold(drop, m),
    value: Math.round(drop * 10) / 10,
    baseline: Math.round(baseline * 1000) / 1000,
    detail: `${perMin(current)} msg/min vs ${perMin(baseline)} msg/min in the same ${m.windowMinutes} min last week (${drop.toFixed(0)}% drop; critical at ${m.critical}%)`,
  };
}

async function evalConsumerStopped(ctx: Pick<Ctx, 'db'>, m: MonitorTarget, now: number): Promise<Evaluation> {
  const window = Math.max(5, m.windowMinutes) * MINUTE_MS;
  const end = floorTo(now, MINUTE_MS) - MINUTE_MS;
  const start = end - window;
  const { data, rates } = await lagsFor(ctx, m, now, start - 30 * MINUTE_MS);
  const pick = (t: number): GroupLag[] => {
    if (m.group) {
      const env = m.env || data.groups.find((g) => g.group === m.group)?.env || '';
      const l = groupLagAt(data, { system: m.system, topic: m.topic, group: m.group, env }, t, rates);
      return l ? [l] : [];
    }
    return allGroupLags(data, t, rates).filter((l) => l.topic === m.topic);
  };
  const nowLags = pick(now);
  const thenLags = pick(start);
  const consumers = await queuePathways(ctx.db, m, 'in');
  const consumed = consumers.length ? (await loadStats(ctx.db, { res: 60, from: start, to: end + MINUTE_MS, pathways: consumers, env: m.env || undefined }, { light: true })).reduce((s, r) => s + r.messages, 0) : 0;
  if (!nowLags.length) return { state: 'no_data', value: null, baseline: null, detail: 'No lag or queue depth data' };
  const lagNow = nowLags.reduce((s, l) => s + l.lag, 0);
  const lagThen = thenLags.length ? thenLags.reduce((s, l) => s + l.lag, 0) : null;
  // Commits moving means the group consumes even when its spans are not traced.
  const committed = nowLags.some((l) => (l.consumeRate ?? 0) > 0 && l.basis === 'offsets');
  const growing = lagThen === null ? lagNow > 0 : lagNow > lagThen;
  const stopped = consumed <= 0 && !committed && growing && lagNow >= Math.max(1, m.critical);
  const minutes = Math.round(window / MINUTE_MS);
  return {
    state: stopped ? 'alert' : 'ok',
    value: lagNow,
    baseline: lagThen,
    detail: stopped
      ? `Nothing consumed from ${m.topic}${m.group ? ` by ${m.group}` : ''} in the last ${minutes} min while the backlog grew${lagThen !== null ? ` from ${Math.round(lagThen)}` : ''} to ${Math.round(lagNow)} messages`
      : `${Math.round(consumed)} messages consumed in the last ${minutes} min; backlog ${Math.round(lagNow)} messages`,
  };
}

/** Evaluates a monitor definition at `now` without side effects (also used by the preview endpoint). */
export async function evaluateTarget(ctx: Pick<Ctx, 'db'>, m: MonitorTarget, now = Date.now()): Promise<Evaluation> {
  switch (m.rule) {
    case 'e2e_latency':
      return evalLatency(ctx, m, now);
    case 'lag_seconds':
      return evalLag(ctx, m, now);
    case 'throughput_drop':
      return evalThroughputDrop(ctx, m, now);
    case 'consumer_stopped':
      return evalConsumerStopped(ctx, m, now);
    default:
      return { state: 'no_data', value: null, baseline: null, detail: `Unknown rule ${String(m.rule)}` };
  }
}

const RANK: Record<DsmState, number> = { no_data: -1, ok: 0, warn: 1, alert: 2 };

/** dsm.monitors: evaluates every enabled monitor, pages and resolves on state changes. */
export async function evaluateDsmMonitors(ctx: Ctx, now = Date.now()): Promise<{ evaluated: number; changed: number; failed: number }> {
  const list = (await rows<Record<string, unknown>>(ctx.db, sql`select * from dsm_monitors where enabled order by created_at`)).map(monitorFrom);
  const out = { evaluated: 0, changed: 0, failed: 0 };
  for (const m of list) {
    try {
      const ev = await evaluateTarget(ctx, m, now);
      out.evaluated++;
      if (await applyEvaluation(ctx, m, ev, now)) out.changed++;
    } catch (err) {
      out.failed++;
      ctx.log.warn(`data streams monitor "${m.name}" failed: ${errorMessage(err)}`);
    }
  }
  return out;
}

/** Stores the result; on a state change pages, notifies or resolves. Returns whether the state changed. */
export async function applyEvaluation(ctx: Ctx, m: DsmMonitor, ev: Evaluation, now = Date.now()): Promise<boolean> {
  // No data keeps an open page open (a stopped pipeline is not a recovery) but is shown as such:
  // transitions are taken against the last state acted on, so alert → no data → ok still resolves.
  const changed = ev.state !== m.state;
  const acted = ev.state === 'no_data' ? m.actedState : ev.state;
  await ctx.db.execute(sql`
    update dsm_monitors set state = ${ev.state}, acted_state = ${acted}, value = ${ev.value}, baseline = ${ev.baseline}, detail = ${ev.detail},
      evaluated_at = ${iso(now)}::timestamptz ${changed ? sql`, changed_at = ${iso(now)}::timestamptz` : sql``}
    where id = ${m.id}::uuid`);
  if (ev.state === 'no_data' || RANK[ev.state] === RANK[m.actedState]) return changed;
  await notifyTransition(ctx, m, ev, m.actedState);
  return changed;
}

/** Resolves the page of a monitor that is deleted, disabled or retargeted (its dedup key goes away). */
export async function retireMonitorAlert(ctx: Ctx, m: DsmMonitor, reason: string): Promise<void> {
  if (m.actedState === 'alert' && m.serviceId) await resolveServiceAlerts(ctx, m.serviceId, dsmDedupKey(m), reason);
}

async function notifyTransition(ctx: Ctx, m: DsmMonitor, ev: Evaluation, before: DsmState): Promise<void> {
  const dedupKey = dsmDedupKey(m);
  const label = RULE_LABELS[m.rule]?.label ?? m.rule;
  const info = m.pathway ? (await loadPathways(ctx.db, [m.pathway])).get(m.pathway) : undefined;
  const target = targetLabel(m, info ? pathwayName(info.chain) : undefined);
  const url = m.pathway ? `/data-streams/pathways/${m.pathway}` : m.topic ? `/data-streams/queues/${encodeURIComponent(m.system)}/${encodeURIComponent(m.topic)}` : '/data-streams/monitors';
  const fields = [
    { name: 'Rule', value: label },
    { name: 'Target', value: target },
    ...(m.env ? [{ name: 'Env', value: m.env }] : []),
    { name: 'Value', value: ev.value === null ? 'n/a' : `${ev.value} ${RULE_LABELS[m.rule]?.unit ?? ''}`.trim() },
  ];
  const text = [m.message, ev.detail].filter(Boolean).join('\n');
  if (ev.state === 'alert') {
    if (m.serviceId) {
      await createAlert(
        ctx,
        {
          serviceId: m.serviceId,
          summary: `${m.name}: ${label} on ${target}`,
          details: text,
          severity: m.severity,
          source: 'data-streams',
          dedupKey,
          meta: { dsmMonitorId: m.id, rule: m.rule, value: ev.value, url },
        },
        { via: 'monitor', name: 'Data Streams' },
      );
    }
    if (m.channelIds.length) {
      await notifyChannels(ctx, m.channelIds, noticeMessage(ctx, { title: `[Data Streams] ${m.name}`, text, url, state: 'triggered', severity: m.severity, fields, dedupKey }));
    }
    return;
  }
  if (ev.state === 'warn') {
    if (before === 'alert' && m.serviceId) await resolveServiceAlerts(ctx, m.serviceId, dedupKey, 'Data streams monitor below critical');
    if (m.channelIds.length) {
      await notifyChannels(ctx, m.channelIds, noticeMessage(ctx, { title: `[Data Streams] ${m.name}`, text, url, state: 'degraded', severity: 'warning', fields, dedupKey }));
    }
    return;
  }
  // ok: recovered
  if (m.serviceId) await resolveServiceAlerts(ctx, m.serviceId, dedupKey, 'Data streams monitor recovered');
  if (m.channelIds.length) {
    await notifyChannels(ctx, m.channelIds, noticeMessage(ctx, { title: `[Data Streams] ${m.name} recovered`, text: ev.detail, url, state: 'resolved', severity: 'info', fields, dedupKey }));
  }
}
