// Product metric monitors: alert when a product metric (an insight series or a funnel's conversion)
// crosses a threshold or changes sharply against the previous day or week. Monitors notify
// channels, or page the on-call of a service through an Opsvorn alert, and resolve automatically when
// the metric recovers.
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import { badRequest, errorMessage, notFound } from '../../lib/util';
import { noticeMessage, notifyChannels } from '../../notify/send';
import { commonWhere, matcherSql } from './filters';
import { evaluateFunnel, stepLabel } from './funnels';
import { mathSql, seriesLabel } from './insights';
import { andAll, DAY_MS, isoOf, isoOrNull, jsonOf, jsonParam, num, numOrNull, query, strOrNull, tsParam } from './sqlutil';
import type { AnalyticsMonitor, MonitorCondition, MonitorEvaluation, MonitorQuery, MonitorState } from './types';

export const MONITOR_LOOP_MS = 60_000;
const SEVERITIES = ['critical', 'high', 'warning', 'info'] as const;

export interface MonitorInput {
  name: string;
  enabled?: boolean;
  query: MonitorQuery;
  condition: MonitorCondition;
  windowMinutes?: number;
  lagMinutes?: number;
  minSample?: number;
  intervalMinutes?: number;
  action?: 'notify' | 'page';
  channelIds?: string[];
  serviceId?: string | null;
  severity?: AnalyticsMonitor['severity'];
}

type MonitorSpec = Pick<AnalyticsMonitor, 'query' | 'condition' | 'windowMinutes' | 'lagMinutes' | 'minSample'>;

function monitorRow(r: Record<string, unknown>): AnalyticsMonitor {
  const q = jsonOf<MonitorQuery>(r.query, { kind: 'insight', series: { event: '$any' } });
  return {
    id: String(r.id),
    name: String(r.name),
    enabled: Boolean(r.enabled),
    kind: q.kind === 'funnel' ? 'funnel' : 'insight',
    query: q,
    condition: jsonOf<MonitorCondition>(r.condition, { type: 'threshold', op: 'below', value: 0 }),
    windowMinutes: num(r.window_minutes),
    lagMinutes: num(r.lag_minutes),
    minSample: num(r.min_sample),
    intervalMinutes: num(r.interval_minutes),
    action: r.action === 'page' ? 'page' : 'notify',
    channelIds: jsonOf<string[]>(r.channel_ids, []),
    serviceId: strOrNull(r.service_id),
    severity: (SEVERITIES as readonly string[]).includes(String(r.severity)) ? (String(r.severity) as AnalyticsMonitor['severity']) : 'high',
    state: (['ok', 'alert', 'no_data'].includes(String(r.state)) ? String(r.state) : 'no_data') as MonitorState,
    lastValue: numOrNull(r.last_value),
    lastBaseline: numOrNull(r.last_baseline),
    lastSample: numOrNull(r.last_sample),
    lastEvaluatedAt: isoOrNull(r.last_evaluated_at),
    lastTriggeredAt: isoOrNull(r.last_triggered_at),
    lastError: strOrNull(r.last_error),
    createdAt: isoOf(r.created_at),
    updatedAt: isoOf(r.updated_at),
  };
}

// ---------------------------------------------------------------- evaluation

/** The metric over [from, to): its value and the sample it was computed from. */
async function measure(ctx: Pick<Ctx, 'db'>, q: MonitorQuery, from: number, to: number, now: number): Promise<{ value: number | null; sample: number }> {
  if (q.kind === 'funnel') {
    const ev = await evaluateFunnel(ctx, { steps: q.steps, windowMinutes: q.windowMinutes ?? 60, order: q.order, filters: q.filters, segmentId: q.segmentId, from, to }, now);
    const entered = ev.persons.length;
    const converted = ev.persons.filter((p) => p.level === ev.n).length;
    return { value: entered ? (converted / entered) * 100 : null, sample: entered };
  }
  const where: SQL[] = [...(await commonWhere(ctx, 'e', { filters: q.filters, segmentId: q.segmentId, from, to }, from, to)), matcherSql('e', q.series)];
  const [row] = await query<{ v: unknown; n: unknown }>(ctx, sql`select ${mathSql('e', q.series)} as v, count(*) as n from analytics_events e where ${andAll(where)}`);
  const sample = num(row?.n);
  const math = q.series.math ?? 'total';
  const value = numOrNull(row?.v) ?? (math === 'total' || math === 'uniques' || math === 'sum' ? 0 : null);
  return { value, sample };
}

