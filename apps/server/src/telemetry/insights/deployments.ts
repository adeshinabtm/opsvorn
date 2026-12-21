// Deployments: the versions a service ran, with a verdict per version (healthy, regressed or not
// enough data) from comparing each version shortly after it rolled out with the version it replaced,
// the rollout (share of requests per version over time), and a detailed two-version comparison.
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { apmStats as statsTable, apmVersions, changeEvents, errorIssues, errorStats, insights } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import type {
  DeploymentComparison,
  DeploymentEndpointDelta,
  DeploymentIssue,
  DeploymentStats,
  DeploymentsResponse,
  DeploymentVerdict,
  DeploymentVersion,
} from '../../shared/insights';
import { sketchBinValue } from '../traces/sketch';
import { bucketList, latencyDistribution, loadStats, mergeCells, mergeHists, redTotals, statWindow, type Cell } from '../traces/stats';
import { SERVICE_ROLLUP } from '../traces/store';
import { round, twoProportionZ } from './baseline';
import { fmtMs, fmtPct } from './detectors';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const SEP = '\u0001';

type Hist = Map<number, number>;

/** Requests needed on both sides for a verdict. */
export const VERDICT_MIN_REQUESTS = 100;
/** How long after a rollout a version is judged. */
export const VERDICT_WINDOW = 2 * HOUR;

const iso = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;
const envCond = (col: SQL | typeof statsTable.env, env: string | null | undefined) => (env === null || env === undefined ? sql`` : sql` and ${col} = ${env}`);

export function deploymentStats(cell: Cell, hist: Hist | null | undefined, rangeMs: number): DeploymentStats {
  const t = redTotals(cell, hist, Math.max(MINUTE, rangeMs));
  return {
    requests: t.requests,
    errors: t.errors,
    errorRate: round(t.errorRate, 4),
    rps: round(t.rps, 4),
    p50: t.p50 === null ? null : round(t.p50, 3),
    p95: t.p95 === null ? null : round(t.p95, 3),
    p99: t.p99 === null ? null : round(t.p99, 3),
  };
}

/**
 * Verdict for version b against version a: regressed when its error rate is ≥ 1 point and 1.5×
 * higher (z ≥ 3), or its p95 is ≥ 1.3× and 30 ms slower; insufficient data under 100 requests.
 */
export function deploymentVerdict(a: DeploymentStats | null, b: DeploymentStats): { verdict: DeploymentVerdict; reasons: string[]; errorRegression: boolean; latencyRegression: boolean } {
  if (!a || a.requests < VERDICT_MIN_REQUESTS || b.requests < VERDICT_MIN_REQUESTS) return { verdict: 'insufficient_data', reasons: [], errorRegression: false, latencyRegression: false };
  const z = twoProportionZ(b.errors, b.requests, a.errors, a.requests);
  const errorRegression = b.errorRate - a.errorRate >= 1 && b.errorRate >= 1.5 * Math.max(a.errorRate, 0.05) && z >= 3 && b.errors >= 5;
  const latencyRegression = a.p95 !== null && b.p95 !== null && b.p95 >= 1.3 * a.p95 && b.p95 >= a.p95 + 30;
  const reasons: string[] = [];
  if (errorRegression) reasons.push(`Error rate ${fmtPct(b.errorRate)} vs ${fmtPct(a.errorRate)}`);
  if (latencyRegression) reasons.push(`p95 ${fmtMs(b.p95!)} vs ${fmtMs(a.p95!)}`);
  return { verdict: errorRegression || latencyRegression ? 'regressed' : 'healthy', reasons, errorRegression, latencyRegression };
}

/**
 * The service-level verdict, also regressed when any endpoint regressed; the reasons list the
 * service's first, then the three worst endpoints'.
 */
