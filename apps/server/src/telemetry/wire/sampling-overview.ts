// Ingestion control read models: the per-service overview (spans received, kept and estimated
// before sampling; the effective and configured rates; mechanisms; bytes) and the preview of a
// rule being edited.
import { and, gte, lt, sql } from 'drizzle-orm';
import { samplingStats } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type {
  ResolvedRate,
  SamplingMechanism,
  SamplingOverview,
  SamplingOverviewRow,
  SamplingPreview,
  SamplingPreviewRow,
  SamplingRateSource,
  SamplingRule,
  SamplingRuleInput,
} from '../../shared/sampling';
import { adaptiveTarget, compareRules, nextAdaptiveRate, pairKey, resolveRate, ruleMatches, samplingControl, type AdaptiveRate } from './sampling';
import { flushSamplingStats } from './sampling-stats';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const MAX_OVERVIEW_ROWS = 1_000;
const MAX_PREVIEW_ROWS = 500;
const MAX_PAIRS = 5_000;
const TREND_POINTS = 60;
/** A configured rate counts as applied when the kept share is within this factor of it. */
const APPLIED_FACTOR = 1.25;

/**
 * Where an effective rate (kept / estimated spans) comes from: the configured source when the kept
 * share matches the configured rate, the client when spans arrive sampled at another rate, else
 * the default (everything kept).
 */
