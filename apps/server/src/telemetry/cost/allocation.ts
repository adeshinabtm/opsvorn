// Cost allocation: ordered rules give bill rows a team and/or an Opsvorn service. Each dimension is set
// by the first matching rule (assign a value, read it from a tag, or split the row between several
// targets by fixed, cost-proportional or telemetry-proportional shares).
import { asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { costAllocRules, costAllocSplits, services } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import {
  addDays,
  type CostRule,
  type CostRuleAction,
  type CostRuleMatch,
  type CostRuleStats,
  type CostUnallocatedReport,
  type CostUnallocatedRow,
  isDay,
} from '../../shared/cost';
import { costBounds, telemetryDaily } from './data';
import { fromSql, globToLike, joinsFor, num } from './sqlbase';

type Tx = Parameters<Parameters<Ctx['db']['transaction']>[0]>[0];
type RuleRow = typeof costAllocRules.$inferSelect;

const EARLIEST = '1900-01-01';
const STATS_DAYS = 30;

export function toRule(row: RuleRow): CostRule {
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    enabled: row.enabled,
    match: row.match,
    action: row.action,
    stats: row.stats,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listRules(ctx: Ctx): Promise<CostRule[]> {
  const list = await ctx.db.select().from(costAllocRules).orderBy(asc(costAllocRules.position), asc(costAllocRules.createdAt));
  return list.map(toRule);
}

export const serviceSlug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const lowerList = (values: string[]) =>
  sql.join(
    values.map((v) => sql`${v.toLowerCase()}`),
    sql`, `,
  );

/** WHERE conditions of a rule match (true when the match is empty). */
export function matchSql(match: CostRuleMatch): SQL {
  const conds: SQL[] = [];
  const inList = (expr: SQL, values?: string[]) => {
    if (values?.length) conds.push(sql`lower(${expr}) in (${lowerList(values)})`);
  };
  inList(sql`ci.provider`, match.providers);
  if (match.accounts?.length) {
    const l = lowerList(match.accounts);
    conds.push(sql`(lower(ci.billing_account_id) in (${l}) or lower(ci.sub_account_id) in (${l})
      or lower(coalesce(ci.billing_account_name, '')) in (${l}) or lower(coalesce(ci.sub_account_name, '')) in (${l}))`);
  }
  inList(sql`ci.service`, match.services);
  inList(sql`ci.service_category`, match.categories);
  inList(sql`ci.region`, match.regions);
  inList(sql`ci.charge_category`, match.chargeCategories);
  for (const tag of match.tags ?? []) {
    if (!tag.key) continue;
    conds.push(tag.values?.length ? sql`lower(ci.tags->>${tag.key}) in (${lowerList(tag.values)})` : sql`ci.tags->>${tag.key} is not null`);
  }
  if (match.resource) conds.push(sql`ci.resource_id ilike ${globToLike(match.resource)}`);
  if (match.usageType) conds.push(sql`ci.usage_type ilike ${globToLike(match.usageType)}`);
  return conds.length ? sql.join(conds, sql` and `) : sql`true`;
}

/** Applies one rule to the rows not yet claimed for its dimension(s). */
async function applyRule(tx: Tx, rule: RuleRow, from: string, serviceIds: Set<string>): Promise<void> {
  const action = rule.action;
  const where = sql`ci.day >= ${from}::date and ${matchSql(rule.match)}`;
  if (action.type === 'assign') {
    if (action.team?.trim()) {
      await tx.execute(sql`update cost_items ci set team = ${action.team.trim()}, team_rule_id = ${rule.id}
        where ${where} and ci.team_rule_id is null`);
    }
    if (action.serviceId && serviceIds.has(action.serviceId)) {
      await tx.execute(sql`update cost_items ci set service_id = ${action.serviceId}, service_rule_id = ${rule.id}
        where ${where} and ci.service_rule_id is null`);
    }
  } else if (action.type === 'from_tag') {
    if (action.teamTag) {
      await tx.execute(sql`update cost_items ci set team = ci.tags->>${action.teamTag}, team_rule_id = ${rule.id}
        where ${where} and ci.team_rule_id is null and coalesce(ci.tags->>${action.teamTag}, '') <> ''`);
    }
    if (action.serviceTag) {
      const v = sql`lower(ci.tags->>${action.serviceTag})`;
      await tx.execute(sql`update cost_items ci set service_id = s.id, service_rule_id = ${rule.id}
        from services s
        where ${where} and ci.service_rule_id is null and coalesce(ci.tags->>${action.serviceTag}, '') <> ''
          and (lower(s.name) = ${v} or s.id::text = ${v}
            or trim(both '-' from regexp_replace(lower(s.name), '[^a-z0-9]+', '-', 'g')) = ${v})`);
    }
  } else if (action.type === 'split') {
    if (action.dimension === 'team') {
      await tx.execute(sql`update cost_items ci set team = null, team_rule_id = ${rule.id} where ${where} and ci.team_rule_id is null`);
    } else {
      await tx.execute(sql`update cost_items ci set service_id = null, service_rule_id = ${rule.id} where ${where} and ci.service_rule_id is null`);
    }
  }
}

type SplitAction = Extract<CostRuleAction, { type: 'split' }>;

/** Valid split targets: trimmed, distinct, and existing services for the service dimension. */
export function splitTargets(action: SplitAction, serviceIds: Set<string>): { targets: string[]; weights: number[] } {
  const targets: string[] = [];
  const weights: number[] = [];
  action.targets.forEach((raw, i) => {
    const t = raw.trim();
    if (!t || targets.some((x) => x.toLowerCase() === t.toLowerCase())) return;
    if (action.dimension === 'service' && !serviceIds.has(t)) return;
    targets.push(t);
    weights.push(Math.max(0, Number(action.weights?.[i] ?? 0)) || 0);
  });
  return { targets, weights };
}

/** Normalizes weights; null when they sum to zero. */
function normalize(weights: number[]): number[] | null {
  const sum = weights.reduce((a, b) => a + (b > 0 ? b : 0), 0);
  return sum > 0 ? weights.map((w) => (w > 0 ? w / sum : 0)) : null;
}

/**
 * Per-day fractions from per-day weights: days without weights use the shares of the whole range,
 * and when there are none at all the split is even.
 */
export function dailyFractions(days: string[], count: number, perDay: Map<string, number[]>): { fractions: Map<string, number[]>; fellBack: boolean } {
  const even = new Array<number>(count).fill(1 / count);
  const sums = new Array<number>(count).fill(0);
  for (const w of perDay.values()) w.forEach((v, i) => (sums[i]! += v > 0 ? v : 0));
  const average = normalize(sums);
  const fractions = new Map<string, number[]>();
  for (const day of days) {
    const w = perDay.get(day);
    fractions.set(day, (w && normalize(w)) ?? average ?? even);
  }
  return { fractions, fellBack: !average };
}

interface MetricWeights {
  perDay: Map<string, number[]>;
  warning?: string;
}

/** Telemetry weights per day for a proportional_metric split (read before the allocation transaction). */
async function metricWeights(
  ctx: Ctx,
  action: SplitAction,
  targets: string[],
  range: { from: string; to: string },
  serviceNames: Map<string, string>,
): Promise<MetricWeights> {
  if (!action.query) return { perDay: new Map(), warning: 'No telemetry query: split evenly' };
  try {
    const res = await telemetryDaily(ctx, action.query, range.from, range.to);
    const keys = targets.map((t) => {
      const name = action.dimension === 'service' ? serviceNames.get(t) : undefined;
      return new Set([t.toLowerCase(), ...(name ? [name.toLowerCase(), serviceSlug(name)] : [])]);
    });
    const perDay = new Map<string, number[]>();
    let matched = 0;
    for (const s of res.series) {
      const value = Object.values(s.group)[0]?.toLowerCase();
      if (value === undefined) continue;
      const i = keys.findIndex((k) => k.has(value));
      if (i < 0) continue;
      matched++;
      for (const [day, v] of s.days) {
        const w = perDay.get(day) ?? new Array<number>(targets.length).fill(0);
        w[i] = w[i]! + v;
        perDay.set(day, w);
      }
    }
    if (!matched) return { perDay, warning: 'The query returned no series named after the targets: split evenly' };
    return { perDay };
  } catch (err) {
    return { perDay: new Map(), warning: `The telemetry query failed (${errorMessage(err).slice(0, 200)}): split evenly` };
  }
}

/** Direct (assigned) cost per target and day, the weights of a proportional_cost split. */
async function directCostWeights(tx: Tx, action: SplitAction, targets: string[], from: string): Promise<Map<string, number[]>> {
  const expr = action.dimension === 'team' ? sql`lower(ci.team)` : sql`ci.service_id::text`;
  const list = sql.join(
    targets.map((t) => sql`${action.dimension === 'team' ? t.toLowerCase() : t}`),
    sql`, `,
  );
  const res = rows<{ day: string; t: string; v: number | string }>(
    await tx.execute(sql`
      select ci.day::text as day, ${expr} as t, sum(ci.effective_cost) as v
      from cost_items ci join cost_imports imp on imp.id = ci.import_id and imp.status = 'ok'
      where ci.day >= ${from}::date and ${expr} in (${list})
      group by 1, 2`),
  );
  const index = new Map(targets.map((t, i) => [action.dimension === 'team' ? t.toLowerCase() : t, i]));
  const perDay = new Map<string, number[]>();
  for (const r of res) {
    const i = index.get(r.t);
    if (i === undefined) continue;
    const w = perDay.get(r.day) ?? new Array<number>(targets.length).fill(0);
    w[i] = num(r.v);
    perDay.set(r.day, w);
  }
  return perDay;
}

export interface AllocationResult {
  from: string | null;
  rules: number;
  splitRows: number;
  ms: number;
}

/**
 * Re-allocates every row from `from` (default: all rows). Runs in one transaction so readers never
 * see a half-applied rule set.
 */
export async function runAllocation(ctx: Ctx, opts: { from?: string } = {}): Promise<AllocationResult> {
  return ctx.mutex.run('cost:alloc', async () => {
    const started = Date.now();
    const from = opts.from && isDay(opts.from) ? opts.from : EARLIEST;
    const all = await ctx.db.select().from(costAllocRules).orderBy(asc(costAllocRules.position), asc(costAllocRules.createdAt));
    const rules = all.filter((r) => r.enabled);
    const serviceList = await ctx.db.select({ id: services.id, name: services.name }).from(services);
    const serviceIds = new Set(serviceList.map((s) => s.id));
    const serviceNames = new Map(serviceList.map((s) => [s.id, s.name]));
    const [span] = rows<{ first: string | null; last: string | null }>(
      await ctx.db.execute(sql`select min(day)::text as first, max(day)::text as last from cost_items where day >= ${from}::date`),
    );
    const warnings = new Map<string, string>();
    const metric = new Map<string, MetricWeights>();
    if (span?.first && span.last) {
      for (const rule of rules) {
        const a = rule.action;
        if (a.type !== 'split' || a.mode !== 'proportional_metric') continue;
        const { targets } = splitTargets(a, serviceIds);
        if (!targets.length) continue;
        const w = await metricWeights(ctx, a, targets, { from: span.first, to: span.last }, serviceNames);
        metric.set(rule.id, w);
        if (w.warning) warnings.set(rule.id, w.warning);
      }
    }

    let splitRows = 0;
    await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`update cost_items set team = null, team_rule_id = null, service_id = null, service_rule_id = null
        where day >= ${from}::date and (team_rule_id is not null or service_rule_id is not null or team is not null or service_id is not null)`);
      for (const rule of rules) await applyRule(tx, rule, from, serviceIds);

      const splitIds: string[] = [];
      for (const rule of rules) {
        const a = rule.action;
        if (a.type !== 'split') continue;
        splitIds.push(rule.id);
        await tx.delete(costAllocSplits).where(sql`${costAllocSplits.ruleId} = ${rule.id} and ${costAllocSplits.day} >= ${from}::date`);
        const { targets, weights } = splitTargets(a, serviceIds);
        if (!targets.length) {
          warnings.set(rule.id, 'No valid targets: the claimed cost stays unallocated');
          continue;
        }
        const column = a.dimension === 'team' ? sql`team_rule_id` : sql`service_rule_id`;
        const days = rows<{ day: string }>(
          await tx.execute(sql`select distinct day::text as day from cost_items where ${column} = ${rule.id} and day >= ${from}::date order by 1`),
        ).map((d) => d.day);
        if (!days.length) continue;
        let fractions: Map<string, number[]>;
        if (a.mode === 'fixed') {
          const f = normalize(weights) ?? targets.map(() => 1 / targets.length);
          fractions = new Map(days.map((d) => [d, f]));
          if (!normalize(weights)) warnings.set(rule.id, 'The weights sum to zero: split evenly');
        } else if (a.mode === 'proportional_cost' || a.mode === 'proportional_metric') {
          const perDay = a.mode === 'proportional_cost' ? await directCostWeights(tx, a, targets, from) : (metric.get(rule.id)?.perDay ?? new Map());
          const res = dailyFractions(days, targets.length, perDay);
          fractions = res.fractions;
          if (res.fellBack && !warnings.has(rule.id)) {
            warnings.set(rule.id, a.mode === 'proportional_cost' ? 'The targets have no direct cost: split evenly' : 'The query returned no data: split evenly');
          }
        } else {
          fractions = new Map(days.map((d) => [d, targets.map(() => 1 / targets.length)]));
        }
        const values: (typeof costAllocSplits.$inferInsert)[] = [];
        for (const [day, f] of fractions) f.forEach((fraction, i) => fraction > 0 && values.push({ ruleId: rule.id, day, target: targets[i]!, fraction }));
        for (let i = 0; i < values.length; i += 1000) await tx.insert(costAllocSplits).values(values.slice(i, i + 1000));
        splitRows += values.length;
      }
      if (splitIds.length) {
        await tx.delete(costAllocSplits).where(sql`${costAllocSplits.ruleId} not in (${sql.join(
          splitIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`);
      } else {
        await tx.delete(costAllocSplits);
      }
    });

    await updateRuleStats(ctx, all, warnings);
    return { from: from === EARLIEST ? null : from, rules: rules.length, splitRows, ms: Date.now() - started };
  });
}

