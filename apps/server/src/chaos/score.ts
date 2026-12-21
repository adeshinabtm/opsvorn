// Resilience score per service over a window: how often experiments held their steady state, how many
// expected detections fired (on time), and how ready paging was in fire drills.
import { and, eq, gte, inArray, isNotNull } from 'drizzle-orm';
import { chaosDrillRuns, chaosDrills, chaosExperiments, chaosRuns, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { scoreGrade, type ResilienceScore } from '../shared/chaos';

export const SCORE_WEIGHTS = { experiments: 40, detection: 35, drills: 25 };
export const SCORE_WINDOW_DAYS = 90;

const FINISHED_RUNS = ['completed', 'halted', 'failed', 'cancelled'];
const FINISHED_DRILLS = ['completed', 'failed', 'cancelled'];

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
}

const later = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a > b ? a : b);

export interface ScoreOptions {
  serviceId?: string;
  days?: number;
  now?: Date;
}

/**
 * One score per service with chaos experiments or drills (or the asked-for service). Components
 * without data are left out and the rest re-weighted; no data at all gives a null score.
 */
export async function computeScores(ctx: Ctx, opts: ScoreOptions = {}): Promise<ResilienceScore[]> {
  const since = new Date((opts.now ?? new Date()).getTime() - (opts.days ?? SCORE_WINDOW_DAYS) * 86_400_000);
  const byService = opts.serviceId ? [opts.serviceId] : null;
  const [runs, drillRuns, expServices, drillServices] = await Promise.all([
    ctx.db
      .select({ serviceId: chaosRuns.serviceId, verdict: chaosRuns.verdict, detections: chaosRuns.detections, createdAt: chaosRuns.createdAt, endedAt: chaosRuns.endedAt })
      .from(chaosRuns)
      .where(and(gte(chaosRuns.createdAt, since), inArray(chaosRuns.status, FINISHED_RUNS), byService ? inArray(chaosRuns.serviceId, byService) : isNotNull(chaosRuns.serviceId))),
    ctx.db
      .select({ serviceId: chaosDrillRuns.serviceId, report: chaosDrillRuns.report, startedAt: chaosDrillRuns.startedAt, ackTargetSec: chaosDrills.ackTargetSec })
      .from(chaosDrillRuns)
      .innerJoin(chaosDrills, eq(chaosDrills.id, chaosDrillRuns.drillId))
      .where(
        and(
          gte(chaosDrillRuns.startedAt, since),
          inArray(chaosDrillRuns.status, FINISHED_DRILLS),
          byService ? inArray(chaosDrillRuns.serviceId, byService) : isNotNull(chaosDrillRuns.serviceId),
        ),
      ),
    ctx.db.selectDistinct({ id: chaosExperiments.serviceId }).from(chaosExperiments).where(isNotNull(chaosExperiments.serviceId)),
    ctx.db.selectDistinct({ id: chaosDrills.serviceId }).from(chaosDrills),
  ]);
  const ids = new Set<string>(byService ?? []);
  if (!byService) {
    for (const r of [...expServices, ...drillServices, ...runs, ...drillRuns]) {
      const id = 'id' in r ? r.id : r.serviceId;
      if (id) ids.add(id);
    }
  }
  if (!ids.size) return [];
  const names = await ctx.db
    .select({ id: services.id, name: services.name })
    .from(services)
    .where(inArray(services.id, [...ids]));
  const out: ResilienceScore[] = [];
  for (const svc of names) {
    const mine = runs.filter((r) => r.serviceId === svc.id);
    const drills = drillRuns.filter((d) => d.serviceId === svc.id);
    const held = mine.filter((r) => r.verdict === 'held').length;
    const failed = mine.filter((r) => r.verdict === 'failed').length;
    const rate = held + failed ? held / (held + failed) : null;

    const results = mine.flatMap((r) => r.detections).filter((d) => d.status !== 'pending');
    const onTime = results.filter((d) => d.status === 'fired').length;
    const late = results.filter((d) => d.status === 'late').length;
    const coverage = results.length ? (onTime + late * 0.5) / results.length : null;

    // Per drill: acked within target 1, acked late 0.6, never 0; minus readiness problems found.
    const acked = drills.filter((d) => d.report?.ackedAt).length;
    const perDrill = drills.map((d) => {
      const rep = d.report;
      let v = !rep?.ackedAt ? 0 : rep.ttaSec !== null && rep.ttaSec <= d.ackTargetSec ? 1 : 0.6;
      for (const issue of rep?.readiness ?? []) v -= issue.severity === 'critical' ? 0.25 : issue.severity === 'warning' ? 0.1 : 0;
      return Math.max(0, v);
    });
    const readiness = perDrill.length ? perDrill.reduce((a, b) => a + b, 0) / perDrill.length : null;

    const parts: Array<[number | null, number]> = [
      [rate, SCORE_WEIGHTS.experiments],
      [coverage, SCORE_WEIGHTS.detection],
      [readiness, SCORE_WEIGHTS.drills],
    ];
    const present = parts.filter((p): p is [number, number] => p[0] !== null);
    const weight = present.reduce((a, [, w]) => a + w, 0);
    const score = weight ? Math.round((present.reduce((a, [v, w]) => a + v * w, 0) / weight) * 100) : null;
    let last: Date | null = null;
    for (const r of mine) last = later(last, r.endedAt ?? r.createdAt);
    for (const d of drills) last = later(last, d.startedAt);
    out.push({
      serviceId: svc.id,
      serviceName: svc.name,
      score,
      grade: scoreGrade(score),
      experiments: { runs: mine.length, held, failed, rate: rate === null ? null : Math.round(rate * 1000) / 1000 },
      detection: { expected: results.length, fired: onTime + late, late, coverage: coverage === null ? null : Math.round(coverage * 1000) / 1000 },
      drills: {
        runs: drills.length,
        acked,
        medianTtaSec: median(drills.flatMap((d) => (d.report?.ttaSec != null ? [d.report.ttaSec] : []))),
        readiness: readiness === null ? null : Math.round(readiness * 1000) / 1000,
      },
      lastRunAt: last?.toISOString() ?? null,
    });
  }
  // Worst first: those are the services that need attention.
  return out.sort((a, b) => (a.score ?? 101) - (b.score ?? 101) || a.serviceName.localeCompare(b.serviceName));
}
