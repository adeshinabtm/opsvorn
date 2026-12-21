// Runs detection rules: each enabled rule evaluates the logs that arrived since its cursor, in
// slices, and turns detections into signals. Also backtests and previews rules (nothing stored).
import { and, asc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { siemRules, siemSuppressions } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage, notFound } from '../../lib/util';
import { tryParseSearch, type SearchNode } from '../../shared/search';
import {
  ruleQueries,
  type SiemBacktestResult,
  type SiemPreviewQuery,
  type SiemPreviewResult,
  type SiemRuleDefinition,
  type SiemSettings,
  type SiemSeverity,
  type SiemSuppression,
} from '../../shared/siem';
import { pickStep, type TimeRange } from '../../telemetry/logs/fields';
import { simulateSignals, type Detection } from './detect';
import { evaluateRange, type Evaluation } from './evaluators';
import { loadIntelMatcher, type IntelMatcher } from './intel';
import { countLogs, fetchLogs, logCountSeries, ruleSearch } from './logs';
import { ensureBuiltinRules, toRule } from './rules';
import { getSiemSettings } from './settings';
import { recordDetection, suppressKeyOf, type SignalRule } from './signals';
import { DbStateStore, MemoryStateStore } from './state';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Rules evaluate at most this much at once, persisting their cursor after each slice. */
const SLICE_MS = 15 * MIN;
/** A newly enabled rule starts with the last hour of logs. */
const FIRST_LOOKBACK_MS = HOUR;
/** A rule further behind than this skips ahead (and says so) rather than never catching up. */
const MAX_LAG_MS = 6 * HOUR;
const RULE_BUDGET_MS = 20_000;
const BACKTEST_MAX_MS = 7 * DAY;
const BACKTEST_BUDGET_MS = 25_000;

type RuleRow = typeof siemRules.$inferSelect;

export interface SuppressionSet {
  global: SearchNode[];
  byRule: Map<string, SearchNode[]>;
}

/** Enabled, unexpired suppressions, parsed (invalid ones are skipped). */
export async function loadSuppressions(ctx: Ctx, now = Date.now()): Promise<SuppressionSet> {
  const list = await ctx.db
    .select({ ruleId: siemSuppressions.ruleId, query: siemSuppressions.query })
    .from(siemSuppressions)
    .where(and(eq(siemSuppressions.enabled, true), or(isNull(siemSuppressions.expiresAt), gt(siemSuppressions.expiresAt, new Date(now)))));
  const out: SuppressionSet = { global: [], byRule: new Map() };
  for (const s of list) {
    const { node } = tryParseSearch(s.query);
    if (!node || node.type === 'all') continue;
    if (!s.ruleId) out.global.push(node);
    else out.byRule.set(s.ruleId, [...(out.byRule.get(s.ruleId) ?? []), node]);
  }
  return out;
}

function suppressionsFor(ruleId: string | null, suppression: SiemSuppression, set: SuppressionSet): SearchNode[] {
  const out = [...set.global, ...(ruleId ? (set.byRule.get(ruleId) ?? []) : [])];
  if (suppression.query?.trim()) {
    const { node } = tryParseSearch(suppression.query);
    if (node && node.type !== 'all') out.push(node);
  }
  return out;
}

/** Intel matchers shared by the rules of one run. */
function intelCache(ctx: Ctx): (listIds: string[]) => Promise<IntelMatcher> {
  const cache = new Map<string, Promise<IntelMatcher>>();
  return (listIds) => {
    const key = [...listIds].sort().join(',');
    let p = cache.get(key);
    if (!p) {
      p = loadIntelMatcher(ctx, listIds);
      cache.set(key, p);
    }
    return p;
  };
}

function signalRuleOf(row: RuleRow): SignalRule {
  const rule = toRule(row);
  return {
    id: rule.id,
    name: rule.name,
    type: rule.type,
    tactic: rule.tactic,
    technique: rule.technique,
    notify: rule.notify,
    keepAliveMinutes: rule.keepAliveMinutes,
    maxDurationMinutes: rule.maxDurationMinutes,
    suppression: rule.suppression,
  };
}

export interface RuleRunResult {
  ruleId: string;
  name: string;
  from: number;
  to: number;
  detections: number;
  signalsCreated: number;
  signalsUpdated: number;
  durationMs: number;
  error: string | null;
  warnings: string[];
  /** The rule stopped before catching up (time budget); the next run continues. */
  partial: boolean;
}

interface RunEnv {
  now: number;
  settings: SiemSettings;
  suppressions: SuppressionSet;
  intel: (listIds: string[]) => Promise<IntelMatcher>;
  budgetMs: number;
  /** Re-evaluate from here (ignores the cursor). */
  since?: number;
}