export function effectiveSourceFor(effectiveRate: number, configured: ResolvedRate): SamplingRateSource {
  if (configured.source !== 'default') {
    if (configured.rate === 0 ? effectiveRate === 0 : effectiveRate > 0 && Math.abs(Math.log(effectiveRate / configured.rate)) <= Math.log(APPLIED_FACTOR)) {
      return configured.source;
    }
  }
  return effectiveRate < 0.995 ? 'client' : 'default';
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const isoAt = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;

interface PairTotals {
  service: string;
  env: string;
  spans: number;
  keptSpans: number;
  estSpans: number;
  traces: number;
  keptTraces: number;
  estTraces: number;
  bytes: number;
  mechanisms: Map<string, number>;
  trend: number[];
}

/**
 * Traffic per service and environment between `from` and `to` (epoch ms), from the per-minute
 * statistics. Rates are per second of the covered time (whole minutes from `from`, up to now).
 */
export async function samplingOverview(ctx: Ctx, range: { from: number; to: number }, now = Date.now()): Promise<SamplingOverview> {
  // This instance's pending counters first, so the page reflects what was just received.
  await flushSamplingStats(ctx).catch((err: unknown) => ctx.log.warn(`sampling: flushing statistics failed: ${errorMessage(err)}`));
  const start = Math.ceil(range.from / MINUTE) * MINUTE;
  const end = Math.max(start + 1000, Math.min(now, Math.ceil(range.to / MINUTE) * MINUTE));
  const seconds = (end - start) / 1000;
  const bucketMs = Math.max(MINUTE, Math.ceil((end - start) / TREND_POINTS / MINUTE) * MINUTE);
  const buckets = Math.max(1, Math.ceil((end - start) / bucketMs));
  const where = and(gte(samplingStats.ts, new Date(start)), lt(samplingStats.ts, new Date(Math.min(range.to, end))));

  const [snap, totals, trend] = await Promise.all([
    samplingControl(ctx).snapshot(),
    ctx.db
      .select({
        service: samplingStats.service,
        env: samplingStats.env,
        mechanism: samplingStats.mechanism,
        spans: sql<number>`sum(${samplingStats.spans})`,
        keptSpans: sql<number>`sum(${samplingStats.keptSpans})`,
        estSpans: sql<number>`sum(${samplingStats.estSpans})`,
        traces: sql<number>`sum(${samplingStats.traces})`,
        keptTraces: sql<number>`sum(${samplingStats.keptTraces})`,
        estTraces: sql<number>`sum(${samplingStats.estTraces})`,
        bytes: sql<number>`sum(${samplingStats.bytes})`,
      })
      .from(samplingStats)
      .where(where)
      .groupBy(samplingStats.service, samplingStats.env, samplingStats.mechanism)
      .limit(MAX_PAIRS * 5),
    ctx.db
      .select({
        service: samplingStats.service,
        env: samplingStats.env,
        // Integers computed here (not user input), inlined so the grouped expression is identical.
        bucket: sql<number>`floor((extract(epoch from ${samplingStats.ts}) * 1000 - ${sql.raw(String(start))}) / ${sql.raw(String(bucketMs))})::int`,
        estSpans: sql<number>`sum(${samplingStats.estSpans})`,
      })
      .from(samplingStats)
      .where(where)
      .groupBy(samplingStats.service, samplingStats.env, sql`3`)
      .limit(MAX_PAIRS * TREND_POINTS),
  ]);

  const pairs = new Map<string, PairTotals>();
  for (const r of totals) {
    const key = pairKey(r.service, r.env);
    let p = pairs.get(key);
    if (!p) {
      p = { service: r.service, env: r.env, spans: 0, keptSpans: 0, estSpans: 0, traces: 0, keptTraces: 0, estTraces: 0, bytes: 0, mechanisms: new Map(), trend: new Array<number>(buckets).fill(0) };
      pairs.set(key, p);
    }
    p.spans += num(r.spans);
    p.keptSpans += num(r.keptSpans);
    p.estSpans += num(r.estSpans);
    p.traces += num(r.traces);
    p.keptTraces += num(r.keptTraces);
    p.estTraces += num(r.estTraces);
    p.bytes += num(r.bytes);
    p.mechanisms.set(r.mechanism, (p.mechanisms.get(r.mechanism) ?? 0) + num(r.spans));
  }
  for (const r of trend) {
    const p = pairs.get(pairKey(r.service, r.env));
    const i = num(r.bucket);
    if (p && i >= 0 && i < buckets) p.trend[i]! += num(r.estSpans);
  }

  const rows: SamplingOverviewRow[] = [];
  for (const p of pairs.values()) {
    const configured = resolveRate(snap, p.service, p.env);
    const effectiveRate = p.estSpans > 0 ? Math.min(1, p.keptSpans / p.estSpans) : 1;
    rows.push({
      service: p.service,
      env: p.env,
      ingestedSpansPerSec: p.spans / seconds,
      keptSpansPerSec: p.keptSpans / seconds,
      estimatedSpansPerSec: p.estSpans / seconds,
      ingestedTracesPerSec: p.traces / seconds,
      keptTracesPerSec: p.keptTraces / seconds,
      estimatedTracesPerSec: p.estTraces / seconds,
      effectiveRate,
      effectiveSource: effectiveSourceFor(effectiveRate, configured),
      configured,
      mechanisms: [...p.mechanisms.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([m]) => m as SamplingMechanism | 'none'),
      bytes: p.bytes,
      bytesPerDay: (p.bytes / seconds) * 86_400,
      trend: p.trend.map((v, i) => v / ((Math.min(end, start + (i + 1) * bucketMs) - (start + i * bucketMs)) / 1000)),
      adaptive: adaptiveInfo(snap.adaptive.get(pairKey(p.service, p.env)), configured, adaptiveTarget(snap, p.service, p.env)),
    });
  }
  rows.sort((a, b) => b.estimatedSpansPerSec - a.estimatedSpansPerSec || a.service.localeCompare(b.service) || a.env.localeCompare(b.env));
  rows.length = Math.min(rows.length, MAX_OVERVIEW_ROWS);
  const sum = (f: (r: SamplingOverviewRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  return {
    from: new Date(start).toISOString(),
    to: new Date(end).toISOString(),
    bucketSeconds: bucketMs / 1000,
    rows,
    totals: {
      ingestedSpansPerSec: sum((r) => r.ingestedSpansPerSec),
      keptSpansPerSec: sum((r) => r.keptSpansPerSec),
      estimatedSpansPerSec: sum((r) => r.estimatedSpansPerSec),
      bytesPerDay: sum((r) => r.bytesPerDay),
    },
    defaultTargetTps: snap.settings.defaultTargetTps,
  };
}

function adaptiveInfo(a: AdaptiveRate | undefined, configured: ResolvedRate, target: { targetTps: number; ruleId: string | null } | null): SamplingOverviewRow['adaptive'] {
  if (configured.source !== 'adaptive' || !target) return null;
  const current = a && a.ruleId === target.ruleId ? a : undefined;
  return { targetTps: target.targetTps, observedTps: current ? current.observedTps : null, updatedAt: current ? new Date(current.updatedAt).toISOString() : null };
}

// ---------------------------------------------------------------- rule preview

/** A name matching an operation glob, to evaluate operation rules for a representative operation. */
export function sampleOfGlob(pattern: string): string {
  return pattern.replace(/\*/g, '').replace(/\?/g, '_');
}

/** Services and environments with traffic in the last day, with their estimated traces per second over the last hour. */
async function recentTraffic(ctx: Ctx, now: number): Promise<Map<string, { service: string; env: string; tps: number }>> {
  const rows = await ctx.db
    .select({
      service: samplingStats.service,
      env: samplingStats.env,
      est: sql<number>`coalesce(sum(${samplingStats.estTraces}) filter (where ${samplingStats.ts} >= ${isoAt(now - HOUR)}), 0)`,
    })
    .from(samplingStats)
    .where(gte(samplingStats.ts, new Date(now - DAY)))
    .groupBy(samplingStats.service, samplingStats.env)
    .limit(MAX_PAIRS);
  const out = new Map<string, { service: string; env: string; tps: number }>();
  for (const r of rows) out.set(pairKey(r.service, r.env), { service: r.service, env: r.env, tps: num(r.est) / 3600 });
  return out;
}

/**
 * What saving a rule would change: every service with recent traffic the rule matches (or that the
 * rule being replaced applies to today), with its current rate and the rate after the change.
 * Adaptive rates are projected from the last hour's traffic. The rule is previewed as enabled.
 */
export async function previewSamplingRule(ctx: Ctx, input: Required<Omit<SamplingRuleInput, 'enabled' | 'description'>>, replaceId: string | null, now = Date.now()): Promise<SamplingPreview> {
  const snap = await samplingControl(ctx).snapshot();
  const traffic = await recentTraffic(ctx, now);
  const existing = replaceId ? snap.rules.find((r) => r.id === replaceId) : undefined;
  const at = new Date(now).toISOString();
  const candidate: SamplingRule = {
    id: existing?.id ?? 'preview',
    service: input.service,
    env: input.env,
    operation: input.operation,
    mode: input.mode,
    sampleRate: input.sampleRate,
    targetTps: input.targetTps,
    priority: input.priority,
    enabled: true,
    description: '',
    createdBy: null,
    createdByName: null,
    createdAt: existing?.createdAt ?? at,
    updatedAt: at,
  };
  const pairs = new Map(traffic);
  for (const r of [...snap.rules, candidate]) {
    if (pairs.size >= MAX_PAIRS) break;
    if (!/[*?]/.test(r.service) && r.env !== '*' && !/[*?]/.test(r.env) && !pairs.has(pairKey(r.service, r.env))) {
      pairs.set(pairKey(r.service, r.env), { service: r.service, env: r.env, tps: 0 });
    }
  }
  const op = candidate.operation ? sampleOfGlob(candidate.operation) : undefined;
  const adaptive = new Map(snap.adaptive);
  if (candidate.mode === 'adaptive' && candidate.targetTps) {
    for (const [key, p] of pairs) {
      if (!ruleMatches(candidate, p.service, p.env)) continue;
      adaptive.set(key, { service: p.service, env: p.env, rate: nextAdaptiveRate(candidate.targetTps, p.tps), targetTps: candidate.targetTps, observedTps: p.tps, ruleId: candidate.id, updatedAt: now });
    }
  }
  const hypothetical = { ...snap, rules: [...snap.rules.filter((r) => r.id !== candidate.id), candidate].sort(compareRules), adaptive };

  const rows: SamplingPreviewRow[] = [];
  for (const p of pairs.values()) {
    const matches = ruleMatches(candidate, p.service, p.env, op);
    const current = resolveRate(snap, p.service, p.env, op);
    if (!matches && !(existing && current.ruleId === existing.id)) continue;
    const next = resolveRate(hypothetical, p.service, p.env, op);
    rows.push({ service: p.service, env: p.env, tracesPerSec: p.tps, matches, current, next, shadowedBy: matches && next.ruleId !== candidate.id ? next.ruleId : null });
  }
  rows.sort((a, b) => Number(b.matches) - Number(a.matches) || b.tracesPerSec - a.tracesPerSec || a.service.localeCompare(b.service) || a.env.localeCompare(b.env));
  return { rows: rows.slice(0, MAX_PREVIEW_ROWS), considered: pairs.size };
}