/** Rows and cost each rule claimed over the last 30 days of data. */
async function updateRuleStats(ctx: Ctx, all: RuleRow[], warnings: Map<string, string>): Promise<void> {
  const { last } = await costBounds(ctx);
  const stats = new Map<string, { n: number; cost: number }>();
  if (last) {
    const first = addDays(last, -(STATS_DAYS - 1));
    const res = rows<{ rule_id: string; n: number; cost: number | string }>(
      await ctx.db.execute(sql`
        select rule_id::text as rule_id, count(*)::int as n, coalesce(sum(cost), 0) as cost from (
          select ci.id, ci.effective_cost as cost, ci.team_rule_id as rule_id
          from cost_items ci join cost_imports imp on imp.id = ci.import_id and imp.status = 'ok'
          where ci.team_rule_id is not null and ci.day between ${first}::date and ${last}::date
          union
          select ci.id, ci.effective_cost, ci.service_rule_id
          from cost_items ci join cost_imports imp on imp.id = ci.import_id and imp.status = 'ok'
          where ci.service_rule_id is not null and ci.day between ${first}::date and ${last}::date
        ) x group by 1`),
    );
    for (const r of res) stats.set(r.rule_id, { n: r.n, cost: num(r.cost) });
  }
  const at = new Date().toISOString();
  for (const rule of all) {
    const s = stats.get(rule.id);
    const next: CostRuleStats = rule.enabled ? { rows: s?.n ?? 0, cost: s?.cost ?? 0, at, ...(warnings.has(rule.id) ? { warning: warnings.get(rule.id) } : {}) } : {};
    await ctx.db.update(costAllocRules).set({ stats: next }).where(eq(costAllocRules.id, rule.id));
  }
}