async function runRule(ctx: Ctx, row: RuleRow, env: RunEnv): Promise<RuleRunResult> {
  const started = Date.now();
  const rule = toRule(row);
  const target = env.now - env.settings.evaluationDelaySeconds * 1000;
  const warnings: string[] = [];
  let from = env.since ?? row.cursorAt?.getTime() ?? target - FIRST_LOOKBACK_MS;
  if (env.since === undefined && target - from > MAX_LAG_MS) {
    warnings.push(`Skipped ${Math.round((target - MAX_LAG_MS - from) / MIN)} minutes of logs to catch up`);
    from = target - MAX_LAG_MS;
  }
  const result: RuleRunResult = {
    ruleId: row.id,
    name: row.name,
    from,
    to: from,
    detections: 0,
    signalsCreated: 0,
    signalsUpdated: 0,
    durationMs: 0,
    error: null,
    warnings,
    partial: false,
  };
  const ev: Evaluation = {
    ctx,
    rule: { id: rule.id, name: rule.name, severity: rule.severity, definition: rule.definition },
    suppressions: suppressionsFor(rule.id, rule.suppression, env.suppressions),
    store: new DbStateStore(ctx, rule.id),
    intel: env.intel,
    warnings,
  };
  const signalRule = signalRuleOf(row);
  let cursor = from;
  try {
    while (cursor < target) {
      if (Date.now() - started > env.budgetMs) {
        result.partial = true;
        break;
      }
      const to = Math.min(cursor + SLICE_MS, target);
      const detections = await evaluateRange(ev, { from: cursor, to });
      result.detections += detections.length;
      for (const det of detections) {
        const r = await recordDetection(ctx, signalRule, det, env.settings);
        if (r.created) result.signalsCreated++;
        else result.signalsUpdated++;
      }
      cursor = to;
      await ctx.db.update(siemRules).set({ cursorAt: new Date(cursor) }).where(eq(siemRules.id, row.id));
    }
  } catch (err) {
    result.error = errorMessage(err);
    ctx.log.warn(`siem: rule "${row.name}" failed: ${result.error}`);
  }
  result.to = cursor;
  result.durationMs = Date.now() - started;
  const lastError = result.error ?? (warnings.length ? `Warning: ${warnings.join('; ')}` : null);
  await ctx.db
    .update(siemRules)
    .set({ lastRunAt: new Date(), lastDurationMs: result.durationMs, lastError: lastError?.slice(0, 2000) ?? null })
    .where(eq(siemRules.id, row.id));
  return result;
}

export interface SiemRunStats {
  rules: number;
  detections: number;
  signalsCreated: number;
  errors: string[];
  durationMs: number;
}

/** One evaluation pass over every enabled rule (most behind first). */
export async function runSiemOnce(ctx: Ctx, opts: { now?: number; budgetMs?: number } = {}): Promise<SiemRunStats> {
  const started = Date.now();
  await ensureBuiltinRules(ctx);
  const now = opts.now ?? Date.now();
  const [settings, suppressions] = await Promise.all([getSiemSettings(ctx), loadSuppressions(ctx, now)]);
  const list = await ctx.db
    .select()
    .from(siemRules)
    .where(eq(siemRules.enabled, true))
    .orderBy(sql`${siemRules.cursorAt} asc nulls first`, asc(siemRules.name));
  const env: RunEnv = { now, settings, suppressions, intel: intelCache(ctx), budgetMs: RULE_BUDGET_MS };
  const stats: SiemRunStats = { rules: 0, detections: 0, signalsCreated: 0, errors: [], durationMs: 0 };
  for (const row of list) {
    if (opts.budgetMs !== undefined && Date.now() - started > opts.budgetMs) break;
    const left = opts.budgetMs !== undefined ? Math.max(1, opts.budgetMs - (Date.now() - started)) : RULE_BUDGET_MS;
    const r = await ctx.mutex.run(`siem:rule:${row.id}`, async () => {
      // A manual run may have moved the cursor (or disabled the rule) while this pass waited.
      const [fresh] = await ctx.db.select().from(siemRules).where(eq(siemRules.id, row.id));
      if (!fresh?.enabled) return null;
      return runRule(ctx, fresh, { ...env, budgetMs: Math.min(RULE_BUDGET_MS, left) });
    });
    if (!r) continue;
    stats.rules++;
    stats.detections += r.detections;
    stats.signalsCreated += r.signalsCreated;
    if (r.error) stats.errors.push(`${row.name}: ${r.error}`);
  }
  stats.durationMs = Date.now() - started;
  return stats;
}

/** Evaluates one rule now (from its cursor, or from `since` to re-scan older logs). */
export async function runRuleNow(ctx: Ctx, id: string, opts: { since?: number; now?: number } = {}): Promise<RuleRunResult> {
  await ensureBuiltinRules(ctx);
  const [row] = await ctx.db.select().from(siemRules).where(eq(siemRules.id, id));
  if (!row) throw notFound('Rule');
  const now = opts.now ?? Date.now();
  const [settings, suppressions] = await Promise.all([getSiemSettings(ctx), loadSuppressions(ctx, now)]);
  const since = opts.since === undefined ? undefined : Math.max(opts.since, now - BACKTEST_MAX_MS);
  return ctx.mutex.run(`siem:rule:${id}`, async () => {
    const [fresh] = await ctx.db.select().from(siemRules).where(eq(siemRules.id, id));
    return runRule(ctx, fresh ?? row, { now, settings, suppressions, intel: intelCache(ctx), budgetMs: BACKTEST_BUDGET_MS, since });
  });
}

