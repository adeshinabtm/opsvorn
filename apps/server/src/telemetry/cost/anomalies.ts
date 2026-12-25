// Cost anomaly detection: daily usage cost per provider / account / cloud service compared with a
// robust baseline (median and MAD of the previous 28 days). Consecutive anomalous days form one
// anomaly, keyed by its first day; it stays open while the cost is still elevated and resolves
// itself when the cost is back to normal (or the new level has become the baseline).
import { and, desc, eq, gte, inArray, lte, type SQL, sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { costAnomalies, services } from '../../db/schema';
import { ackAlert, createAlert, resolveAlert } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { errorMessage, notFound } from '../../lib/util';
import { noticeMessage, notifyChannels } from '../../notify/send';
import {
  addDays,
  type CostAnomaly,
  type CostAnomalyContributor,
  type CostAnomalyDetail,
  type CostAnomalySettings,
  type CostAnomalyStatus,
  dayOf,
  dayRange,
  daysBetween,
  formatBucket,
  formatCost,
  providerLabel,
} from '../../shared/cost';
import { costBounds } from './data';
import { mad, median } from './forecast';
import { loadCostSettings } from './settings';
import { joinsFor, fromSql, num } from './sqlbase';

type AnomalyRow = typeof costAnomalies.$inferSelect;

export const BASELINE_DAYS = 28;
const MIN_BASELINE = 14;
const DEFAULT_WINDOW = 60;
/** New anomalies notify and page only when they started this close to the latest data. */
const RECENT_DAYS = 2;
/** …and the latest data is this fresh. */
const FRESH_DAYS = 4;
const OPSVORN_ACTOR = { via: 'cost anomaly detection', name: 'Opsvorn' };

export interface DayScore {
  expected: number;
  spread: number;
  score: number;
  delta: number;
  pct: number;
  flagged: boolean;
}

/** Scores one day against its baseline (null when the baseline is too short). */
export function scoreDay(actual: number, baseline: number[], s: Pick<CostAnomalySettings, 'minScore' | 'minIncrease' | 'minPercent'>): DayScore | null {
  if (baseline.length < MIN_BASELINE) return null;
  const med = median(baseline);
  const spread = Math.max(1.4826 * mad(baseline, med), 0.03 * Math.abs(med), 0.5);
  const delta = actual - med;
  const score = delta / spread;
  const pct = med > 0 ? (delta / med) * 100 : delta > 0 ? Number.POSITIVE_INFINITY : 0;
  return { expected: med, spread, score, delta, pct, flagged: score >= s.minScore && delta >= s.minIncrease && pct >= s.minPercent };
}

export function toAnomaly(row: AnomalyRow, serviceName: string | null = null): CostAnomaly {
  const delta = row.actual - row.expected;
  return {
    id: row.id,
    scopeKey: row.scopeKey,
    day: row.day,
    provider: row.provider,
    billingAccountId: row.billingAccountId,
    accountName: row.accountName,
    service: row.service,
    actual: row.actual,
    expected: row.expected,
    spread: row.spread,
    score: row.score,
    delta,
    pct: row.expected > 0 ? (delta / row.expected) * 100 : null,
    status: row.status as CostAnomalyStatus,
    contributors: row.contributors,
    team: row.team,
    opsvornServiceId: row.opsvornServiceId,
    opsvornServiceName: serviceName,
    alertId: row.alertId,
    notifiedAt: row.notifiedAt?.toISOString() ?? null,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    acknowledgedBy: row.acknowledgedBy,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

interface Scope {
  key: string;
  provider: string;
  account: string;
  accountName: string | null;
  service: string;
  first: string;
  values: Map<string, number>;
}

interface Run {
  scope: Scope;
  day: string;
  lastFlagged: string;
  /** Last day with data for the scope's account. */
  through: string;
  actual: number;
  expected: number;
  spread: number;
  score: number;
  ongoing: boolean;
}

const scopeKeyOf = (provider: string, account: string, service: string) => `${provider}|${account}|${service}`;
const accountSql = sql`coalesce(nullif(ci.sub_account_id, ''), ci.billing_account_id)`;
const scopeWhere = (s: { provider: string; account: string; service: string }) =>
  sql`ci.provider = ${s.provider} and ${accountSql} = ${s.account} and ci.service = ${s.service} and ci.charge_category = 'Usage'`;

/** Daily usage cost per scope over a range, and the last day with data per account. */
async function loadScopes(ctx: Ctx, from: string, to: string): Promise<{ scopes: Map<string, Scope>; accountLast: Map<string, string> }> {
  const list = rows<{ provider: string; account: string; account_name: string | null; service: string; day: string; cost: number | string }>(
    await ctx.db.execute(sql`
      select ci.provider, ${accountSql} as account,
        max(coalesce(nullif(ci.sub_account_name, ''), case when ci.sub_account_id = '' then nullif(ci.billing_account_name, '') end)) as account_name,
        ci.service, ci.day::text as day, sum(ci.effective_cost) as cost
      from ${fromSql(joinsFor())}
      where ci.day between ${from}::date and ${to}::date and ci.charge_category = 'Usage'
      group by 1, 2, 4, 5`),
  );
  const scopes = new Map<string, Scope>();
  const accountLast = new Map<string, string>();
  for (const r of list) {
    const key = scopeKeyOf(r.provider, r.account, r.service);
    let s = scopes.get(key);
    if (!s) {
      s = { key, provider: r.provider, account: r.account, accountName: r.account_name, service: r.service, first: r.day, values: new Map() };
      scopes.set(key, s);
    }
    if (r.day < s.first) s.first = r.day;
    if (r.account_name && !s.accountName) s.accountName = r.account_name;
    s.values.set(r.day, num(r.cost));
    const ak = `${r.provider}|${r.account}`;
    if ((accountLast.get(ak) ?? '') < r.day) accountLast.set(ak, r.day);
  }
  return { scopes, accountLast };
}

/** Anomalous runs of consecutive days in a scope. */
function scopeRuns(scope: Scope, through: string, from: string, settings: CostAnomalySettings): Run[] {
  if (scope.first > through) return [];
  const days = dayRange(scope.first, through);
  const values = days.map((d) => scope.values.get(d) ?? 0);
  const runs: Run[] = [];
  let current: Run | null = null;
  for (let i = MIN_BASELINE; i < days.length; i++) {
    const s = scoreDay(values[i]!, values.slice(Math.max(0, i - BASELINE_DAYS), i), settings);
    if (s?.flagged) {
      if (!current) {
        current = {
          scope,
          day: days[i]!,
          lastFlagged: days[i]!,
          through,
          actual: values[i]!,
          expected: s.expected,
          spread: s.spread,
          score: s.score,
          ongoing: false,
        };
        runs.push(current);
      } else {
        current.lastFlagged = days[i]!;
      }
    } else {
      current = null;
    }
  }
  for (const r of runs) r.ongoing = r.lastFlagged === through;
  return runs.filter((r) => r.lastFlagged >= from);
}

/** Resources that explain most of the increase on the anomaly's first day. */
async function contributorsFor(ctx: Ctx, run: Run, baselineDays: number): Promise<CostAnomalyContributor[]> {
  const start = addDays(run.day, -baselineDays);
  const list = rows<{ resource_id: string; usage_type: string; region: string; actual: number | string; base: number | string }>(
    await ctx.db.execute(sql`
      select ci.resource_id, ci.usage_type, ci.region,
        sum(case when ci.day = ${run.day}::date then ci.effective_cost else 0 end) as actual,
        sum(case when ci.day < ${run.day}::date then ci.effective_cost else 0 end) as base
      from ${fromSql(joinsFor())}
      where ${scopeWhere(run.scope)} and ci.day between ${start}::date and ${run.day}::date
      group by 1, 2, 3
      order by sum(case when ci.day = ${run.day}::date then ci.effective_cost else 0 end)
        - sum(case when ci.day < ${run.day}::date then ci.effective_cost else 0 end) / ${baselineDays} desc
      limit 10`),
  );
  return list
    .map((r) => {
      const actual = num(r.actual);
      const expected = num(r.base) / baselineDays;
      return { resourceId: r.resource_id, usageType: r.usage_type, region: r.region, actual, expected, delta: actual - expected };
    })
    .filter((c) => c.delta > 0);
}

/** The team and Opsvorn service that own most of the scope's cost on a day. */
async function attributionFor(ctx: Ctx, run: Run): Promise<{ team: string | null; serviceId: string | null }> {
  const pick = async (dim: 'team' | 'opsvorn_service') => {
    const expr = dim === 'team' ? sql`coalesce(ts.target, ci.team, '')` : sql`coalesce(ss.target, ci.service_id::text, '')`;
    const factor = dim === 'team' ? sql`coalesce(ts.fraction, 1)` : sql`coalesce(ss.fraction, 1)`;
    const [r] = rows<{ v: string }>(
      await ctx.db.execute(sql`
        select ${expr} as v, sum(ci.effective_cost * ${factor}) as cost
        from ${fromSql(joinsFor(dim))}
        where ${scopeWhere(run.scope)} and ci.day = ${run.day}::date and ${expr} <> ''
        group by 1 order by 2 desc limit 1`),
    );
    return r?.v ?? null;
  };
  return { team: await pick('team'), serviceId: await pick('opsvorn_service') };
}

export interface DetectionResult {
  scopes: number;
  flagged: number;
  created: number;
  resolved: number;
  notified: number;
  paged: number;
}

function anomalyTitle(a: { provider: string; service: string; accountName: string | null; billingAccountId: string }): string {
  const account = a.accountName || a.billingAccountId;
  return `${providerLabel(a.provider)} ${a.service || 'cost'}${account ? ` in ${account}` : ''}`;
}

/**
 * Detects anomalies over `from`..`to` (default: the 60 days ending at the latest data). New
 * anomalies that are still ongoing and recent notify the configured channels and page when large.
 */
export async function detectAnomalies(ctx: Ctx, opts: { from?: string; to?: string; today?: string; notify?: boolean } = {}): Promise<DetectionResult> {
  return ctx.mutex.run('cost:anomalies', async () => {
    const result: DetectionResult = { scopes: 0, flagged: 0, created: 0, resolved: 0, notified: 0, paged: 0 };
    const bounds = await costBounds(ctx);
    if (!bounds.last) return result;
    const settings = (await loadCostSettings(ctx)).anomaly;
    const today = opts.today ?? dayOf(Date.now());
    const to = opts.to && opts.to < bounds.last ? opts.to : bounds.last;
    const from = opts.from && opts.from <= to ? opts.from : addDays(to, -(DEFAULT_WINDOW - 1));
    const loadFrom = addDays(from, -BASELINE_DAYS);
    const { scopes, accountLast } = await loadScopes(ctx, loadFrom, to);
    result.scopes = scopes.size;
    const runs: Run[] = [];
    for (const scope of scopes.values()) {
      runs.push(...scopeRuns(scope, accountLast.get(`${scope.provider}|${scope.account}`) ?? to, from, settings));
    }
    result.flagged = runs.length;

    const existing = await ctx.db.select().from(costAnomalies).where(gte(costAnomalies.day, loadFrom));
    const byKey = new Map(existing.map((a) => [`${a.scopeKey}#${a.day}`, a]));
    const seen = new Set<string>();
    const now = new Date();
    const autoResolve = async (a: AnomalyRow) => {
      await ctx.db.update(costAnomalies).set({ status: 'resolved', resolvedAt: now, updatedAt: now }).where(eq(costAnomalies.id, a.id));
      if (a.alertId) await resolveAlert(ctx, a.alertId, OPSVORN_ACTOR).catch(() => undefined);
      result.resolved++;
    };

    for (const run of runs.sort((a, b) => a.day.localeCompare(b.day))) {
      const key = `${run.scope.key}#${run.day}`;
      seen.add(key);
      const prev = byKey.get(key);
      if (prev) {
        await ctx.db
          .update(costAnomalies)
          .set({ actual: run.actual, expected: run.expected, spread: run.spread, score: run.score, updatedAt: now })
          .where(eq(costAnomalies.id, prev.id));
        if (!run.ongoing && (prev.status === 'open' || prev.status === 'acknowledged')) await autoResolve(prev);
        continue;
      }
      const contributors = await contributorsFor(ctx, run, BASELINE_DAYS);
      const owner = await attributionFor(ctx, run);
      const [row] = await ctx.db
        .insert(costAnomalies)
        .values({
          scopeKey: run.scope.key,
          day: run.day,
          provider: run.scope.provider,
          billingAccountId: run.scope.account,
          accountName: run.scope.accountName,
          service: run.scope.service,
          actual: run.actual,
          expected: run.expected,
          spread: run.spread,
          score: run.score,
          status: run.ongoing ? 'open' : 'resolved',
          resolvedAt: run.ongoing ? null : now,
          contributors,
          team: owner.team,
          opsvornServiceId: owner.serviceId,
        })
        .returning();
      result.created++;
      const recent = run.ongoing && daysBetween(run.day, run.through) <= RECENT_DAYS && daysBetween(run.through, today) <= FRESH_DAYS;
      if (row && recent && opts.notify !== false) {
        try {
          await announce(ctx, row, settings, result);
        } catch (err) {
          ctx.log.warn(`cost: anomaly notification failed: ${errorMessage(err)}`);
        }
      }
    }

    for (const a of existing) {
      if (a.status !== 'open' && a.status !== 'acknowledged') continue;
      if (a.day <= to && !seen.has(`${a.scopeKey}#${a.day}`)) await autoResolve(a);
    }
    const stale = await ctx.db
      .select()
      .from(costAnomalies)
      .where(and(inArray(costAnomalies.status, ['open', 'acknowledged']), lte(costAnomalies.day, addDays(loadFrom, -1))));
    for (const a of stale) await autoResolve(a);
    return result;
  });
}

async function announce(ctx: Ctx, row: AnomalyRow, settings: CostAnomalySettings, result: DetectionResult): Promise<void> {
  const a = toAnomaly(row);
  const title = `Cost anomaly: ${anomalyTitle(a)}`;
  const text = `${formatCost(a.actual)} on ${formatBucket(a.day, 'day')}, expected about ${formatCost(a.expected)} (+${formatCost(a.delta)}${a.pct !== null ? `, +${a.pct.toFixed(0)}%` : ''}).`;
  const top = a.contributors[0];
  const fields = [
    { name: 'Day', value: a.day },
    { name: 'Cost', value: formatCost(a.actual) },
    { name: 'Expected', value: formatCost(a.expected) },
    ...(top ? [{ name: 'Top resource', value: `${top.resourceId || top.usageType} (+${formatCost(top.delta)})` }] : []),
    ...(a.team ? [{ name: 'Team', value: a.team }] : []),
  ];
  const url = `/cost/anomalies/${a.id}`;
  if (settings.channelIds.length) {
    await notifyChannels(
      ctx,
      settings.channelIds,
      noticeMessage(ctx, {
        title,
        text,
        url,
        state: 'triggered',
        severity: 'warning',
        fields,
        data: { anomalyId: a.id, scope: a.scopeKey, day: a.day, actual: a.actual, expected: a.expected },
        dedupKey: `cost:anomaly:${a.scopeKey}:${a.day}`,
      }),
    );
    result.notified++;
  }
  const serviceId = a.opsvornServiceId ?? settings.pageServiceId;
  let alertId: number | null = null;
  if (settings.pageAbove > 0 && a.delta >= settings.pageAbove && serviceId) {
    const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
    if (svc) {
      const { alert } = await createAlert(
        ctx,
        {
          serviceId: svc.id,
          summary: `${title}: ${formatCost(a.actual)}/day, expected ${formatCost(a.expected)}`,
          details: `${text}\n\n${a.contributors
            .slice(0, 5)
            .map((c) => `- ${c.resourceId || '(no resource)'} ${c.usageType}: ${formatCost(c.actual)} (+${formatCost(c.delta)})`)
            .join('\n')}`,
          severity: 'high',
          source: 'cost',
          dedupKey: `cost:anomaly:${a.scopeKey}:${a.day}`,
          meta: { anomalyId: a.id, url },
        },
        OPSVORN_ACTOR,
      );
      alertId = alert.id;
      result.paged++;
    }
  }
  await ctx.db
    .update(costAnomalies)
    .set({ notifiedAt: new Date(), ...(alertId ? { alertId } : {}) })
    .where(eq(costAnomalies.id, row.id));
}

async function serviceNames(ctx: Ctx, ids: (string | null)[]): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter((id): id is string => !!id))];
  if (!list.length) return new Map();
  const res = await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, list));
  return new Map(res.map((s) => [s.id, s.name]));
}