/** What a rule's conditions match over the last 30 days of data, whether or not earlier rules claim it. */
export async function previewMatch(ctx: Ctx, match: CostRuleMatch): Promise<{ rows: number; cost: number; from: string | null; to: string | null }> {
  const { last } = await costBounds(ctx);
  if (!last) return { rows: 0, cost: 0, from: null, to: null };
  const first = addDays(last, -(STATS_DAYS - 1));
  const [r] = rows<{ n: number; cost: number | string | null }>(
    await ctx.db.execute(sql`
      select count(*)::int as n, sum(ci.effective_cost) as cost
      from cost_items ci join cost_imports imp on imp.id = ci.import_id and imp.status = 'ok'
      where ci.day between ${first}::date and ${last}::date and ${matchSql(match)}`),
  );
  return { rows: r?.n ?? 0, cost: num(r?.cost), from: first, to: last };
}

/** Cost without a team and/or an Opsvorn service, and the biggest unallocated groups. */
export async function unallocatedReport(ctx: Ctx, range?: { from: string; to: string }): Promise<CostUnallocatedReport> {
  const { last } = await costBounds(ctx);
  const to = range?.to ?? last ?? new Date().toISOString().slice(0, 10);
  const from = range?.from ?? addDays(to, -(STATS_DAYS - 1));
  const both = joinsFor('team', 'opsvorn_service');
  const team = sql`coalesce(ts.target, ci.team, '')`;
  const service = sql`coalesce(ss.target, ci.service_id::text, '')`;
  const inRange = sql`ci.day between ${from}::date and ${to}::date`;
  const [t] = rows<{ total: number | string | null }>(
    await ctx.db.execute(sql`select sum(ci.effective_cost) as total from ${fromSql(joinsFor())} where ${inRange}`),
  );
  const [ut] = rows<{ v: number | string | null }>(
    await ctx.db.execute(sql`select sum(ci.effective_cost * coalesce(ts.fraction, 1)) as v from ${fromSql(joinsFor('team'))} where ${inRange} and ${team} = ''`),
  );
  const [us] = rows<{ v: number | string | null }>(
    await ctx.db.execute(
      sql`select sum(ci.effective_cost * coalesce(ss.fraction, 1)) as v from ${fromSql(joinsFor('opsvorn_service'))} where ${inRange} and ${service} = ''`,
    ),
  );
  const neither = sql`${inRange} and ${team} = '' and ${service} = ''`;
  const groups = rows<{ provider: string; account: string; account_name: string | null; service: string; cost: number | string; resources: number }>(
    await ctx.db.execute(sql`
      select ci.provider, coalesce(nullif(ci.sub_account_id, ''), ci.billing_account_id) as account,
        max(coalesce(nullif(ci.sub_account_name, ''), nullif(ci.billing_account_name, ''))) as account_name,
        ci.service, sum(ci.effective_cost) as cost,
        count(distinct nullif(ci.resource_id, ''))::int as resources
      from ${fromSql(both)} where ${neither}
      group by 1, 2, 4 having abs(sum(ci.effective_cost)) >= 0.005 order by 5 desc limit 50`),
  );
  const out: CostUnallocatedRow[] = groups.map((g) => ({
    provider: g.provider,
    account: g.account,
    accountName: g.account_name,
    service: g.service,
    cost: num(g.cost),
    resources: g.resources,
    tagKeys: [],
  }));
  if (out.length) {
    const values = sql.join(
      out.map((g) => sql`(${g.provider}, ${g.account}, ${g.service})`),
      sql`, `,
    );
    const keys = rows<{ provider: string; account: string; service: string; key: string; n: number }>(
      await ctx.db.execute(sql`
        select ci.provider, coalesce(nullif(ci.sub_account_id, ''), ci.billing_account_id) as account, ci.service, k.key, count(*)::int as n
        from ${fromSql(both)}
        cross join lateral jsonb_object_keys(ci.tags) as k(key)
        where ${neither} and (ci.provider, coalesce(nullif(ci.sub_account_id, ''), ci.billing_account_id), ci.service) in (${values})
        group by 1, 2, 3, 4 order by 5 desc`),
    );
    for (const k of keys) {
      const g = out.find((o) => o.provider === k.provider && o.account === k.account && o.service === k.service);
      if (g && g.tagKeys.length < 5) g.tagKeys.push(k.key);
    }
  }
  return { from, to, total: num(t?.total), unallocatedTeam: num(ut?.v), unallocatedService: num(us?.v), rows: out };
}

/** Moves rules to the given order (ids missing from the list keep their relative order after it). */
export async function reorderRules(ctx: Ctx, ids: string[]): Promise<void> {
  const all = await ctx.db.select({ id: costAllocRules.id }).from(costAllocRules).orderBy(asc(costAllocRules.position), asc(costAllocRules.createdAt));
  const known = new Set(all.map((r) => r.id));
  const order = [...new Set(ids.filter((id) => known.has(id))), ...all.map((r) => r.id).filter((id) => !ids.includes(id))];
  await ctx.db.transaction(async (tx) => {
    for (let i = 0; i < order.length; i++) await tx.update(costAllocRules).set({ position: i }).where(eq(costAllocRules.id, order[i]!));
  });
}

export async function nextRulePosition(ctx: Ctx): Promise<number> {
  const [r] = rows<{ p: number | null }>(await ctx.db.execute(sql`select max(position)::int as p from cost_alloc_rules`));
  return (r?.p ?? -1) + 1;
}

export async function rulesById(ctx: Ctx, ids: string[]): Promise<RuleRow[]> {
  if (!ids.length) return [];
  return ctx.db.select().from(costAllocRules).where(inArray(costAllocRules.id, ids));
}