// ------------------------------------------------------------------------------------- backtest

export interface BacktestInput {
  name: string;
  severity: SiemSeverity;
  definition: SiemRuleDefinition;
  suppression?: SiemSuppression;
  keepAliveMinutes?: number;
  maxDurationMinutes?: number;
  /** The rule being edited, so its suppressions apply. */
  ruleId?: string | null;
}

function backtestRange(range: TimeRange, now: number): TimeRange {
  const to = Math.min(range.to, now);
  return { from: Math.max(range.from, to - BACKTEST_MAX_MS), to };
}

/** What a rule would have detected over a past range: nothing is stored, nobody is paged. */
export async function backtestRule(ctx: Ctx, input: BacktestInput, requested: TimeRange): Promise<SiemBacktestResult> {
  const started = Date.now();
  const range = backtestRange(requested, started);
  const suppressions = suppressionsFor(input.ruleId ?? null, input.suppression ?? {}, await loadSuppressions(ctx));
  const warnings: string[] = [];
  const ev: Evaluation = {
    ctx,
    rule: { id: input.ruleId ?? 'backtest', name: input.name || 'Backtest', severity: input.severity, definition: input.definition },
    suppressions,
    store: new MemoryStateStore(),
    intel: intelCache(ctx),
    warnings,
  };
  const step = pickStep(range, undefined, 72);
  const slice = Math.max(HOUR, step);
  const detections: (Detection & { suppressKey: string })[] = [];
  let cursor = range.from;
  let truncated = false;
  while (cursor < range.to) {
    if (Date.now() - started > BACKTEST_BUDGET_MS) {
      truncated = true;
      warnings.push('Stopped early: the backtest took too long. Narrow the time range or the query.');
      break;
    }
    const to = Math.min(cursor + slice, range.to);
    for (const det of await evaluateRange(ev, { from: cursor, to })) {
      detections.push({ ...det, suppressKey: suppressKeyOf({ suppression: input.suppression ?? {} }, det) });
    }
    cursor = to;
  }
  const evaluated = { from: range.from, to: cursor };
  let matched = 0;
  if (evaluated.to > evaluated.from) {
    for (const q of ruleQueries(input.definition)) matched += await countLogs(ctx, ruleSearch(q.query, suppressions), evaluated);
  }
  const buckets = new Map<number, number>();
  for (let t = Math.floor(range.from / step) * step; t < range.to; t += step) buckets.set(t, 0);
  for (const d of detections) {
    const t = Math.floor(d.lastSeen / step) * step;
    buckets.set(t, (buckets.get(t) ?? 0) + 1);
  }
  const keepAlive = Math.max(input.keepAliveMinutes ?? 60, input.suppression?.windowMinutes ?? 0) * MIN;
  return {
    from: range.from,
    to: cursor,
    matched,
    signals: simulateSignals(detections, keepAlive, (input.maxDurationMinutes ?? 1440) * MIN),
    histogram: [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([t, count]) => ({ t, count })),
    step,
    truncated,
    durationMs: Date.now() - started,
    warnings: [...new Set(warnings)].slice(0, 20),
  };
}

// ------------------------------------------------------------------------------------- preview

/** Matches of each rule query over a range: counts, a histogram and the latest samples. */
export async function previewRule(ctx: Ctx, def: SiemRuleDefinition, suppression: SiemSuppression, requested: TimeRange): Promise<SiemPreviewResult> {
  const range = backtestRange(requested, Date.now());
  const step = pickStep(range, undefined, 60);
  const suppressions = suppressionsFor(null, suppression, { global: [], byRule: new Map() });
  const queries: SiemPreviewQuery[] = [];
  for (const q of ruleQueries(def)) {
    const parsed = tryParseSearch(q.query);
    if (parsed.error || !parsed.node) {
      queries.push({ name: q.name, query: q.query, count: 0, error: parsed.error?.message ?? 'Invalid query', histogram: [], samples: [] });
      continue;
    }
    try {
      const node = ruleSearch(q.query, suppressions);
      const [count, series, samples] = await Promise.all([
        countLogs(ctx, node, range),
        logCountSeries(ctx, node, range, step),
        fetchLogs(ctx, node, range, { limit: 10, order: 'desc' }),
      ]);
      const histogram: { t: number; count: number }[] = [];
      for (let t = Math.floor(range.from / step) * step; t < range.to; t += step) histogram.push({ t, count: series.get(t) ?? 0 });
      queries.push({ name: q.name, query: q.query, count, error: null, histogram, samples });
    } catch (err) {
      queries.push({ name: q.name, query: q.query, count: 0, error: errorMessage(err), histogram: [], samples: [] });
    }
  }
  return { from: range.from, to: range.to, queries };
}