export async function listAnomalies(ctx: Ctx, opts: { status?: string; from?: string; to?: string; limit?: number } = {}): Promise<CostAnomaly[]> {
  const conds: SQL[] = [];
  if (opts.status === 'active') conds.push(inArray(costAnomalies.status, ['open', 'acknowledged']));
  else if (opts.status) conds.push(eq(costAnomalies.status, opts.status));
  if (opts.from) conds.push(gte(costAnomalies.day, opts.from));
  if (opts.to) conds.push(lte(costAnomalies.day, opts.to));
  const list = await ctx.db
    .select()
    .from(costAnomalies)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(costAnomalies.day), desc(costAnomalies.score))
    .limit(Math.min(Math.max(opts.limit ?? 200, 1), 1000));
  const names = await serviceNames(
    ctx,
    list.map((a) => a.opsvornServiceId),
  );
  return list.map((a) => toAnomaly(a, a.opsvornServiceId ? (names.get(a.opsvornServiceId) ?? null) : null));
}

export async function getAnomaly(ctx: Ctx, id: string): Promise<CostAnomalyDetail> {
  const [row] = await ctx.db.select().from(costAnomalies).where(eq(costAnomalies.id, id));
  if (!row) throw notFound('Anomaly');
  const names = await serviceNames(ctx, [row.opsvornServiceId]);
  const a = toAnomaly(row, row.opsvornServiceId ? (names.get(row.opsvornServiceId) ?? null) : null);
  const settings = (await loadCostSettings(ctx)).anomaly;
  const { last } = await costBounds(ctx);
  const showFrom = addDays(a.day, -BASELINE_DAYS);
  const endCap = addDays(a.day, BASELINE_DAYS);
  const showTo = last && last < endCap ? (last < a.day ? a.day : last) : endCap;
  const loadFrom = addDays(showFrom, -BASELINE_DAYS);
  const values = new Map(
    rows<{ day: string; cost: number | string }>(
      await ctx.db.execute(sql`
        select ci.day::text as day, sum(ci.effective_cost) as cost
        from ${fromSql(joinsFor())}
        where ${scopeWhere({ provider: a.provider, account: a.billingAccountId, service: a.service })}
          and ci.day between ${loadFrom}::date and ${showTo}::date
        group by 1`),
    ).map((r) => [r.day, num(r.cost)]),
  );
  const firstDay = [...values.keys()].sort()[0] ?? showFrom;
  const all = dayRange(firstDay < loadFrom ? loadFrom : firstDay, showTo);
  const dense = all.map((d) => values.get(d) ?? 0);
  const series: CostAnomalyDetail['series'] = [];
  all.forEach((day, i) => {
    if (day < showFrom) return;
    const s = scoreDay(dense[i]!, dense.slice(Math.max(0, i - BASELINE_DAYS), i), settings);
    series.push({ day, cost: dense[i]!, expected: s ? s.expected : null, upper: s ? s.expected + settings.minScore * s.spread : null });
  });
  return { ...a, series };
}

