// What a run does beyond its own record: metrics for dashboards and monitors, change events (markers
// on every chart), result notifications, and opt-in paging when a scheduled run fails.
import { and, desc, eq, lt, notInArray } from 'drizzle-orm';
import { loadTestRuns, services } from '../db/schema';
import { createAlert, resolveServiceAlerts } from '../engine/alerts';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { MessageState } from '../notify/messages';
import { noticeMessage, notifyChannels } from '../notify/send';
import { ACTIVE_RUN_STATUSES, formatDuration, formatThresholdValue, planTotals, type RunSummary, testDuration, walkSteps } from '../shared/loadtest';
import { recordChangeEvents } from '../telemetry/intake/changes';
import { type MetricSampleInput, writeMetrics } from '../telemetry/metrics/store';
import { bucketLower, bucketWidth, type HistJson } from './histogram';
import { normalizeConfig, normalizeNotify, type RunRow, type TestRow } from './model';
import type { TickPoint } from './stats';

// ---------------------------------------------------------------- metrics

/** Explicit-bucket form of a histogram for the metric store (bounds in ms). */
export function histogramBuckets(h: HistJson): { bounds: number[]; counts: number[] } {
  const k = h.k ?? 1000;
  const bounds: number[] = [];
  const counts: number[] = [];
  let index = 0;
  for (let i = 0; i + 1 < h.b.length; i += 2) {
    index += h.b[i]!;
    const c = h.b[i + 1]!;
    if (!c) continue;
    const lo = bucketLower(index) / k;
    const hi = (bucketLower(index) + bucketWidth(index)) / k;
    if (!bounds.length || bounds[bounds.length - 1]! < lo) {
      bounds.push(lo);
      counts.push(0);
    }
    bounds.push(hi);
    counts.push(c);
  }
  counts.push(0);
  return { bounds, counts };
}

export interface MetricContext {
  testId: string;
  testName: string;
  runId: string;
  service: string | null;
  /** Step key ("scenario/stepId") → names. Script tests name their steps as they run (TickPoint.sn, snapshots). */
  steps: Map<string, { name: string; scenario: string }>;
}

/** The scenario of a step key ("scenario/stepId"; step ids never contain "/"). */
const scenarioOfKey = (key: string) => key.slice(0, Math.max(0, key.lastIndexOf('/')));

/** Learns step names the config doesn't have (k6 script requests) from a tick or a snapshot. */
export function learnStepNames(mc: MetricContext, names: Iterable<[key: string, name: string]>): void {
  for (const [key, name] of names) if (!mc.steps.has(key)) mc.steps.set(key, { name, scenario: scenarioOfKey(key) });
}

export function metricContext(test: Pick<TestRow, 'id' | 'name' | 'apmService'>, run: Pick<RunRow, 'id' | 'config'>): MetricContext {
  const steps = new Map<string, { name: string; scenario: string }>();
  for (const s of normalizeConfig(run.config).scenarios) {
    for (const { step } of walkSteps(s.flow ?? [])) steps.set(`${s.name}/${step.id}`, { name: step.name, scenario: s.name });
  }
  return { testId: test.id, testName: test.name, runId: run.id, service: test.apmService, steps };
}

/** Samples for one location's seconds: VUs, iterations, data, checks and per-step requests and latency. */
export function tickSamples(mc: MetricContext, location: string, points: TickPoint[]): MetricSampleInput[] {
  const base: Record<string, string> = { test: mc.testName, test_id: mc.testId, run: mc.runId, location, ...(mc.service ? { service: mc.service } : {}) };
  const out: MetricSampleInput[] = [];
  const add = (name: string, kind: MetricSampleInput['kind'], timestamp: number, value: number, tags = base, extra: Partial<MetricSampleInput> = {}) =>
    out.push({ name, kind, timestamp, value, tags, ...extra });
  for (const p of points) {
    const at = p.at;
    if (p.sn) learnStepNames(mc, Object.entries(p.sn));
    add('loadtest.vus', 'gauge', at, p.vus);
    if (p.iters) add('loadtest.iterations', 'count', at, p.iters);
    if (p.dropped) add('loadtest.dropped_iterations', 'count', at, p.dropped);
    if (p.bin) add('loadtest.data_received', 'count', at, p.bin, base, { unit: 'byte' });
    if (p.bout) add('loadtest.data_sent', 'count', at, p.bout, base, { unit: 'byte' });
    if (p.cp) add('loadtest.checks', 'count', at, p.cp, { ...base, result: 'pass' });
    if (p.cf) add('loadtest.checks', 'count', at, p.cf, { ...base, result: 'fail' });
    for (const [key, [reqs, failed, sum, maxMs]] of Object.entries(p.st ?? {})) {
      if (!reqs) continue;
      const step = mc.steps.get(key);
      const tags = { ...base, step: step?.name ?? key, scenario: step?.scenario ?? scenarioOfKey(key) };
      add('loadtest.http.reqs', 'count', at, reqs, tags);
      add('loadtest.http.req_failed', 'count', at, failed, tags);
      const h = p.sh?.[key];
      add('loadtest.http.req_duration', 'distribution', at, sum / reqs, tags, {
        unit: 'millisecond',
        summary: { count: reqs, sum, min: h?.lo ?? sum / reqs, max: maxMs },
        ...(h && h.n ? { histogram: histogramBuckets(h) } : {}),
      });
    }
  }
  return out;
}