function metricName(q: MonitorQuery): string {
  if (q.kind === 'funnel') return `Conversion ${stepLabel(q.steps[0]!)} → ${stepLabel(q.steps[q.steps.length - 1]!)}`;
  return seriesLabel(q.series);
}

const fmt = (v: number, unit: string) => `${Number(v.toFixed(Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 10 ? 1 : 2))}${unit}`;

/** Evaluates a monitor definition at `now` (does not change any state). */
export async function evaluateMonitor(ctx: Pick<Ctx, 'db'>, m: MonitorSpec, now = Date.now()): Promise<MonitorEvaluation> {
  const to = now - Math.max(0, m.lagMinutes) * 60_000;
  const from = to - Math.max(1, m.windowMinutes) * 60_000;
  const cur = await measure(ctx, m.query, from, to, now);
  const unit = m.query.kind === 'funnel' ? '%' : '';
  const sampleText = m.query.kind === 'funnel' ? `${cur.sample} people entered` : `${cur.sample} events`;
  const name = metricName(m.query);
  if (cur.sample < m.minSample || cur.value === null) {
    return { value: cur.value, baseline: null, sample: cur.sample, state: 'no_data', breached: false, message: `Not enough data: ${sampleText}, the monitor needs ${m.minSample}` };
  }
  const c = m.condition;
  if (c.type === 'threshold') {
    const breached = c.op === 'below' ? cur.value < c.value : cur.value > c.value;
    const message = `${name} ${fmt(cur.value, unit)} is ${breached ? '' : 'not '}${c.op} ${fmt(c.value, unit)} (${sampleText})`;
    return { value: cur.value, baseline: null, sample: cur.sample, state: breached ? 'alert' : 'ok', breached, message };
  }
  const shift = c.compareTo === '1d' ? DAY_MS : 7 * DAY_MS;
  const base = await measure(ctx, m.query, from - shift, to - shift, now - shift);
  if (base.value === null || base.value === 0) {
    return { value: cur.value, baseline: base.value, sample: cur.sample, state: 'no_data', breached: false, message: `No baseline ${c.compareTo === '1d' ? 'a day' : 'a week'} earlier` };
  }
  const change = ((cur.value - base.value) / Math.abs(base.value)) * 100;
  const breached = c.op === 'drop' ? change <= -c.pct : change >= c.pct;
  const when = c.compareTo === '1d' ? 'a day earlier' : 'a week earlier';
  const message = `${name} ${fmt(cur.value, unit)} is ${fmt(Math.abs(change), '%')} ${change < 0 ? 'lower' : 'higher'} than ${when} (${fmt(base.value, unit)}; ${sampleText})`;
  return { value: cur.value, baseline: base.value, sample: cur.sample, state: breached ? 'alert' : 'ok', breached, message };
}

// ---------------------------------------------------------------- state changes

const dedupKeyOf = (id: string) => `analytics:${id}`;
const linkOf = (id: string) => `/product-analytics/monitors/${id}`;