function verdictWithEndpoints(side: (which: 'a' | 'b', resource: string) => DeploymentStats, resources: Iterable<string>): { verdict: DeploymentVerdict; reasons: string[] } {
  const service = deploymentVerdict(side('a', SERVICE_ROLLUP), side('b', SERVICE_ROLLUP));
  let regressed = service.verdict === 'regressed';
  const endpointReasons: Array<{ score: number; text: string }> = [];
  for (const resource of resources) {
    if (resource === SERVICE_ROLLUP) continue;
    const sa = side('a', resource);
    const sb = side('b', resource);
    const v = deploymentVerdict(sa, sb);
    if (v.verdict !== 'regressed') continue;
    regressed = true;
    // A service with a single endpoint would repeat its own reasons.
    if (v.reasons.join() === service.reasons.join()) continue;
    const score = Math.max(sb.errorRate - sa.errorRate, sa.p95 && sb.p95 ? (sb.p95 / sa.p95 - 1) * 10 : 0);
    endpointReasons.push({ score, text: `${resource}: ${v.reasons.join(', ')}` });
  }
  endpointReasons.sort((x, y) => y.score - x.score);
  return { verdict: regressed ? 'regressed' : service.verdict, reasons: [...service.reasons, ...endpointReasons.slice(0, 3).map((r) => r.text)] };
}

interface VersionRow {
  version: string;
  first: number;
  last: number;
}

async function versionRows(ctx: Ctx, service: string, env: string | null | undefined): Promise<VersionRow[]> {
  const list = rows<VersionRow>(
    await ctx.db.execute(sql`
      select ${apmVersions.version} as version, (extract(epoch from min(${apmVersions.firstSeenAt})) * 1000)::float8 as first,
        (extract(epoch from max(${apmVersions.lastSeenAt})) * 1000)::float8 as last
      from ${apmVersions} where ${apmVersions.service} = ${service}${envCond(apmVersions.env as never, env)} and ${apmVersions.version} <> ''
      group by 1 order by 2`),
  );
  return list.map((r) => ({ version: r.version, first: Number(r.first), last: Number(r.last) }));
}

/** Version b over its first two hours vs version a just before (or while both served traffic). */
async function judge(ctx: Ctx, service: string, env: string | null | undefined, a: VersionRow, b: VersionRow, now: number) {
  const from = b.first - HOUR;
  const to = Math.min(b.first + VERDICT_WINDOW, b.last + MINUTE, now);
  const win = await statWindow(ctx, from, Math.max(to, b.first + MINUTE), { step: null });
  const stats = await loadStats(ctx, win, sql`${statsTable.service} = ${service}${envCond(statsTable.env as never, env)} and ${statsTable.version} in (${a.version}, ${b.version})`, {
    group: sql`concat_ws(chr(1), ${statsTable.version}, ${statsTable.resource})`,
    hist: 'total',
  });
  const side = (version: string, resource: string, rangeMs: number) => {
    const g = `${version}${SEP}${resource}`;
    return deploymentStats(mergeCells(stats.cells.get(g)?.values() ?? []), stats.hists.get(g)?.get(0), rangeMs);
  };
  const aRange = Math.min(b.first, a.last + MINUTE) - Math.max(from, a.first) + Math.max(0, Math.min(to, a.last) - b.first);
  const bRange = to - b.first;
  const resources = new Set<string>();
  for (const g of stats.cells.keys()) {
    const [version, resource] = g.split(SEP) as [string, string];
    if (version === b.version) resources.add(resource);
  }
  const { verdict, reasons } = verdictWithEndpoints((which, resource) => (which === 'a' ? side(a.version, resource, aRange) : side(b.version, resource, bRange)), resources);
  return { verdict, reasons, previousStats: side(a.version, SERVICE_ROLLUP, aRange), window: { from: b.first, to } };
}

