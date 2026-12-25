// SQL building blocks shared by the explorer, budgets, unit economics and reports: dimension
// expressions, filters and the allocation-aware FROM clause.
//
// Allocation: a row's team / Opsvorn service is either set directly (assign and from_tag rules) or
// claimed by a split rule, whose per-day fractions live in cost_alloc_splits. Queries that read the
// team or service dimension join the splits, so a split row fans out into one row per target with
// its cost multiplied by the fraction (fractions sum to 1, so totals are conserved).
import { sql, type SQL } from 'drizzle-orm';
import { badRequest } from '../../lib/util';
import { addDays, type CostFilter, type CostMetric, daysBetween, isCostDimension, isDay } from '../../shared/cost';

const METRIC_COLUMNS: Record<CostMetric, SQL> = {
  effective: sql`ci.effective_cost`,
  billed: sql`ci.billed_cost`,
  list: sql`ci.list_cost`,
};

export interface Joins {
  team: boolean;
  service: boolean;
}

export const NO_JOINS: Joins = { team: false, service: false };

/** Which split joins a set of dimensions needs. */
export function joinsFor(...dims: (string | null | undefined)[]): Joins {
  const j = { team: false, service: false };
  for (const d of dims) {
    const dim = d?.replace(/^-/, '');
    if (dim === 'team') j.team = true;
    if (dim === 'opsvorn_service') j.service = true;
  }
  return j;
}

export const mergeJoins = (a: Joins, b: Joins): Joins => ({ team: a.team || b.team, service: a.service || b.service });

/** The value of a dimension for a cost_items row (never null: empty means none). */
export function dimensionSql(dim: string): SQL {
  if (dim.startsWith('tag:')) {
    const key = dim.slice(4);
    return sql`coalesce(ci.tags->>${key}, '')`;
  }
  switch (dim) {
    case 'provider':
      return sql`ci.provider`;
    case 'billing_account':
      return sql`ci.billing_account_id`;
    case 'account':
      return sql`coalesce(nullif(ci.sub_account_id, ''), ci.billing_account_id)`;
    case 'service':
      return sql`ci.service`;
    case 'category':
      return sql`ci.service_category`;
    case 'region':
      return sql`ci.region`;
    case 'resource':
      return sql`ci.resource_id`;
    case 'usage_type':
      return sql`ci.usage_type`;
    case 'charge_category':
      return sql`ci.charge_category`;
    case 'pricing_category':
      return sql`ci.pricing_category`;
    case 'team':
      return sql`coalesce(ts.target, ci.team, '')`;
    case 'opsvorn_service':
      return sql`coalesce(ss.target, ci.service_id::text, '')`;
    default:
      throw badRequest(`Unknown cost dimension "${dim}"`);
  }
}

/** Display name of an account dimension value, from the bill itself. */
export function accountNameSql(dim: 'billing_account' | 'account'): SQL {
  return dim === 'billing_account'
    ? sql`nullif(ci.billing_account_name, '')`
    : sql`coalesce(nullif(ci.sub_account_name, ''), case when ci.sub_account_id = '' then nullif(ci.billing_account_name, '') end)`;
}

/** Cost of a row in the chosen metric, times the split fractions of the joined dimensions. */
export function valueSql(metric: CostMetric, joins: Joins): SQL {
  const parts: SQL[] = [METRIC_COLUMNS[metric]];
  if (joins.team) parts.push(sql`coalesce(ts.fraction, 1)`);
  if (joins.service) parts.push(sql`coalesce(ss.fraction, 1)`);
  return sql.join(parts, sql` * `);
}

/** cost_items of committed imports, with the split joins the query needs. */
export function fromSql(joins: Joins): SQL {
  const parts: SQL[] = [sql`cost_items ci join cost_imports imp on imp.id = ci.import_id and imp.status = 'ok'`];
  if (joins.team) parts.push(sql`left join cost_alloc_splits ts on ts.rule_id = ci.team_rule_id and ts.day = ci.day and ci.team is null`);
  if (joins.service) parts.push(sql`left join cost_alloc_splits ss on ss.rule_id = ci.service_rule_id and ss.day = ci.day and ci.service_id is null`);
  return sql.join(parts, sql` `);
}

const MAX_FILTER_KEYS = 20;
const MAX_FILTER_VALUES = 500;

/** Validates a filter (keys are dimensions, optionally prefixed with "-" to exclude). */
export function cleanFilter(filter: unknown): CostFilter {
  if (filter === undefined || filter === null) return {};
  if (typeof filter !== 'object' || Array.isArray(filter)) throw badRequest('filter must be an object of dimension → values');
  const out: CostFilter = {};
  const entries = Object.entries(filter as Record<string, unknown>);
  if (entries.length > MAX_FILTER_KEYS) throw badRequest(`A filter has at most ${MAX_FILTER_KEYS} dimensions`);
  for (const [key, raw] of entries) {
    const dim = key.replace(/^-/, '');
    if (!isCostDimension(dim)) throw badRequest(`Unknown cost dimension "${dim}" in the filter`);
    const values = (Array.isArray(raw) ? raw : [raw]).filter((v) => v !== undefined && v !== null).map((v) => String(v).slice(0, 512));
    if (values.length > MAX_FILTER_VALUES) throw badRequest(`At most ${MAX_FILTER_VALUES} values per filter dimension`);
    if (values.length) out[key] = [...new Set(values)];
  }
  return out;
}

/** WHERE conditions for a filter: AND across dimensions, OR within one; "-dim" excludes. */
export function filterSql(filter: CostFilter): SQL {
  const conds: SQL[] = [];
  for (const [key, values] of Object.entries(filter)) {
    if (!values.length) continue;
    const negate = key.startsWith('-');
    const expr = dimensionSql(negate ? key.slice(1) : key);
    const list = sql.join(
      values.map((v) => sql`${v}`),
      sql`, `,
    );
    conds.push(negate ? sql`${expr} not in (${list})` : sql`${expr} in (${list})`);
  }
  return conds.length ? sql.join(conds, sql` and `) : sql`true`;
}

export const filterJoins = (filter: CostFilter): Joins => joinsFor(...Object.keys(filter));

export const MAX_RANGE_DAYS = 1100;

/** Validates an inclusive day range. */
export function cleanRange(from: unknown, to: unknown, maxDays = MAX_RANGE_DAYS): { from: string; to: string } {
  if (typeof from !== 'string' || !isDay(from)) throw badRequest('"from" must be a day (YYYY-MM-DD)');
  if (typeof to !== 'string' || !isDay(to)) throw badRequest('"to" must be a day (YYYY-MM-DD)');
  if (to < from) throw badRequest('"to" must not be before "from"');
  if (daysBetween(from, to) >= maxDays) throw badRequest(`The range is limited to ${maxDays} days`);
  return { from, to };
}

/** The previous range of the same length, ending the day before `from`. */
export function previousRange(from: string, to: string): { from: string; to: string } {
  const len = daysBetween(from, to) + 1;
  return { from: addDays(from, -len), to: addDays(from, -1) };
}

export const daySql = (day: string) => sql`${day}::date`;

/** Number of a raw count / sum column (node-postgres returns bigint and numeric as strings). */
export const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Converts a "*"/"?" glob to an ILIKE pattern. */
export function globToLike(glob: string): string {
  return glob.replace(/[\\%_]/g, (c) => `\\${c}`).replace(/\*/g, '%').replace(/\?/g, '_');
}