/** Evaluates a stored monitor, records the result and notifies or pages on state changes. */
export async function runMonitor(ctx: Ctx, id: string, now = Date.now()): Promise<{ monitor: AnalyticsMonitor; evaluation: MonitorEvaluation | null }> {
  const [row] = await query<Record<string, unknown>>(ctx, sql`select * from analytics_monitors where id = ${id}`);
  if (!row) throw notFound('Monitor');
  const m = monitorRow(row);
  let evaluation: MonitorEvaluation;
  try {
    evaluation = await evaluateMonitor(ctx, m, now);
  } catch (err) {
    const message = errorMessage(err).slice(0, 500);
    await ctx.db.execute(sql`update analytics_monitors set last_error = ${message}, last_evaluated_at = ${tsParam(now)} where id = ${id}`);
    ctx.log.warn(`analytics: monitor ${id} evaluation failed: ${message}`);
    return { monitor: { ...m, lastError: message, lastEvaluatedAt: new Date(now).toISOString() }, evaluation: null };
  }
  const prev = m.state;
  // Missing data does not resolve an alert: the metric has not recovered, there is just too little of it.
  const next: MonitorState = evaluation.state === 'no_data' && prev === 'alert' ? 'alert' : evaluation.state;
  const triggered = next === 'alert' && prev !== 'alert';
  const recovered = prev === 'alert' && next === 'ok';
  await ctx.db.execute(sql`
    update analytics_monitors set state = ${next}, last_value = ${evaluation.value}, last_baseline = ${evaluation.baseline},
      last_sample = ${evaluation.sample}, last_evaluated_at = ${tsParam(now)}, last_error = null
      ${triggered ? sql`, last_triggered_at = ${tsParam(now)}` : sql``}
    where id = ${id}`);
  await ctx.db.execute(sql`
    insert into analytics_monitor_history (monitor_id, ts, value, baseline, sample, state)
    values (${id}, ${tsParam(now)}, ${evaluation.value}, ${evaluation.baseline}, ${evaluation.sample}, ${next})`);
  if (triggered || recovered) await announce(ctx, m, evaluation, triggered ? 'triggered' : 'resolved');
  const [after] = await query<Record<string, unknown>>(ctx, sql`select * from analytics_monitors where id = ${id}`);
  return { monitor: monitorRow(after ?? row), evaluation };
}

async function announce(ctx: Ctx, m: AnalyticsMonitor, e: MonitorEvaluation, state: 'triggered' | 'resolved'): Promise<void> {
  const title = state === 'triggered' ? `Product metric alert: ${m.name}` : `Recovered: ${m.name}`;
  if (m.channelIds.length) {
    try {
      await notifyChannels(
        ctx,
        m.channelIds,
        noticeMessage(ctx, {
          title,
          text: e.message,
          url: linkOf(m.id),
          state,
          severity: state === 'triggered' ? m.severity : 'info',
          fields: [
            { name: 'Value', value: e.value === null ? 'n/a' : String(Math.round(e.value * 100) / 100) },
            ...(e.baseline !== null ? [{ name: 'Baseline', value: String(Math.round(e.baseline * 100) / 100) }] : []),
            { name: 'Sample', value: String(e.sample) },
          ],
          data: { monitorId: m.id, value: e.value, baseline: e.baseline, sample: e.sample },
          dedupKey: dedupKeyOf(m.id),
        }),
      );
    } catch (err) {
      ctx.log.warn(`analytics: monitor ${m.id} notification failed: ${errorMessage(err)}`);
    }
  }
  if (m.action !== 'page' || !m.serviceId) return;
  try {
    if (state === 'triggered') {
      await createAlert(
        ctx,
        {
          serviceId: m.serviceId,
          summary: `${m.name}: ${e.message}`,
          details: `${e.message}\n\nProduct analytics monitor: ${ctx.config.baseUrl.replace(/\/$/, '')}${linkOf(m.id)}`,
          severity: m.severity,
          source: 'analytics',
          dedupKey: dedupKeyOf(m.id),
          meta: { analyticsMonitorId: m.id, value: e.value, baseline: e.baseline, sample: e.sample },
        },
        { via: 'analytics', name: 'Opsvorn Product Analytics' },
      );
    } else {
      await resolveServiceAlerts(ctx, m.serviceId, dedupKeyOf(m.id), 'analytics');
    }
  } catch (err) {
    ctx.log.warn(`analytics: monitor ${m.id} paging failed: ${errorMessage(err)}`);
  }
}

/** Evaluates every enabled monitor whose interval has elapsed. */
export async function runDueMonitors(ctx: Ctx, now = Date.now()): Promise<number> {
  const due = await query<{ id: string }>(
    ctx,
    sql`select id from analytics_monitors where enabled
          and (last_evaluated_at is null or last_evaluated_at + interval_minutes * interval '1 minute' <= ${tsParam(now + 5_000)})
        order by last_evaluated_at nulls first limit 200`,
  );
  for (const { id } of due) await runMonitor(ctx, id, now);
  return due.length;
}

// ---------------------------------------------------------------- CRUD