export async function listDeployments(ctx: Ctx, opts: { service: string; env?: string | null; from: number; to: number; now?: number }): Promise<DeploymentsResponse> {
  const now = opts.now ?? Date.now();
  const all = await versionRows(ctx, opts.service, opts.env);
  const win = await statWindow(ctx, opts.from, opts.to, { points: 60 });
  const stats = await loadStats(ctx, win, sql`${statsTable.service} = ${opts.service} and ${statsTable.resource} = ${SERVICE_ROLLUP}${envCond(statsTable.env as never, opts.env)}`, {
    group: sql`${statsTable.version}`,
    hist: 'total',
  });
  const inRange = all.filter((v) => stats.cells.has(v.version) || (v.last >= opts.from && v.first <= opts.to));
  const step = win.step ?? win.rangeMs;
  const buckets = bucketList(win);

  // Share of requests per version over time.
  const totals = new Map<number, number>();
  for (const cells of stats.cells.values()) for (const [t, c] of cells) totals.set(t, (totals.get(t) ?? 0) + c.hits);
  const series = inRange
    .filter((v) => stats.cells.has(v.version))
    .slice(-8)
    .map((v) => ({
      version: v.version,
      points: buckets.map((t): [number, number | null] => {
        const total = totals.get(t) ?? 0;
        return [t, total ? round(((stats.cells.get(v.version)?.get(t)?.hits ?? 0) / total) * 100, 2) : null];
      }),
    }));
  const lastBuckets = buckets.filter((t) => (totals.get(t) ?? 0) > 0).slice(-2);
  const lastTotal = lastBuckets.reduce((a, t) => a + (totals.get(t) ?? 0), 0);

  const versions = inRange.slice(-20);
  const [insightRows, eventRows, issueRows] = await Promise.all([
    ctx.db
      .select({ id: insights.id, details: insights.details, detectedAt: insights.detectedAt })
      .from(insights)
      .where(and(eq(insights.kind, 'deployment'), eq(insights.service, opts.service), opts.env ? eq(insights.env, opts.env) : undefined))
      .orderBy(desc(insights.detectedAt))
      .limit(200),
    ctx.db
      .select({ id: changeEvents.id, title: changeEvents.title, author: changeEvents.author, url: changeEvents.url, version: changeEvents.version, ts: changeEvents.ts })
      .from(changeEvents)
      .where(and(eq(changeEvents.kind, 'deployment'), eq(changeEvents.service, opts.service)))
      .orderBy(desc(changeEvents.ts))
      .limit(500),
    rows<{ first: number }>(
      await ctx.db.execute(sql`
        select (extract(epoch from ${errorIssues.firstSeenAt}) * 1000)::float8 as first from ${errorIssues}
        where ${errorIssues.service} = ${opts.service}${envCond(errorIssues.env as never, opts.env)} and ${errorIssues.firstSeenAt} >= ${iso(versions[0]?.first ?? opts.from)}`),
    ),
  ]);
  const out: DeploymentVersion[] = [];
  for (const v of versions) {
    const idx = all.indexOf(v);
    const prev = idx > 0 ? all[idx - 1]! : null;
    const next = idx >= 0 && idx < all.length - 1 ? all[idx + 1]! : null;
    const cells = stats.cells.get(v.version);
    const rangeMs = Math.min(v.last + MINUTE, opts.to) - Math.max(v.first, opts.from);
    const own = deploymentStats(mergeCells(cells?.values() ?? []), mergeHists(stats.hists.get(v.version)?.values() ?? []), rangeMs);
    const judged = prev ? await judge(ctx, opts.service, opts.env, prev, v, now) : null;
    const until = next?.first ?? Infinity;
    const insight = insightRows.find((r) => (r.details as { version?: string }).version === v.version);
    const event = eventRows.find((e) => e.version === v.version) ?? null;
    out.push({
      version: v.version,
      firstSeen: v.first,
      lastSeen: v.last,
      previous: prev?.version ?? null,
      stats: own,
      previousStats: judged?.previousStats ?? null,
      verdict: judged?.verdict ?? 'insufficient_data',
      reasons: judged?.reasons ?? [],
      verdictWindow: judged?.window ?? null,
      newIssues: issueRows.filter((r) => Number(r.first) >= v.first && Number(r.first) < until).length,
      insightId: insight?.id ?? null,
      share: lastTotal ? round((lastBuckets.reduce((a, t) => a + (cells?.get(t)?.hits ?? 0), 0) / lastTotal) * 100, 1) : 0,
      event: event ? { id: event.id, title: event.title, author: event.author, url: event.url } : null,
    });
  }
  out.reverse();
  return { service: opts.service, env: opts.env ?? null, from: opts.from, to: opts.to, versions: out, rollout: { step, series } };
}

