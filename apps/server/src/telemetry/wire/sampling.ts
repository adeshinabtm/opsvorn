// Central sampling control (Ingestion control): sampling rules, adaptive rates the leader
// recomputes from the observed traffic, and the rates served to clients as Datadog
// `rate_by_service` and Jaeger remote sampling strategies.
//
// Resolution for a service and environment (and optionally an operation): the most specific
// enabled rule (service pattern, then environment, then operation; exact names beat globs, which
// beat `*`), ties to the lowest priority number → its fixed rate, or the adaptive rate for its
// target → without a rule, the global adaptive target when set → else 1 (keep everything).
import { createHash } from 'node:crypto';
import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { samplingRates, samplingRules, samplingSettings, samplingStats, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import {
  globMatch,
  MIN_SAMPLE_RATE,
  patternSpecificity,
  type ResolvedRate,
  type SamplingRule,
  type SamplingRuleMode,
  type SamplingSettings,
} from '../../shared/sampling';
import type { RatesState } from './dd-traces';

export interface AdaptiveRate {
  service: string;
  env: string;
  rate: number;
  targetTps: number;
  /** Estimated traces per second started by the service (before sampling) when the rate was computed. */
  observedTps: number;
  ruleId: string | null;
  updatedAt: number;
}

export interface SamplingSnapshot {
  /** Every rule, in resolution order (most specific first). */
  rules: SamplingRule[];
  /** Adaptive rates by pairKey(service, env). */
  adaptive: Map<string, AdaptiveRate>;
  settings: SamplingSettings;
  /** Service and environment pairs with traffic in the last hour, busiest first. */
  seen: Array<{ service: string; env: string }>;
  loadedAt: number;
}

export const SAMPLING_SETTINGS_ID = 'global';
/** How long a loaded snapshot is served before it is reloaded. */
const SNAPSHOT_TTL_MS = 10_000;
/** After a failed load, how long the previous snapshot is served before the next attempt. */
const ERROR_RETRY_MS = 2_000;
/** Pairs noted by the intake are served this long; by then the statistics flush has made them part of `seen`. */
const RECENT_TTL_MS = 5 * 60_000;
const SEEN_WINDOW_MS = 3_600_000;
const MAX_PAIRS = 5_000;
const MINUTE = 60_000;
/** Adaptive rates use the estimated traces per second over this many complete minutes. */
export const ADAPTIVE_WINDOW_MINUTES = 5;
/** Adaptive rows without traffic for this long are deleted. */
const ADAPTIVE_IDLE_MS = 3_600_000;
/** Smoothing (in log space): rates fall quickly when traffic spikes and recover slowly. */
const ADAPTIVE_ALPHA_DOWN = 0.7;
const ADAPTIVE_ALPHA_UP = 0.3;

export const pairKey = (service: string, env: string) => `${service}\u0000${env}`;

const clampRate = (r: number) => (Number.isFinite(r) ? Math.min(1, Math.max(MIN_SAMPLE_RATE, r)) : 1);

// ---------------------------------------------------------------- resolution

/** An empty environment pattern names spans without an environment: as specific as an exact name. */
const envSpecificity = (env: string) => (env === '' ? 10_000 : patternSpecificity(env));

/** Rules in resolution order: most specific service, environment, then operation pattern; then priority, then age. */
export function compareRules(a: SamplingRule, b: SamplingRule): number {
  return (
    patternSpecificity(b.service) - patternSpecificity(a.service) ||
    envSpecificity(b.env) - envSpecificity(a.env) ||
    patternSpecificity(b.operation ?? '') - patternSpecificity(a.operation ?? '') ||
    a.priority - b.priority ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.id.localeCompare(b.id)
  );
}

/**
 * Whether a rule applies. Without an operation only whole-service rules (no operation pattern)
 * apply; with one, rules for the whole service and rules whose pattern matches it do.
 */
export function ruleMatches(rule: SamplingRule, service: string, env: string, operation?: string): boolean {
  if (!rule.enabled) return false;
  if (!globMatch(rule.service, service)) return false;
  if (rule.env !== '*' && !globMatch(rule.env, env)) return false;
  if (rule.operation === null || rule.operation === '') return true;
  return operation !== undefined && globMatch(rule.operation, operation);
}

/** The first matching rule in resolution order (rules must be sorted with compareRules). */
export function matchRule(rules: SamplingRule[], service: string, env: string, operation?: string): SamplingRule | undefined {
  return rules.find((r) => ruleMatches(r, service, env, operation));
}

/** The rate Opsvorn serves for a service, environment and optional operation. */
export function resolveRate(s: SamplingSnapshot, service: string, env: string, operation?: string): ResolvedRate {
  const rule = matchRule(s.rules, service, env, operation);
  if (rule) {
    if (rule.mode === 'fixed') return { rate: Math.min(1, Math.max(0, rule.sampleRate ?? 1)), source: 'rule', ruleId: rule.id };
    const a = s.adaptive.get(pairKey(service, env));
    return { rate: a && a.ruleId === rule.id ? a.rate : 1, source: 'adaptive', ruleId: rule.id };
  }
  if (s.settings.defaultTargetTps) {
    const a = s.adaptive.get(pairKey(service, env));
    return { rate: a && a.ruleId === null ? a.rate : 1, source: 'adaptive', ruleId: null };
  }
  return { rate: 1, source: 'default', ruleId: null };
}

/**
 * The environment to resolve for a sampler that does not say which one it runs in (the Jaeger
 * protocol carries only the service name): the service's busiest environment in the last hour, else
 * the environment of its busiest adaptive rate, else '' (no environment). Adaptive rates and
 * environment rules then apply to the traffic the service actually sends.
 */
export function defaultEnvFor(s: SamplingSnapshot, service: string): string {
  const seen = s.seen.find((p) => p.service === service);
  if (seen) return seen.env;
  let best: AdaptiveRate | undefined;
  for (const a of s.adaptive.values()) if (a.service === service && (!best || a.observedTps > best.observedTps)) best = a;
  return best?.env ?? '';
}

/** The adaptive target governing a service and environment, if any. */
export function adaptiveTarget(s: SamplingSnapshot, service: string, env: string): { targetTps: number; ruleId: string | null } | null {
  const rule = matchRule(s.rules, service, env);
  if (rule) return rule.mode === 'adaptive' && rule.targetTps ? { targetTps: rule.targetTps, ruleId: rule.id } : null;
  return s.settings.defaultTargetTps ? { targetTps: s.settings.defaultTargetTps, ruleId: null } : null;
}

const round = (r: number) => Math.round(r * 1e6) / 1e6;

/** Pairs worth an explicit rate: recent traffic, adaptive rates and rules naming one service and environment. */
function knownPairs(s: SamplingSnapshot, extra: Iterable<{ service: string; env: string }> = []): Array<{ service: string; env: string }> {
  const out = new Map<string, { service: string; env: string }>();
  const add = (service: string, env: string) => {
    if (out.size < MAX_PAIRS) out.set(pairKey(service, env), { service, env });
  };
  for (const p of s.seen) add(p.service, p.env);
  for (const p of extra) add(p.service, p.env);
  for (const a of s.adaptive.values()) add(a.service, a.env);
  for (const r of s.rules) if (!/[*?]/.test(r.service) && r.env !== '*' && !/[*?]/.test(r.env)) add(r.service, r.env);
  return [...out.values()];
}

/**
 * Datadog `rate_by_service`: "service:<name>,env:<env>" → rate for every known pair whose rate
 * differs from the default "service:,env:" one (tracers fall back to the default key).
 */
export function datadogRatesFor(s: SamplingSnapshot, extra?: Iterable<{ service: string; env: string }>): RatesState {
  const def = round(resolveRate(s, '', '').rate);
  const entries: Array<[string, number]> = [];
  for (const { service, env } of knownPairs(s, extra)) {
    const rate = round(resolveRate(s, service, env).rate);
    if (rate !== def) entries.push([`service:${service},env:${env}`, rate]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const sorted: Record<string, number> = { 'service:,env:': def };
  for (const [k, rate] of entries) sorted[k] = rate;
  const version = createHash('sha1').update(JSON.stringify(sorted)).digest('hex').slice(0, 16);
  return { rates: sorted, version };
}

/** A Jaeger remote sampling strategy (jaeger.api_v2.SamplingStrategyResponse in its official JSON form). */
export interface JaegerStrategy {
  strategyType: 'PROBABILISTIC';
  probabilisticSampling: { samplingRate: number };
  operationSampling: {
    defaultSamplingProbability: number;
    defaultLowerBoundTracesPerSecond: number;
    perOperationStrategies: Array<{ operation: string; probabilisticSampling: { samplingRate: number } }>;
    defaultUpperBoundTracesPerSecond: number;
  };
}

/**
 * The strategy for a service (and environment): its rate as the probabilistic and default
 * per-operation rate, plus fixed-rate rules naming exact operations (glob operation patterns cannot
 * be expressed in the Jaeger protocol and are not sent).
 */
export function jaegerStrategyFor(s: SamplingSnapshot, service: string, env: string): JaegerStrategy {
  const base = round(resolveRate(s, service, env).rate);
  const ops = new Map<string, number>();
  for (const r of s.rules) {
    if (!r.operation || /[*?]/.test(r.operation) || ops.has(r.operation)) continue;
    if (!ruleMatches(r, service, env, r.operation)) continue;
    // The operation's own resolution (a more specific whole-service rule may win over this one).
    const resolved = resolveRate(s, service, env, r.operation);
    if (resolved.ruleId === r.id) ops.set(r.operation, round(resolved.rate));
  }
  return {
    strategyType: 'PROBABILISTIC',
    probabilisticSampling: { samplingRate: base },
    operationSampling: {
      defaultSamplingProbability: base,
      defaultLowerBoundTracesPerSecond: 0,
      perOperationStrategies: [...ops.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([operation, samplingRate]) => ({ operation, probabilisticSampling: { samplingRate } })),
      defaultUpperBoundTracesPerSecond: 0,
    },
  };
}

/**
 * The strategy `GET /sampling` serves, or null while no rule or adaptive target applies to the
 * service or any of its operations. The Opsvorn SDKs give a served strategy precedence over their
 * local sample rate and treat 404 as "no central strategy", so the 100% default is not served.
 */
export function centralStrategyFor(s: SamplingSnapshot, service: string, env: string): JaegerStrategy | null {
  const strategy = jaegerStrategyFor(s, service, env);
  const governed = resolveRate(s, service, env).source !== 'default' || strategy.operationSampling.perOperationStrategies.length > 0;
  return governed ? strategy : null;
}

// ---------------------------------------------------------------- loading

type RuleRow = typeof samplingRules.$inferSelect & { createdByName: string | null };

export function ruleFromRow(r: RuleRow): SamplingRule {
  return {
    id: r.id,
    service: r.service,
    env: r.env,
    operation: r.operation ?? null,
    mode: (r.mode === 'adaptive' ? 'adaptive' : 'fixed') as SamplingRuleMode,
    sampleRate: r.sampleRate ?? null,
    targetTps: r.targetTps ?? null,
    priority: r.priority,
    enabled: r.enabled,
    description: r.description,
    createdBy: r.createdBy ?? null,
    createdByName: r.createdByName,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

export async function loadSamplingRules(ctx: Ctx): Promise<SamplingRule[]> {
  const rows = await ctx.db
    .select({
      id: samplingRules.id,
      service: samplingRules.service,
      env: samplingRules.env,
      operation: samplingRules.operation,
      mode: samplingRules.mode,
      sampleRate: samplingRules.sampleRate,
      targetTps: samplingRules.targetTps,
      priority: samplingRules.priority,
      enabled: samplingRules.enabled,
      description: samplingRules.description,
      createdBy: samplingRules.createdBy,
      createdAt: samplingRules.createdAt,
      updatedAt: samplingRules.updatedAt,
      createdByName: users.name,
    })
    .from(samplingRules)
    .leftJoin(users, eq(users.id, samplingRules.createdBy));
  return rows.map(ruleFromRow).sort(compareRules);
}

export async function loadSamplingSettings(ctx: Ctx): Promise<SamplingSettings> {
  const [row] = await ctx.db
    .select({ defaultTargetTps: samplingSettings.defaultTargetTps, updatedAt: samplingSettings.updatedAt, updatedByName: users.name })
    .from(samplingSettings)
    .leftJoin(users, eq(users.id, samplingSettings.updatedBy))
    .where(eq(samplingSettings.id, SAMPLING_SETTINGS_ID));
  return {
    defaultTargetTps: row?.defaultTargetTps ?? null,
    updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
    updatedByName: row?.updatedByName ?? null,
  };
}

export async function loadAdaptiveRates(ctx: Ctx): Promise<Map<string, AdaptiveRate>> {
  const rows = await ctx.db.select().from(samplingRates).limit(MAX_PAIRS);
  const out = new Map<string, AdaptiveRate>();
  for (const r of rows) {
    out.set(pairKey(r.service, r.env), {
      service: r.service,
      env: r.env,
      rate: clampRate(r.rate),
      targetTps: r.targetTps,
      observedTps: r.observedTps,
      ruleId: r.ruleId ?? null,
      updatedAt: r.updatedAt.getTime(),
    });
  }
  return out;
}

async function loadSeen(ctx: Ctx, now: number): Promise<Array<{ service: string; env: string }>> {
  const rows = await ctx.db
    .select({ service: samplingStats.service, env: samplingStats.env })
    .from(samplingStats)
    .where(gte(samplingStats.ts, new Date(now - SEEN_WINDOW_MS)))
    .groupBy(samplingStats.service, samplingStats.env)
    .orderBy(desc(sql`sum(${samplingStats.estSpans})`), samplingStats.service, samplingStats.env)
    .limit(MAX_PAIRS);
  return rows;
}

export async function loadSamplingSnapshot(ctx: Ctx, now = Date.now()): Promise<SamplingSnapshot> {
  const [rules, adaptive, settings, seen] = await Promise.all([loadSamplingRules(ctx), loadAdaptiveRates(ctx), loadSamplingSettings(ctx), loadSeen(ctx, now)]);
  return { rules, adaptive, settings, seen, loadedAt: now };
}

export function emptySnapshot(now = Date.now()): SamplingSnapshot {
  return { rules: [], adaptive: new Map(), settings: { defaultTargetTps: null, updatedAt: null, updatedByName: null }, seen: [], loadedAt: now };
}

// ---------------------------------------------------------------- per-instance state

/** The sampling configuration an instance serves, reloaded every few seconds (and right after changes made here). */
export class SamplingControl {
  private snap: SamplingSnapshot | null = null;
  /** The last snapshot loaded successfully, served while the database is unavailable. */
  private last: SamplingSnapshot | null = null;
  private loading: Promise<SamplingSnapshot> | null = null;
  private generation = 0;
  private dd: { snap: SamplingSnapshot; recentVersion: number; state: RatesState } | null = null;
  /**
   * Pairs this instance's Datadog intake saw recently, served until the flushed statistics (the
   * snapshot's `seen`) include them: a new service gets its rate in the response to its first payload.
   */
  private recent = new Map<string, { service: string; env: string; at: number }>();
  private recentVersion = 0;
  private lastError = 0;

  constructor(private readonly ctx: Ctx) {}

  /** The current snapshot; on a database error the last one (or an empty one) keeps being served. */
  async snapshot(maxAgeMs = SNAPSHOT_TTL_MS): Promise<SamplingSnapshot> {
    const now = Date.now();
    if (this.snap && now - this.snap.loadedAt <= maxAgeMs) return this.snap;
    if (!this.loading) {
      const generation = this.generation;
      const loading: Promise<SamplingSnapshot> = loadSamplingSnapshot(this.ctx, now)
        .then((s) => {
          if (generation === this.generation) {
            this.snap = s;
            this.last = s;
            this.pruneRecent(now);
          }
          return s;
        })
        .catch((err: unknown) => {
          if (now - this.lastError > 60_000) {
            this.lastError = now;
            this.ctx.log.warn(`sampling: loading the sampling configuration failed: ${errorMessage(err)}`);
          }
          const fallback = this.last ?? emptySnapshot(now);
          // Retry in a few seconds rather than on every request while the database is down.
          if (generation === this.generation) this.snap = { ...fallback, loadedAt: now - SNAPSHOT_TTL_MS + ERROR_RETRY_MS };
          return fallback;
        })
        .finally(() => {
          if (this.loading === loading) this.loading = null;
        });
      this.loading = loading;
    }
    return this.loading;
  }

  /** Drops the cached snapshot (after rule, settings or adaptive rate changes); the next call reloads it. */
  invalidate(): void {
    this.generation++;
    this.snap = null;
    this.dd = null;
    this.loading = null;
  }

  /** Notes services seen by the Datadog intake so their rates are served before the statistics are flushed. */
  noteSeen(pairs: Iterable<{ service: string; env: string }>, now = Date.now()): void {
    for (const p of pairs) {
      const key = pairKey(p.service, p.env);
      const known = this.recent.get(key);
      if (known) known.at = now;
      else if (this.recent.size < MAX_PAIRS) {
        this.recent.set(key, { service: p.service, env: p.env, at: now });
        this.recentVersion++;
      }
    }
  }

  private pruneRecent(now: number): void {
    for (const [key, p] of this.recent) {
      if (now - p.at > RECENT_TTL_MS) {
        this.recent.delete(key);
        this.recentVersion++;
      }
    }
  }

  /** The Datadog rate_by_service state (recomputed when the snapshot or the seen services change). */
  async datadogRates(): Promise<RatesState> {
    const snap = await this.snapshot();
    if (this.dd && this.dd.snap === snap && this.dd.recentVersion === this.recentVersion) return this.dd.state;
    const state = datadogRatesFor(snap, this.recent.values());
    this.dd = { snap, recentVersion: this.recentVersion, state };
    return state;
  }
}

const controls = new WeakMap<Ctx, SamplingControl>();

export function samplingControl(ctx: Ctx): SamplingControl {
  let c = controls.get(ctx);
  if (!c) {
    c = new SamplingControl(ctx);
    controls.set(ctx, c);
  }
  return c;
}

// ---------------------------------------------------------------- adaptive rates

/**
 * The next adaptive rate: target / observed traces per second, clamped to [0.0001, 1], smoothed
 * in log space against the previous rate (falling fast, rising slowly).
 */
export function nextAdaptiveRate(targetTps: number, observedTps: number, previous?: number): number {
  const raw = observedTps > 0 ? clampRate(targetTps / observedTps) : 1;
  if (previous === undefined || !(previous > 0)) return raw;
  const prev = clampRate(previous);
  const alpha = raw < prev ? ADAPTIVE_ALPHA_DOWN : ADAPTIVE_ALPHA_UP;
  return clampRate(Math.exp(Math.log(prev) + alpha * (Math.log(raw) - Math.log(prev))));
}

/** Estimated traces per second started by each service and environment over the last complete minutes. */
export async function observedTracesPerSecond(ctx: Ctx, now = Date.now(), minutes = ADAPTIVE_WINDOW_MINUTES): Promise<Map<string, { service: string; env: string; tps: number }>> {
  const to = Math.floor(now / MINUTE) * MINUTE;
  const from = to - minutes * MINUTE;
  const rows = await ctx.db
    .select({ service: samplingStats.service, env: samplingStats.env, est: sql<number>`sum(${samplingStats.estTraces})` })
    .from(samplingStats)
    .where(and(gte(samplingStats.ts, new Date(from)), lt(samplingStats.ts, new Date(to))))
    .groupBy(samplingStats.service, samplingStats.env)
    .limit(MAX_PAIRS);
  const out = new Map<string, { service: string; env: string; tps: number }>();
  for (const r of rows) out.set(pairKey(r.service, r.env), { service: r.service, env: r.env, tps: Number(r.est) / ((to - from) / 1000) });
  return out;
}

/**
 * Recomputes the adaptive rates (leader only): one row per service and environment governed by an
 * adaptive target, deleted when the target goes away or the service has been idle for an hour.
 * Returns the number of rates written.
 */
export async function recomputeAdaptiveRates(ctx: Ctx, now = Date.now()): Promise<number> {
  const snap = await loadSamplingSnapshot(ctx, now);
  const observed = await observedTracesPerSecond(ctx, now);
  const pairs = new Map<string, { service: string; env: string }>();
  for (const [k, o] of observed) pairs.set(k, o);
  for (const [k, a] of snap.adaptive) pairs.set(k, a);
  const upserts: Array<typeof samplingRates.$inferInsert> = [];
  const remove: string[] = [];
  for (const [key, { service, env }] of pairs) {
    const target = adaptiveTarget(snap, service, env);
    const prev = snap.adaptive.get(key);
    const seen = observed.get(key);
    const idle = !seen && prev !== undefined && now - prev.updatedAt > ADAPTIVE_IDLE_MS;
    if (!target || idle) {
      if (prev) remove.push(key);
      continue;
    }
    const obs = seen?.tps ?? 0;
    const previous = prev && prev.ruleId === target.ruleId ? prev.rate : undefined;
    const rate = nextAdaptiveRate(target.targetTps, obs, previous);
    // Services without traffic keep their last update time, so they expire.
    const updatedAt = !seen && prev ? new Date(prev.updatedAt) : new Date(now);
    upserts.push({ service, env, rate, targetTps: target.targetTps, observedTps: obs, ruleId: target.ruleId, updatedAt });
  }
  for (let i = 0; i < upserts.length; i += 500) {
    await ctx.db
      .insert(samplingRates)
      .values(upserts.slice(i, i + 500))
      .onConflictDoUpdate({
        target: [samplingRates.service, samplingRates.env],
        set: {
          rate: sql`excluded.rate`,
          targetTps: sql`excluded.target_tps`,
          observedTps: sql`excluded.observed_tps`,
          ruleId: sql`excluded.rule_id`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  }
  for (const key of remove) {
    const a = snap.adaptive.get(key)!;
    await ctx.db.delete(samplingRates).where(and(eq(samplingRates.service, a.service), eq(samplingRates.env, a.env)));
  }
  if (upserts.length || remove.length) samplingControl(ctx).invalidate();
  return upserts.length;
}

/** Deletes adaptive rates of rules that no longer exist or are not adaptive (after rule changes). */
export async function pruneAdaptiveRates(ctx: Ctx, ruleIds: string[]): Promise<void> {
  if (!ruleIds.length) return;
  await ctx.db.delete(samplingRates).where(inArray(samplingRates.ruleId, ruleIds));
}