/** Acknowledge, resolve or dismiss (expected change) an anomaly; its page follows. */
export async function setAnomalyStatus(
  ctx: Ctx,
  id: string,
  status: 'acknowledged' | 'resolved' | 'dismissed' | 'open',
  actor: { userId: string | null; name?: string },
  note?: string,
): Promise<CostAnomaly> {
  const [row] = await ctx.db.select().from(costAnomalies).where(eq(costAnomalies.id, id));
  if (!row) throw notFound('Anomaly');
  const now = new Date();
  const [updated] = await ctx.db
    .update(costAnomalies)
    .set({
      status,
      updatedAt: now,
      ...(status === 'acknowledged' ? { acknowledgedBy: actor.userId } : {}),
      ...(status === 'resolved' || status === 'dismissed' ? { resolvedAt: now } : {}),
      ...(status === 'open' ? { resolvedAt: null } : {}),
      ...(note !== undefined ? { note: note.slice(0, 2000) || null } : {}),
    })
    .where(eq(costAnomalies.id, id))
    .returning();
  if (row.alertId) {
    const who = { userId: actor.userId, via: 'web', name: actor.name };
    try {
      if (status === 'acknowledged') await ackAlert(ctx, row.alertId, who);
      if (status === 'resolved' || status === 'dismissed') await resolveAlert(ctx, row.alertId, who);
    } catch (err) {
      ctx.log.warn(`cost: updating the anomaly's alert failed: ${errorMessage(err)}`);
    }
  }
  const names = await serviceNames(ctx, [updated!.opsvornServiceId]);
  return toAnomaly(updated!, updated!.opsvornServiceId ? (names.get(updated!.opsvornServiceId) ?? null) : null);
}

export async function countOpenAnomalies(ctx: Ctx): Promise<number> {
  const [r] = rows<{ n: number }>(await ctx.db.execute(sql`select count(*)::int as n from cost_anomalies where status in ('open', 'acknowledged')`));
  return r?.n ?? 0;
}