// ------------------------------------------------------------------------------------------ compare

async function issueList(ctx: Ctx, where: SQL, countFrom: number, countTo: number, env: string | null | undefined): Promise<DeploymentIssue[]> {
  const list = rows<{ id: string; fingerprint: string; error_type: string | null; message: string | null; status: string; first: number }>(
    await ctx.db.execute(sql`
      select ${errorIssues.id} as id, ${errorIssues.fingerprint} as fingerprint, ${errorIssues.errorType} as error_type, ${errorIssues.message} as message,
        ${errorIssues.status} as status, (extract(epoch from ${errorIssues.firstSeenAt}) * 1000)::float8 as first
      from ${errorIssues} where ${where} order by ${errorIssues.firstSeenAt} desc limit 50`),
  );
  if (!list.length) return [];
  const counts = rows<{ fp: string; n: number }>(
    await ctx.db.execute(sql`
      select ${errorStats.fingerprint} as fp, sum(${errorStats.count})::float8 as n from ${errorStats}
      where ${errorStats.fingerprint} in (${sql.join(list.map((r) => sql`${r.fingerprint}`), sql`, `)}) and ${errorStats.ts} >= ${iso(countFrom)} and ${errorStats.ts} < ${iso(countTo)}${envCond(errorStats.env as never, env)}
      group by 1`),
  );
  const byFp = new Map(counts.map((c) => [c.fp, Number(c.n)]));
  return list
    .map((r) => ({ id: r.id, type: r.error_type, message: r.message ? r.message.slice(0, 300) : null, status: r.status, count: byFp.get(r.fingerprint) ?? 0, firstSeen: Number(r.first) }))
    .sort((a, b) => b.count - a.count);
}

/** Latency distributions of two sketches on shared buckets (percent of each side's requests). */
export function latencyOverlay(a: Hist, b: Hist, maxBuckets = 40): DeploymentComparison['latency'] {
  const union = mergeHists([a, b]);
  const buckets = latencyDistribution(union, maxBuckets);
  if (!buckets.length) return [];
  const share = (h: Hist) => {
    const counts = new Array<number>(buckets.length).fill(0);
    let total = 0;
    for (const [bin, n] of h) {
      const v = sketchBinValue(bin);
      let lo = 0;
      let hi = buckets.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (buckets[mid]!.fromMs <= v) lo = mid;
        else hi = mid - 1;
      }
      counts[lo]! += n;
      total += n;
    }
    return counts.map((c) => (total ? round((c / total) * 100, 2) : 0));
  };
  const sa = share(a);
  const sb = share(b);
  return buckets.map((bk, i) => ({ fromMs: round(bk.fromMs, 4), toMs: round(bk.toMs, 4), a: sa[i]!, b: sb[i]! }));
}