function validate(input: MonitorInput): void {
  const q = input.query;
  if (q?.kind === 'funnel') {
    if (!Array.isArray(q.steps) || q.steps.length < 2) throw badRequest('A funnel monitor needs at least two steps');
  } else if (q?.kind === 'insight') {
    if (!q.series?.event) throw badRequest('Pick the event to monitor');
  } else throw badRequest('Unknown monitor kind');
  const c = input.condition;
  if (c?.type === 'threshold') {
    if (!Number.isFinite(c.value)) throw badRequest('Set the threshold');
  } else if (c?.type === 'change') {
    if (!Number.isFinite(c.pct) || c.pct <= 0) throw badRequest('Set the change percentage');
  } else throw badRequest('Unknown condition');
  if (input.action === 'page' && !input.serviceId) throw badRequest('Pick the service to page');
}

async function checkService(ctx: Pick<Ctx, 'db'>, serviceId: string | null | undefined): Promise<void> {
  if (!serviceId) return;
  const [s] = await query<{ id: string }>(ctx, sql`select id from services where id = ${serviceId}`);
  if (!s) throw badRequest('Unknown service');
}

const clampMinutes = (v: number | undefined, def: number, max: number) => Math.min(Math.max(Math.trunc(v ?? def), 1), max);

export async function listMonitors(ctx: Pick<Ctx, 'db'>): Promise<AnalyticsMonitor[]> {
  const list = await query<Record<string, unknown>>(ctx, sql`select * from analytics_monitors order by (state = 'alert') desc, name`);
  return list.map(monitorRow);
}

export async function getMonitor(ctx: Pick<Ctx, 'db'>, id: string, now = Date.now()) {
  const [row] = await query<Record<string, unknown>>(ctx, sql`select * from analytics_monitors where id = ${id}`);
  if (!row) throw notFound('Monitor');
  const history = await query<Record<string, unknown>>(
    ctx,
    sql`select ts, value, baseline, sample, state from analytics_monitor_history where monitor_id = ${id} and ts >= ${tsParam(now - 7 * DAY_MS)} order by ts`,
  );
  return {
    ...monitorRow(row),
    history: history.map((h) => ({ ts: isoOf(h.ts), value: numOrNull(h.value), baseline: numOrNull(h.baseline), sample: num(h.sample), state: String(h.state) as MonitorState })),
  };
}

export async function createMonitor(ctx: Pick<Ctx, 'db'>, input: MonitorInput, userId: string | null): Promise<AnalyticsMonitor> {
  validate(input);
  await checkService(ctx, input.serviceId);
  const name = input.name.trim().slice(0, 200);
  if (!name) throw badRequest('Name the monitor');
  const [row] = await query<Record<string, unknown>>(
    ctx,
    sql`insert into analytics_monitors (name, enabled, kind, query, condition, window_minutes, lag_minutes, min_sample, interval_minutes,
          action, channel_ids, service_id, severity, created_by)
        values (${name}, ${input.enabled ?? true}, ${input.query.kind}, ${jsonParam(input.query)}, ${jsonParam(input.condition)},
          ${clampMinutes(input.windowMinutes, 60, 30 * 1440)}, ${Math.min(Math.max(Math.trunc(input.lagMinutes ?? 0), 0), 1440)},
          ${Math.max(Math.trunc(input.minSample ?? 0), 0)}, ${clampMinutes(input.intervalMinutes, 5, 1440)},
          ${input.action ?? 'notify'}, ${jsonParam(input.channelIds ?? [])}, ${input.serviceId ?? null}, ${input.severity ?? 'high'}, ${userId})
        returning *`,
  );
  return monitorRow(row!);
}

