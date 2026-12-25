// CI outputs of a run: JUnit XML (one test case per threshold, so pipelines show which one broke)
// and a JSON summary whose `metrics` block matches k6's --summary-export layout.
import type { RunDetail, RunSummary, TrendStats } from '../shared/loadtest';
import { formatMs, formatThresholdValue, TIMING_LABELS, TIMING_PARTS } from '../shared/loadtest';

const esc = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // XML 1.0 forbids most control characters even when escaped.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

const secs = (n: number | null | undefined) => (Math.max(0, n ?? 0)).toFixed(3);

export function junitXml(run: RunDetail, runUrl: string): string {
  const s = run.summary;
  const cases: string[] = [];
  let failures = 0;
  let errors = 0;
  const suite = `${run.testName} #${run.number}`;
  for (const t of s?.thresholds ?? run.live?.thresholds ?? []) {
    const name = `${t.metric} ${t.condition}`;
    const observed = formatThresholdValue(t.metric, t.condition, t.observed);
    let body = '';
    if (t.error && t.ok) body = `<skipped message="${esc(t.error)}"/>`;
    else if (t.error) {
      errors++;
      body = `<error message="${esc(t.error)}" type="threshold"/>`;
    } else if (!t.ok) {
      failures++;
      body = `<failure message="${esc(`observed ${observed}${t.aborted ? ' (stopped the run)' : ''}`)}" type="threshold">${esc(`${name}\nobserved: ${observed}`)}</failure>`;
    }
    cases.push(`    <testcase classname="${esc(`${run.testName}.thresholds`)}" name="${esc(name)}" time="0">${body}${body ? '' : `<system-out>${esc(`observed: ${observed}`)}</system-out>`}</testcase>`);
  }
  // The run itself: errors when it could not complete (lost location, aborted, stopped).
  let runBody = '';
  if (run.status === 'error' || run.status === 'aborted') {
    errors++;
    runBody = `<error message="${esc(run.error ?? run.abortReason ?? `The run ${run.status === 'error' ? 'failed' : 'was aborted'}`)}" type="${run.status}"/>`;
  } else if (run.status === 'stopped') {
    runBody = `<skipped message="${esc(run.abortReason ?? 'Stopped before the end')}"/>`;
  } else if (run.status === 'queued' || run.status === 'running') {
    runBody = `<skipped message="The run is still ${run.status}"/>`;
  }
  const out = s ? `requests: ${s.reqs}  rate: ${s.rps.toFixed(2)}/s  failed: ${(s.failRate * 100).toFixed(2)}%  p95: ${formatMs(s.timings.duration.p95)}  p99: ${formatMs(s.timings.duration.p99)}  VUs: ${s.vusMax}` : '';
  cases.unshift(
    `    <testcase classname="${esc(run.testName)}" name="run completed" time="${secs(run.durationSec)}">${runBody}${out ? `<system-out>${esc(out)}</system-out>` : ''}</testcase>`,
  );
  if (run.breakpoint) {
    const bp = run.breakpoint;
    cases.push(
      `    <testcase classname="${esc(run.testName)}" name="breaking point" time="0"><system-out>${esc(
        `max sustainable: ${bp.maxSustainableRps ?? '–'} req/s; broke at ${bp.brokeAtRps ?? '–'} iterations/s${bp.brokenBy ? ` (${bp.brokenBy})` : ''}`,
      )}</system-out></testcase>`,
    );
  }
  const props = [
    ['run_id', run.id],
    ['run_url', runUrl],
    ['status', run.status],
    ['result', run.result ?? ''],
    ['version', run.version ?? ''],
    ['commit', run.commit ?? ''],
    ['trigger', run.trigger],
  ]
    .filter(([, v]) => v)
    .map(([k, v]) => `      <property name="${esc(k!)}" value="${esc(v!)}"/>`)
    .join('\n');
  const tests = cases.length;
  const ts = run.startedAt ?? run.createdAt;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="Opsvorn load test" tests="${tests}" failures="${failures}" errors="${errors}" time="${secs(run.durationSec)}">`,
    `  <testsuite name="${esc(suite)}" tests="${tests}" failures="${failures}" errors="${errors}" skipped="0" time="${secs(run.durationSec)}" timestamp="${esc(ts.replace(/\.\d+Z$/, 'Z'))}">`,
    '    <properties>',
    props,
    '    </properties>',
    ...cases,
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}

const trend = (t: TrendStats) => ({ avg: t.avg ?? 0, min: t.min ?? 0, med: t.med ?? 0, max: t.max ?? 0, 'p(90)': t.p90 ?? 0, 'p(95)': t.p95 ?? 0, 'p(99)': t.p99 ?? 0 });

/** k6 --summary-export style metrics, plus Opsvorn's verdict and run identity. */
export function summaryJson(run: RunDetail, runUrl: string): Record<string, unknown> {
  const s: RunSummary | null = run.summary;
  const metrics: Record<string, unknown> = {};
  if (s) {
    for (const part of TIMING_PARTS) metrics[TIMING_LABELS[part].metric] = trend(s.timings[part]);
    metrics.http_reqs = { count: s.reqs, rate: s.rps };
    metrics.http_req_failed = { passes: s.failed, fails: s.reqs - s.failed, value: s.failRate };
    metrics.iterations = { count: s.iterations, rate: s.iterationRate };
    metrics.iteration_duration = trend(s.iterationDuration);
    metrics.dropped_iterations = { count: s.dropped };
    metrics.vus_max = { value: s.vusMax };
    metrics.data_received = { count: s.dataReceived, rate: s.durationSec ? s.dataReceived / s.durationSec : 0 };
    metrics.data_sent = { count: s.dataSent, rate: s.durationSec ? s.dataSent / s.durationSec : 0 };
    metrics.checks = { passes: s.checks.passes, fails: s.checks.fails, value: s.checks.rate ?? 0 };
    for (const th of s.thresholds) {
      const m = (metrics[th.metric] ??= {}) as Record<string, unknown>;
      const ths = (m.thresholds ??= {}) as Record<string, boolean>;
      // k6 reports `true` for a threshold that failed.
      ths[th.condition] = !th.ok;
    }
  }
  return {
    opsvorn: {
      run: run.id,
      url: runUrl,
      test: run.testName,
      number: run.number,
      status: run.status,
      result: run.result,
      ok: run.ok,
      version: run.version,
      commit: run.commit,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      abortReason: run.abortReason,
      error: run.error,
      thresholds: s?.thresholds ?? run.live?.thresholds ?? [],
      breakpoint: run.breakpoint,
    },
    metrics,
    state: { testRunDurationMs: Math.round((run.durationSec ?? 0) * 1000) },
  };
}