export async function compareDeployments(ctx: Ctx, opts: { service: string; env?: string | null; a: string; b: string }): Promise<DeploymentComparison> {
  const all = await versionRows(ctx, opts.service, opts.env);
  const A = all.find((v) => v.version === opts.a);
  const B = all.find((v) => v.version === opts.b);
  if (!A) throw notFound(`Version ${opts.a}`);
  if (!B) throw notFound(`Version ${opts.b}`);
  const load = async (v: VersionRow, from: number, to: number) => {
    const win = await statWindow(ctx, from, Math.max(to, from + MINUTE), { step: null });
    const stats = await loadStats(ctx, win, sql`${statsTable.service} = ${opts.service}${envCond(statsTable.env as never, opts.env)} and ${statsTable.version} = ${v.version}`, {
      group: sql`${statsTable.resource}`,
      hist: 'total',
    });
    return { stats, rangeMs: to - from };
  };
  // Both versions over the time they served traffic together (a canary), otherwise the end of a's
  // life against the start of b's.
  const overlapFrom = Math.max(A.first, B.first);
  const overlapTo = Math.min(A.last, B.last) + MINUTE;
  let wa: [number, number] = [Math.max(A.first, A.last - VERDICT_WINDOW), A.last + MINUTE];
  let wb: [number, number] = [B.first, Math.min(B.last + MINUTE, B.first + VERDICT_WINDOW)];
  if (overlapTo - overlapFrom >= 10 * MINUTE) {
    const [oa, ob] = await Promise.all([load(A, overlapFrom, overlapTo), load(B, overlapFrom, overlapTo)]);
    const hits = (x: typeof oa) => mergeCells(x.stats.cells.get(SERVICE_ROLLUP)?.values() ?? []).hits;
    if (hits(oa) >= VERDICT_MIN_REQUESTS && hits(ob) >= VERDICT_MIN_REQUESTS) {
      wa = [overlapFrom, overlapTo];
      wb = [overlapFrom, overlapTo];
    }
  }
  const [la, lb] = await Promise.all([load(A, wa[0], wa[1]), load(B, wb[0], wb[1])]);
  const statsOf = (l: typeof la, resource: string) =>
    deploymentStats(mergeCells(l.stats.cells.get(resource)?.values() ?? []), l.stats.hists.get(resource)?.get(0), l.rangeMs);
  const sa = statsOf(la, SERVICE_ROLLUP);
  const sb = statsOf(lb, SERVICE_ROLLUP);
  const resources = new Set<string>([...la.stats.cells.keys(), ...lb.stats.cells.keys()]);
  const verdict = verdictWithEndpoints((which, resource) => statsOf(which === 'a' ? la : lb, resource), resources);
  resources.delete(SERVICE_ROLLUP);
  const endpoints: DeploymentEndpointDelta[] = [];
  for (const resource of resources) {
    const a = statsOf(la, resource);
    const b = statsOf(lb, resource);
    if (a.requests + b.requests < 20) continue;
    const errorRateDelta = round(b.errorRate - a.errorRate, 3);
    const p95Ratio = a.p95 && b.p95 ? round(b.p95 / a.p95, 3) : null;
    const enough = a.requests >= 20 && b.requests >= 20;
    const regression = enough ? round(Math.max(0, errorRateDelta) + Math.max(0, ((p95Ratio ?? 1) - 1) * 10), 3) : 0;
    endpoints.push({ resource, a, b, errorRateDelta, p95Ratio, regression });
  }
  endpoints.sort((x, y) => y.regression - x.regression || y.b.requests - x.b.requests);

  const scope = sql`${errorIssues.service} = ${opts.service}${envCond(errorIssues.env as never, opts.env)}`;
  const [newIssues, goneIssues] = await Promise.all([
    // First seen while b was running (within its window).
    issueList(ctx, sql`${scope} and ${errorIssues.firstSeenAt} >= ${iso(wb[0] - MINUTE)} and ${errorIssues.firstSeenAt} < ${iso(wb[1])} and ${errorIssues.firstSeenAt} >= ${iso(B.first - MINUTE)}`, wb[0], wb[1], opts.env),
    // Seen while a was running and not since b rolled out.
    issueList(
      ctx,
      sql`${scope} and ${errorIssues.firstSeenAt} < ${iso(B.first)} and ${errorIssues.lastSeenAt} >= ${iso(wa[0])} and ${errorIssues.lastSeenAt} < ${iso(B.first + 10 * MINUTE)} and ${errorIssues.lastSeenAt} >= ${iso(B.first - 10 * MINUTE)}`,
      wa[0],
      wa[1],
      opts.env,
    ),
  ]);
  return {
    service: opts.service,
    env: opts.env ?? null,
    a: { version: A.version, firstSeen: A.first, lastSeen: A.last, stats: sa, window: { from: wa[0], to: wa[1] } },
    b: { version: B.version, firstSeen: B.first, lastSeen: B.last, stats: sb, window: { from: wb[0], to: wb[1] } },
    verdict: verdict.verdict,
    reasons: verdict.reasons,
    endpoints: endpoints.slice(0, 50),
    newIssues,
    goneIssues,
    latency: latencyOverlay(mergeHists(la.stats.hists.get(SERVICE_ROLLUP)?.values() ?? []), mergeHists(lb.stats.hists.get(SERVICE_ROLLUP)?.values() ?? [])),
  };
}