export async function writeTickMetrics(ctx: Ctx, mc: MetricContext, location: string, points: TickPoint[]): Promise<void> {
  if (!points.length) return;
  try {
    await writeMetrics(ctx, tickSamples(mc, location, points));
  } catch (err) {
    ctx.log.warn(`load test metrics for run ${mc.runId} failed: ${errorMessage(err)}`);
  }
}

// ---------------------------------------------------------------- verdicts and messages

export function verdictOf(run: Pick<RunRow, 'status' | 'result'>): string {
  if (run.result === 'passed') return 'passed';
  if (run.result === 'failed') return run.status === 'aborted' ? 'aborted' : run.status === 'error' ? 'errored' : 'failed';
  if (run.status === 'stopped') return 'stopped';
  if (run.status === 'error') return 'errored';
  return run.status;
}

const pct = (v: number | null | undefined) => (v === null || v === undefined ? '–' : `${(v * 100).toFixed(v < 0.001 && v > 0 ? 3 : 2)}%`);
const ms = (v: number | null | undefined) => (v === null || v === undefined ? '–' : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);

export function runHeadline(run: Pick<RunRow, 'rps' | 'p95' | 'failRate' | 'reqs' | 'durationSec'>): string {
  return [
    `${(run.reqs ?? 0).toLocaleString('en-US')} requests`,
    `${(run.rps ?? 0).toFixed(1)} req/s`,
    `p95 ${ms(run.p95)}`,
    `${pct(run.failRate)} failed`,
    run.durationSec ? formatDuration(run.durationSec) : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

async function serviceName(ctx: Ctx, test: Pick<TestRow, 'apmService' | 'serviceId'>): Promise<string | null> {
  if (test.apmService) return test.apmService;
  if (!test.serviceId) return null;
  const [s] = await ctx.db.select({ name: services.name }).from(services).where(eq(services.id, test.serviceId));
  return s?.name ?? null;
}

export async function recordRunStarted(ctx: Ctx, test: TestRow, run: RunRow): Promise<void> {
  try {
    const config = normalizeConfig(run.config);
    const plan = planTotals(config.scenarios);
    await recordChangeEvents(ctx, [
      {
        timestamp: run.createdAt.getTime(),
        kind: 'custom',
        title: `Load test started: ${test.name} #${run.number}`,
        text: [`${plan.vus} VUs`, plan.rps ? `up to ${Math.round(plan.rps)} req/s` : null, formatDuration(testDuration(config.scenarios)), `${run.trigger} run`, run.startedByName ? `by ${run.startedByName}` : null]
          .filter(Boolean)
          .join(' · '),
        service: await serviceName(ctx, test),
        version: run.version,
        tags: { test: test.name, test_id: test.id, run: run.id, trigger: run.trigger, phase: 'start' },
        source: 'loadtest',
        url: `/load-tests/runs/${run.id}`,
        author: run.startedByName,
        alertType: 'info',
        dedupKey: `loadtest:${run.id}:start`,
      },
    ]);
  } catch (err) {
    ctx.log.warn(`load test change event failed: ${errorMessage(err)}`);
  }
}

/** The previous finished run's verdict (for "notify on change"). */
async function previousVerdict(ctx: Ctx, run: RunRow): Promise<string | null> {
  const [prev] = await ctx.db
    .select({ status: loadTestRuns.status, result: loadTestRuns.result })
    .from(loadTestRuns)
    .where(and(eq(loadTestRuns.testId, run.testId), lt(loadTestRuns.number, run.number), notInArray(loadTestRuns.status, [...ACTIVE_RUN_STATUSES])))
    .orderBy(desc(loadTestRuns.number))
    .limit(1);
  return prev ? verdictOf(prev) : null;
}

function messageState(verdict: string): MessageState {
  if (verdict === 'passed') return 'up';
  if (verdict === 'stopped') return 'degraded';
  return 'down';
}

/** Change event, run metrics, channel notification and paging once a run has finished. */
export async function afterRunFinished(ctx: Ctx, test: TestRow | null, run: RunRow): Promise<void> {
  if (!test) return;
  const verdict = verdictOf(run);
  const summary = run.summary as RunSummary | null;
  const failing = (summary?.thresholds ?? []).filter((t) => !t.ok);
  const headline = runHeadline(run);
  const url = `/load-tests/runs/${run.id}`;
  const finishedAt = (run.finishedAt ?? new Date()).getTime();
  const service = await serviceName(ctx, test).catch(() => null);

  try {
    await recordChangeEvents(ctx, [
      {
        timestamp: finishedAt,
        kind: 'custom',
        title: `Load test ${verdict}: ${test.name} #${run.number}`,
        text: [headline, failing.length ? `failed: ${failing.map((t) => `${t.metric} ${t.condition}`).join(', ')}` : null, run.abortReason].filter(Boolean).join(' · '),
        service,
        version: run.version,
        tags: { test: test.name, test_id: test.id, run: run.id, trigger: run.trigger, phase: 'finish', result: run.result ?? run.status },
        source: 'loadtest',
        url,
        author: run.startedByName,
        alertType: verdict === 'passed' ? 'success' : verdict === 'stopped' ? 'warning' : 'error',
        dedupKey: `loadtest:${run.id}:finish`,
      },
    ]);
  } catch (err) {
    ctx.log.warn(`load test change event failed: ${errorMessage(err)}`);
  }

  if (run.result && finishedAt > Date.now() - 50 * 60_000) {
    const tags = { test: test.name, test_id: test.id, run: run.id, trigger: run.trigger, ...(test.apmService ? { service: test.apmService } : {}) };
    const samples: MetricSampleInput[] = [{ name: 'loadtest.run.passed', kind: 'gauge', timestamp: finishedAt, value: run.result === 'passed' ? 1 : 0, tags }];
    if (run.p95 !== null) samples.push({ name: 'loadtest.run.p95', kind: 'gauge', timestamp: finishedAt, value: run.p95, tags, unit: 'millisecond' });
    if (run.rps !== null) samples.push({ name: 'loadtest.run.rps', kind: 'gauge', timestamp: finishedAt, value: run.rps, tags });
    if (run.failRate !== null) samples.push({ name: 'loadtest.run.fail_rate', kind: 'gauge', timestamp: finishedAt, value: run.failRate, tags });
    await writeMetrics(ctx, samples).catch((err) => ctx.log.warn(`load test run metrics failed: ${errorMessage(err)}`));
  }

  const notify = normalizeNotify(test.notify);
  const failed = run.result === 'failed';
  if (notify.channelIds.length && notify.on !== 'never') {
    let send = notify.on === 'always';
    if (notify.on === 'failure') send = failed || run.status === 'error';
    if (notify.on === 'change') {
      const prev = await previousVerdict(ctx, run).catch(() => null);
      send = prev === null ? failed : prev !== verdict && verdict !== 'stopped';
    }
    if (send) {
      const fields = [
        { name: 'Requests', value: (run.reqs ?? 0).toLocaleString('en-US') },
        { name: 'Throughput', value: `${(run.rps ?? 0).toFixed(1)} req/s` },
        { name: 'p95', value: ms(run.p95) },
        { name: 'Failed requests', value: pct(run.failRate) },
        ...(summary?.thresholds.length ? [{ name: 'Thresholds', value: `${summary.thresholds.length - failing.length} of ${summary.thresholds.length} passed` }] : []),
        ...(run.version || run.commit ? [{ name: 'Version', value: [run.version, run.commit?.slice(0, 12)].filter(Boolean).join(' @ ') }] : []),
        { name: 'Trigger', value: run.startedByName ? `${run.trigger} (${run.startedByName})` : run.trigger },
      ];
      const text = [headline, ...failing.map((t) => `✗ ${t.metric} ${t.condition} (observed ${formatThresholdValue(t.metric, t.condition, t.observed)})`), run.abortReason ? `Stopped early: ${run.abortReason}` : null, run.error]
        .filter(Boolean)
        .join('\n');
      const msg = noticeMessage(ctx, {
        title: `Load test ${verdict}: ${test.name} #${run.number}`,
        text,
        url,
        state: messageState(verdict),
        severity: verdict === 'passed' || verdict === 'stopped' ? 'info' : 'warning',
        fields,
        data: { testId: test.id, runId: run.id, result: run.result, status: run.status },
        dedupKey: `loadtest:${test.id}`,
      });
      await notifyChannels(ctx, notify.channelIds, msg).catch((err) => ctx.log.warn(`load test notification failed: ${errorMessage(err)}`));
    }
  }

  if (notify.page && run.trigger === 'schedule' && test.serviceId) {
    const dedupKey = `loadtest:${test.id}`;
    try {
      if (failed && (run.status === 'completed' || run.status === 'aborted')) {
        await createAlert(
          ctx,
          {
            serviceId: test.serviceId,
            summary: `Scheduled load test "${test.name}" failed`,
            details: [
              `Run #${run.number}: ${headline}`,
              ...failing.map((t) => `Threshold failed: ${t.metric} ${t.condition} (observed ${formatThresholdValue(t.metric, t.condition, t.observed)})`),
              run.abortReason ? `Stopped early: ${run.abortReason}` : '',
              `${ctx.config.baseUrl.replace(/\/$/, '')}${url}`,
            ]
              .filter(Boolean)
              .join('\n'),
            severity: 'high',
            source: 'loadtest',
            dedupKey,
            meta: { testId: test.id, runId: run.id, url },
          },
          { via: 'loadtest', name: 'Load testing' },
        );
      } else if (run.result === 'passed') {
        await resolveServiceAlerts(ctx, test.serviceId, dedupKey, `Load test run #${run.number} passed`);
      }
    } catch (err) {
      ctx.log.warn(`load test paging failed: ${errorMessage(err)}`);
    }
  }
}