export async function updateMonitor(ctx: Ctx, id: string, patch: Partial<MonitorInput>): Promise<AnalyticsMonitor> {
  const [cur] = await query<Record<string, unknown>>(ctx, sql`select * from analytics_monitors where id = ${id}`);
  if (!cur) throw notFound('Monitor');
  const m = monitorRow(cur);
  const merged: MonitorInput = {
    name: patch.name ?? m.name,
    enabled: patch.enabled ?? m.enabled,
    query: patch.query ?? m.query,
    condition: patch.condition ?? m.condition,
    windowMinutes: patch.windowMinutes ?? m.windowMinutes,
    lagMinutes: patch.lagMinutes ?? m.lagMinutes,
    minSample: patch.minSample ?? m.minSample,
    intervalMinutes: patch.intervalMinutes ?? m.intervalMinutes,
    action: patch.action ?? m.action,
    channelIds: patch.channelIds ?? m.channelIds,
    serviceId: patch.serviceId !== undefined ? patch.serviceId : m.serviceId,
    severity: patch.severity ?? m.severity,
  };
  validate(merged);
  await checkService(ctx, merged.serviceId);
  const name = merged.name.trim().slice(0, 200);
  if (!name) throw badRequest('Name the monitor');
  const definitionChanged = patch.query !== undefined || patch.condition !== undefined || patch.windowMinutes !== undefined || patch.lagMinutes !== undefined;
  // A paging monitor that stops paging (disabled, other service, notify only) closes its open alert.
  const stopsPaging = m.state === 'alert' && m.action === 'page' && m.serviceId && (!merged.enabled || merged.action !== 'page' || merged.serviceId !== m.serviceId);
  if (stopsPaging) await resolveServiceAlerts(ctx, m.serviceId!, dedupKeyOf(id), 'analytics').catch(() => 0);
  // A changed definition is re-evaluated on the next loop; an alerting monitor stays alerting until
  // then, so a recovery still resolves its alert.
  const reevaluate = !merged.enabled || definitionChanged;
  await ctx.db.execute(sql`
    update analytics_monitors set name = ${name}, enabled = ${merged.enabled ?? true}, kind = ${merged.query.kind}, query = ${jsonParam(merged.query)},
      condition = ${jsonParam(merged.condition)}, window_minutes = ${clampMinutes(merged.windowMinutes, 60, 30 * 1440)},
      lag_minutes = ${Math.min(Math.max(Math.trunc(merged.lagMinutes ?? 0), 0), 1440)}, min_sample = ${Math.max(Math.trunc(merged.minSample ?? 0), 0)},
      interval_minutes = ${clampMinutes(merged.intervalMinutes, 5, 1440)}, action = ${merged.action ?? 'notify'},
      channel_ids = ${jsonParam(merged.channelIds ?? [])}, service_id = ${merged.serviceId ?? null}, severity = ${merged.severity ?? 'high'},
      ${merged.enabled ? sql`` : sql`state = 'no_data',`} ${reevaluate ? sql`last_evaluated_at = null,` : sql``} updated_at = now()
    where id = ${id}`);
  const [row] = await query<Record<string, unknown>>(ctx, sql`select * from analytics_monitors where id = ${id}`);
  return monitorRow(row!);
}

export async function deleteMonitor(ctx: Ctx, id: string): Promise<void> {
  const [cur] = await query<Record<string, unknown>>(ctx, sql`select * from analytics_monitors where id = ${id}`);
  if (!cur) throw notFound('Monitor');
  const m = monitorRow(cur);
  if (m.state === 'alert' && m.action === 'page' && m.serviceId) await resolveServiceAlerts(ctx, m.serviceId, dedupKeyOf(id), 'analytics').catch(() => 0);
  await ctx.db.execute(sql`delete from analytics_monitors where id = ${id}`);
}

/** Recent values of a monitor's metric at its interval, for the editor's preview chart. */
export async function previewMonitor(ctx: Pick<Ctx, 'db'>, input: MonitorInput, now = Date.now(), points = 24) {
  validate(input);
  const spec: MonitorSpec = {
    query: input.query,
    condition: input.condition,
    windowMinutes: clampMinutes(input.windowMinutes, 60, 30 * 1440),
    lagMinutes: Math.min(Math.max(Math.trunc(input.lagMinutes ?? 0), 0), 1440),
    minSample: Math.max(Math.trunc(input.minSample ?? 0), 0),
  };
  const step = spec.windowMinutes * 60_000;
  const out: Array<{ ts: string } & MonitorEvaluation> = [];
  for (let i = Math.min(Math.max(points, 1), 48) - 1; i >= 0; i--) {
    const at = now - i * step;
    out.push({ ts: new Date(at).toISOString(), ...(await evaluateMonitor(ctx, spec, at)) });
  }
  return out;
}
