import { clsx } from 'clsx';
import {
  Activity,
  ArrowLeftRight,
  CircleCheck,
  CircleX,
  Download,
  EllipsisVertical,
  Flag,
  Gauge,
  MessageSquare,
  Mountain,
  Octagon,
  Play,
  Square,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { breakpointSteps, formatDuration, parseThreshold, type ApmOverlay, type BreakpointOptions, type RunDetail, type RunPoint } from '@shared/loadtest';
import { ErrorState, LoadingState, PageHeader, RelativeTime, Stat } from '../../components/data';
import { Input, SegmentedControl } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { isActive, loadApi, paths, useComparison, useRun, useRunApm, useRunSeries, type StartRunInput } from './api';
import { ChartCard, plannedSeries, resampleAt, snapToGrid, XYChart, type XYBand, type XYSeries } from './charts';
import { BreakpointCard, LogsCard, RunResults, ThresholdList } from './RunResults';
import { APM_COLOR, ERROR_COLOR, fmtClock, fmtCount, formatDelta, fmtIt, fmtMs, fmtMsTick, fmtPctTick, fmtRate, fmtRps, LATENCY_COLORS, ProgressBar, RPS_COLOR, RunBadge, VUS_COLOR } from './util';

/** /load-tests/runs/:runId: live progress while it runs, the full report once it's done. */
export default function RunView() {
  const { runId } = useParams();
  const run = useRun(runId);
  useDocumentTitle(run.data ? `#${run.data.number} · ${run.data.testName}` : 'Load test run');
  if (run.isLoading) return <LoadingState />;
  if (run.error || !run.data) return <ErrorState error={run.error ?? new Error('Run not found')} onRetry={() => void run.refetch()} />;
  return <RunPage run={run.data} />;
}

function download(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.append(a);
  a.click();
  a.remove();
}

function RunPage({ run }: { run: RunDetail }) {
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const active = isActive(run.status);
  const [location, setLocation] = useState<string>('');
  const series = useRunSeries(run.id, active, location || null);
  const points = series.data?.points ?? [];
  const apm = useRunApm(run.id, Boolean(run.apmService), active);
  const finished = !active && Boolean(run.summary);
  const comparable = finished && run.mode === 'test' && Boolean((run.baseline && !run.isBaseline) || run.previous);

  const stop = useAction(() => loadApi.stop(run.id), { invalidate: ['load-test-run', 'load-test', 'load-test-runs'], success: 'Stopping: VUs finish their current iteration first' });
  const again = useAction(
    () => {
      const { breakpoint, ...rest } = run.overrides as StartRunInput & { breakpoint?: BreakpointOptions };
      return loadApi.start(run.testId, run.mode === 'breakpoint' && breakpoint ? { ...rest, mode: 'breakpoint', breakpoint } : rest);
    },
    { invalidate: ['load-test', 'load-tests', 'load-test-runs'], onSuccess: (r) => navigate(paths.run(r.id)) },
  );
  const baseline = useAction((on: boolean) => loadApi.patchRun(run.id, { baseline: on }), {
    invalidate: ['load-test-run', 'load-test'],
    success: (_, on) => (on ? `Run #${run.number} is now the baseline` : 'Baseline cleared'),
  });
  const remove = useAction(() => loadApi.deleteRun(run.id), { invalidate: ['load-test', 'load-tests', 'load-test-runs'], success: 'Run deleted', onSuccess: () => navigate(paths.test(run.testId)) });

  const startedBy = run.trigger === 'schedule' ? 'Scheduled' : run.trigger === 'api' ? `API${run.startedByName ? ` (${run.startedByName})` : ''}` : (run.startedByName ?? 'Manual');

  return (
    <>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <span>
              {run.testName} <span className="text-zinc-500">#{run.number}</span>
            </span>
            <RunBadge run={run} />
            {run.isBaseline && (
              <Badge tone="violet" icon={<Flag />}>
                Baseline
              </Badge>
            )}
            {run.mode === 'breakpoint' && <Badge tone="amber">Breaking-point search</Badge>}
          </span>
        }
        icon={<Gauge />}
        back={{ to: paths.test(run.testId), label: run.testName }}
        meta={
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
            <span>
              {startedBy} · <RelativeTime value={run.startedAt ?? run.createdAt} />
            </span>
            {run.durationSec !== null && !active && <span>{formatDuration(run.durationSec)} of load</span>}
            {run.version && <span className="font-mono text-zinc-400">{run.version}</span>}
            {run.commit && <span className="font-mono text-zinc-400">{run.commit.slice(0, 10)}</span>}
            {run.locations.length > 0 && <span>{run.locations.join(', ')}</span>}
            {run.note && (
              <span className="inline-flex items-center gap-1 text-zinc-300">
                <MessageSquare className="size-3" />
                {run.note}
              </span>
            )}
          </div>
        }
        actions={
          <>
            <ButtonLink to={run.tracesUrl} variant="secondary" icon={<Activity />}>
              View traces
            </ButtonLink>
            {comparable && (
              <ButtonLink to={paths.compare(run.id)} variant="secondary" icon={<ArrowLeftRight />}>
                Compare
              </ButtonLink>
            )}
            {active && canEdit && (
              <Button variant="danger" icon={<Square />} onClick={() => stop.mutate()} loading={stop.isPending} disabled={Boolean(run.live?.stopping)}>
                {run.live?.stopping ? 'Stopping…' : 'Stop'}
              </Button>
            )}
            {!active && canEdit && (
              <Button variant="primary" icon={<Play />} onClick={() => again.mutate()} loading={again.isPending}>
                Run again
              </Button>
            )}
            <Menu
              width="w-56"
              trigger={({ toggle }) => (
                <IconButton label="Run actions" onClick={toggle}>
                  <EllipsisVertical />
                </IconButton>
              )}
              items={[
                ...(canEdit && finished && run.mode === 'test'
                  ? [
                      run.isBaseline
                        ? { label: 'Clear baseline', icon: <Flag />, onClick: () => baseline.mutate(false) }
                        : { label: 'Set as baseline', icon: <Flag />, onClick: () => baseline.mutate(true), hint: 'Later runs are compared with this one' },
                    ]
                  : []),
                { label: 'Download JUnit XML', icon: <Download />, onClick: () => download(`/api/v1/load-tests/runs/${run.id}/junit.xml`), disabled: !finished },
                { label: 'Download summary JSON', icon: <Download />, onClick: () => download(`/api/v1/load-tests/runs/${run.id}/summary.json`), disabled: !finished },
                ...(canEdit
                  ? [
                      'divider' as const,
                      {
                        label: 'Delete run',
                        icon: <Trash2 />,
                        danger: true,
                        disabled: active,
                        hint: active ? 'Stop it first' : undefined,
                        onClick: async () => {
                          const ok = await confirmDialog({ title: `Delete run #${run.number}?`, message: 'Its results and per-second series are deleted.', confirmLabel: 'Delete run', danger: true });
                          if (ok) remove.mutate();
                        },
                      },
                    ]
                  : []),
              ]}
            />
          </>
        }
      />

      {active ? <LiveBanner run={run} /> : <VerdictBanner run={run} />}
      <Tiles run={run} points={points} />
      {comparable && <BaselineStrip run={run} />}

      {(active || points.length > 0 || series.isLoading) && (
        <>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-[15px] font-semibold text-zinc-50">{active ? 'Live' : 'Over time'}</h2>
            <div className="flex items-center gap-3">
              {run.apmService && (
                <span className="inline-flex items-center gap-1.5 text-xs text-zinc-500" title={apm.data?.warnings.join('\n') || undefined}>
                  <span className="h-0.5 w-3 rounded" style={{ background: `repeating-linear-gradient(90deg, ${APM_COLOR} 0 4px, transparent 4px 6px)` }} />
                  <span className="font-mono text-zinc-400">{run.apmService}</span> as its APM traces saw it
                </span>
              )}
              {run.locations.length > 1 && (
                <SegmentedControl<string>
                  size="sm"
                  value={location}
                  onChange={setLocation}
                  options={[{ value: '', label: 'All locations' }, ...run.locations.map((l) => ({ value: l, label: l }))]}
                />
              )}
            </div>
          </div>
          <RunCharts run={run} points={points} apm={location ? undefined : apm.data} />
        </>
      )}

      {active && (run.config.thresholds.length > 0 || Object.keys(run.live?.locations ?? {}).length > 0) && (
        <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-2">
          {run.config.thresholds.length > 0 && <ThresholdList results={run.live?.thresholds ?? []} specs={run.config.thresholds} live />}
          {Object.keys(run.live?.locations ?? {}).length > 0 && <LiveLocations run={run} />}
        </div>
      )}

      {run.mode === 'breakpoint' && run.breakpoint && <BreakpointCard result={run.breakpoint} />}
      {run.summary && !active && <RunResults run={run} summary={run.summary} />}
      {canEdit && !active && <NoteCard run={run} />}
      {run.logs.length > 0 && <LogsCard run={run} />}
    </>
  );
}

// ---------------------------------------------------------------- banners and tiles

function LiveBanner({ run }: { run: RunDetail }) {
  const live = run.live;
  const elapsed = live?.elapsed ?? 0;
  const planned = live?.planned ?? run.plannedSec;
  const stopping = live?.stopping;
  return (
    <Card className={clsx('mb-5 p-4', stopping ? 'border-amber-500/30 bg-amber-500/[0.04]' : 'border-sky-500/30 bg-sky-500/[0.04]')}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="relative flex size-2.5">
          <span className={clsx('absolute inline-flex size-full animate-ping rounded-full opacity-60', stopping ? 'bg-amber-400' : 'bg-sky-400')} />
          <span className={clsx('relative inline-flex size-2.5 rounded-full', stopping ? 'bg-amber-400' : 'bg-sky-400')} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-zinc-100">
            {run.status === 'queued' ? 'Waiting for a runner…' : stopping ? `Stopping: ${stopping.reason}` : (live?.stage ?? 'Running')}
          </div>
          <div className="mt-0.5 text-xs text-zinc-500">
            {run.status === 'queued'
              ? 'The run starts as soon as a location picks it up.'
              : stopping
                ? 'Virtual users finish their current iteration (graceful stop), then the results are summarised.'
                : 'Charts update every second. Thresholds are evaluated continuously; abort-on-fail thresholds stop the run early.'}
          </div>
        </div>
        <div className="tabular text-right text-sm text-zinc-200">
          {fmtClock(elapsed)} <span className="text-zinc-500">/ {fmtClock(planned)}</span>
        </div>
      </div>
      <ProgressBar className="mt-3" value={elapsed} max={planned} tone={stopping ? 'amber' : 'sky'} />
    </Card>
  );
}

function VerdictBanner({ run }: { run: RunDetail }) {
  const thresholds = run.summary?.thresholds ?? [];
  const failed = thresholds.filter((t) => !t.ok);
  let tone: 'emerald' | 'rose' | 'amber' | 'neutral' = 'neutral';
  let icon: ReactNode = <CircleCheck />;
  let title = 'Finished';
  let detail: ReactNode = thresholds.length ? null : 'This test has no thresholds, so runs get no pass/fail verdict. Add some in the editor (for example p(95)<500 on request duration).';
  const bp = run.mode === 'breakpoint' ? run.breakpoint : null;
  if (run.status === 'error') {
    tone = 'rose';
    icon = <TriangleAlert />;
    title = 'The run failed to complete';
    detail = run.error ?? run.abortReason;
  } else if (bp && bp.steps.length) {
    // A breaking-point search has no pass/fail verdict: its answer is where the service broke.
    const held = [...bp.steps].reverse().find((s) => s.ok);
    icon = <Mountain />;
    if (bp.brokeAtRps !== null) {
      tone = 'amber';
      title = `Breaking point: ${fmtIt(bp.brokeAtRps)}`;
      detail = (
        <>
          {held ? `Every threshold held up to ${fmtIt(held.targetRps)} (${fmtRps(bp.maxSustainableRps ?? held.rps)} requests/s). ` : 'It broke at the first step. '}
          At {fmtIt(bp.brokeAtRps)}: <span className="font-mono">{bp.brokenBy ?? 'a threshold failed'}</span>.
        </>
      );
    } else {
      tone = 'emerald';
      title = `No breaking point up to ${fmtIt(bp.steps[bp.steps.length - 1]!.targetRps)}`;
      detail = `Every threshold held at every step${bp.maxSustainableRps !== null ? `, up to ${fmtRps(bp.maxSustainableRps)} requests/s` : ''}. Raise the ceiling to keep climbing.`;
    }
  } else if (run.result === 'failed') {
    tone = 'rose';
    icon = <CircleX />;
    title = `${failed.length} of ${thresholds.length} threshold${thresholds.length === 1 ? '' : 's'} failed`;
    detail = (
      <>
        {failed.slice(0, 3).map((t, i) => (
          <span key={i} className="mr-3 inline-block font-mono">
            {t.metric} {t.condition}
          </span>
        ))}
        {run.abortReason && <span className="block">{run.abortReason}</span>}
      </>
    );
  } else if (run.status === 'stopped' || run.status === 'aborted') {
    tone = 'amber';
    icon = <Octagon />;
    title = run.status === 'stopped' ? 'Stopped early' : 'Aborted';
    detail = run.abortReason ?? (thresholds.length ? `${thresholds.length - failed.length} of ${thresholds.length} thresholds held until then.` : null);
  } else if (run.result === 'passed') {
    tone = 'emerald';
    title = `Passed: all ${thresholds.length} threshold${thresholds.length === 1 ? '' : 's'} held`;
  }
  const styles = {
    emerald: 'border-emerald-500/30 bg-emerald-500/[0.05] text-emerald-300',
    rose: 'border-rose-500/30 bg-rose-500/[0.05] text-rose-300',
    amber: 'border-amber-500/30 bg-amber-500/[0.05] text-amber-300',
    neutral: 'border-zinc-800 bg-zinc-900/60 text-zinc-300',
  }[tone];
  return (
    <div className={clsx('mb-5 flex items-start gap-3 rounded-xl border px-4 py-3', styles)} data-testid="run-verdict">
      <span className="mt-0.5 [&_svg]:size-[18px]">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold text-zinc-50">{title}</div>
        {detail && <div className="mt-0.5 text-xs leading-relaxed text-zinc-400">{detail}</div>}
      </div>
      {run.finishedAt && (
        <span className="shrink-0 text-xs text-zinc-500">
          finished <RelativeTime value={run.finishedAt} />
        </span>
      )}
    </div>
  );
}

function Tiles({ run, points }: { run: RunDetail; points: RunPoint[] }) {
  const s = run.summary;
  const live = run.live;
  if (!isActive(run.status) && !s) return null;
  if (isActive(run.status) || !s) {
    const reqs = live ? Object.values(live.locations).reduce((n, l) => n + (l.reqs ?? 0), 0) : 0;
    const total = reqs || points.reduce((n, p) => n + p.reqs, 0);
    return (
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Stat label="Virtual users" value={fmtCount(live?.vus ?? 0)} />
        <Stat label="Requests/s" value={fmtRps(live?.rps ?? 0)} sub="last second" />
        <Stat label="p95 latency" value={fmtMs(live?.p95)} sub="last second" />
        <Stat label="Error rate" value={fmtRate(live?.failRate ?? 0)} tone={(live?.failRate ?? 0) > 0.01 ? 'rose' : 'neutral'} />
        <Stat label="Requests" value={fmtCount(total)} sub="so far" />
      </div>
    );
  }
  return (
    <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      <Stat label="Requests" value={fmtCount(s.reqs)} sub={`${fmtRps(s.rps)} average`} />
      <Stat label="p95 latency" value={fmtMs(s.timings.duration.p95)} sub={`p99 ${fmtMs(s.timings.duration.p99)} · avg ${fmtMs(s.timings.duration.avg)}`} />
      <Stat label="Error rate" value={fmtRate(s.failRate)} tone={s.failRate > 0.01 ? 'rose' : 'neutral'} sub={`${fmtCount(s.failed)} failed`} />
      <Stat
        label="Checks"
        value={s.checks.rate === null ? '—' : fmtRate(s.checks.rate)}
        tone={s.checks.rate !== null && s.checks.rate < 0.99 ? 'amber' : 'neutral'}
        sub={`${fmtCount(s.checks.passes)} passed · ${fmtCount(s.checks.fails)} failed`}
      />
      <Stat label="Iterations" value={fmtCount(s.iterations)} sub={s.dropped ? `${fmtCount(s.dropped)} dropped` : `${s.iterationRate.toFixed(1)}/s`} tone={s.dropped ? 'amber' : 'neutral'} />
      <Stat label="Peak VUs" value={fmtCount(s.vusMax)} sub={`${formatBytes(s.dataReceived)} in · ${formatBytes(s.dataSent)} out`} />
    </div>
  );
}

/** One line against the baseline (or the previous run), linking to the full comparison. */
function BaselineStrip({ run }: { run: RunDetail }) {
  const cmp = useComparison(run.id, null);
  if (!cmp.data) return null;
  const { deltas, baseline, regressions } = cmp.data;
  const pick = deltas.filter((d) => ['p95', 'rps', 'failRate', 'checks'].includes(d.key));
  return (
    <Link
      to={paths.compare(run.id)}
      className={clsx(
        'mb-5 flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl border px-4 py-2.5 text-xs transition-colors hover:border-zinc-700',
        regressions ? 'border-rose-500/25 bg-rose-500/[0.04]' : 'border-zinc-800 bg-zinc-900/50',
      )}
    >
      <span className="font-medium text-zinc-200">
        vs {run.baseline && baseline.id === run.baseline.id ? 'baseline' : 'previous run'} #{baseline.number}
      </span>
      {pick.map((d) => (
        <span key={d.key} className="tabular text-zinc-500">
          {d.label}{' '}
          <span className={clsx('font-medium', d.regression ? 'text-rose-300' : d.improvement ? 'text-emerald-300' : 'text-zinc-300')}>{formatDelta(d)}</span>
        </span>
      ))}
      <span className={clsx('ml-auto font-medium', regressions ? 'text-rose-300' : 'text-emerald-300')}>
        {regressions ? `${regressions} regression${regressions === 1 ? '' : 's'}` : 'No regressions'} →
      </span>
    </Link>
  );
}

// ---------------------------------------------------------------- charts

/** Threshold lines for the latency and error charts (untagged duration percentiles and error rate). */
function chartLimits(run: RunDetail) {
  const lat: Array<{ value: number; label: string; color: string }> = [];
  let errors: number | null = null;
  for (const t of run.config.thresholds) {
    try {
      const p = parseThreshold(t);
      if (Object.keys(p.tags).length) continue;
      if (p.metric === 'http_req_duration' && p.agg === 'p' && (p.p === 95 || p.p === 99 || p.p === 90))
        lat.push({ value: p.value, label: `p${p.p} < ${fmtMs(p.value)}`, color: LATENCY_COLORS[`p${p.p}` as 'p95'] });
      if (p.metric === 'http_req_failed' && p.agg === 'rate') errors = p.value * 100;
    } catch {
      // Unparseable thresholds aren't drawn.
    }
  }
  return { lat, errors };
}

export function RunCharts({ run, points, apm, height = 210 }: { run: RunDetail; points: RunPoint[]; apm?: ApmOverlay; height?: number }) {
  const active = isActive(run.status);
  const start = points.length ? points[0]!.t - points[0]!.el * 1000 : new Date(run.startedAt ?? run.createdAt).getTime();
  const lastEl = points.length ? points[points.length - 1]!.el : 0;
  const domainEnd = Math.max(10, active ? Math.max(run.live?.planned ?? run.plannedSec, lastEl) : lastEl);
  const planned = useMemo(() => plannedSeries(run.config.scenarios), [run.config.scenarios]);
  const grid = useMemo(() => points.map((p) => p.el), [points]);
  // The plan on the same rows as the measured series (so neither line is split), then the rest of it.
  const plan = useMemo(() => {
    const at = (line: Array<[number, number]> | null) => {
      if (!line) return null;
      const last = grid.length ? grid[grid.length - 1]! : -1;
      return [...resampleAt(line, grid.filter((x) => x <= planned.duration)), ...line.filter(([x]) => x > last)];
    };
    return { vus: at(planned.vus), rps: at(planned.rps) };
  }, [planned, grid]);
  const apmPoints = useMemo(
    () =>
      snapToGrid(
        (apm?.points ?? []).map((p): [number, ApmOverlay['points'][number]] => [Math.round((p.t - start) / 1000), p]).filter(([x]) => x >= -5 && x <= domainEnd + 5),
        grid,
      ),
    [apm, start, domainEnd, grid],
  );
  const limits = chartLimits(run);
  const bp = (run.overrides as { breakpoint?: BreakpointOptions }).breakpoint;
  const bands: XYBand[] | undefined =
    run.mode === 'breakpoint' && bp
      ? breakpointSteps(bp).map((s, i) => ({ from: s.from, to: s.to, color: i % 2 ? '#a1a1aa' : '#fbbf24', label: `${+s.target.toFixed(2)} it/s` }))
      : undefined;
  const stopAt = run.live?.stopping?.at ? Math.round((run.live.stopping.at - start) / 1000) : null;
  const markers = stopAt !== null && stopAt > 0 ? [{ x: stopAt, label: 'stop', color: '#f59e0b' }] : undefined;

  const pts = (pick: (p: RunPoint) => number | null) => points.map((p): [number, number | null] => [p.el, pick(p)]);
  const throughput: XYSeries[] = [
    { key: 'rps', label: 'Requests/s', color: RPS_COLOR, points: pts((p) => p.reqs), type: 'area' },
    { key: 'vus', label: 'VUs', color: VUS_COLOR, points: pts((p) => p.vus), type: 'step', axis: 'right' },
    ...(plan.rps ? [{ key: 'plan-rps', label: 'Planned requests/s', color: 'var(--color-emerald-300)', points: plan.rps, dashed: true, sparse: true }] : []),
    ...(plan.vus ? [{ key: 'plan-vus', label: 'Planned VUs', color: 'var(--color-indigo-300)', points: plan.vus, dashed: true, sparse: true, axis: 'right' as const }] : []),
    ...(apmPoints.length ? [{ key: 'apm', label: 'Server requests/s', color: APM_COLOR, points: apmPoints.map(([x, p]): [number, number | null] => [x, p.rps]), dashed: true, sparse: true }] : []),
  ];
  const latency: XYSeries[] = [
    { key: 'p50', label: 'p50', color: LATENCY_COLORS.p50, points: pts((p) => p.p50) },
    { key: 'p95', label: 'p95', color: LATENCY_COLORS.p95, points: pts((p) => p.p95) },
    { key: 'p99', label: 'p99', color: LATENCY_COLORS.p99, points: pts((p) => p.p99) },
    ...(apmPoints.length ? [{ key: 'apm', label: 'Server p95', color: APM_COLOR, points: apmPoints.map(([x, p]): [number, number | null] => [x, p.p95]), dashed: true, sparse: true }] : []),
  ];
  const errors: XYSeries[] = [
    { key: 'err', label: 'Error rate', color: ERROR_COLOR, points: pts((p) => (p.reqs ? (p.failed / p.reqs) * 100 : null)), type: 'area' },
    { key: 'failed', label: 'Failed/s', color: '#fb923c', points: pts((p) => p.failed), axis: 'right', dashed: true },
    ...(apmPoints.length ? [{ key: 'apm', label: 'Server error rate', color: APM_COLOR, points: apmPoints.map(([x, p]): [number, number | null] => [x, p.errorRate]), dashed: true, sparse: true }] : []),
  ];
  const common = { height, xDomain: [0, domainEnd] as [number, number], syncId: `run-${run.id}`, bands, markers, emptyLabel: active ? 'Waiting for the first second of load…' : 'No samples recorded' };
  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 2xl:grid-cols-3">
      <ChartCard title="Throughput" sub="Requests per second and active virtual users">
        <XYChart {...common} series={throughput} yFormat={(v) => `${+v.toFixed(v < 10 ? 1 : 0)}/s`} rightFormat={(v) => `${+v.toFixed(1)}`} />
      </ChartCard>
      <ChartCard title="Response time" sub="Percentiles per second">
        <XYChart {...common} series={latency} yFormat={fmtMsTick} thresholds={limits.lat} />
      </ChartCard>
      <ChartCard title="Errors" sub="Failed requests (status ≥ 400, timeouts, connection errors)" className="lg:col-span-2 2xl:col-span-1">
        <XYChart
          {...common}
          series={errors}
          yFormat={fmtPctTick}
          rightFormat={(v) => `${+v.toFixed(v < 10 ? 2 : 0)}/s`}
          thresholds={limits.errors !== null ? [{ value: limits.errors, label: `limit ${+limits.errors.toFixed(2)}%` }] : undefined}
        />
      </ChartCard>
    </div>
  );
}

// ---------------------------------------------------------------- live locations and notes

function LiveLocations({ run }: { run: RunDetail }) {
  const rows = Object.entries(run.live?.locations ?? {});
  return (
    <Card className="p-4">
      <div className="mb-3 text-[13px] font-medium text-zinc-200">Locations</div>
      <div className="flex flex-col gap-3">
        {rows.map(([id, l]) => (
          <div key={id}>
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="font-medium text-zinc-200">{id}</span>
              <span className="tabular text-zinc-400">
                {l.status} · {fmtCount(l.vus)} VUs · {fmtRps(l.rps ?? 0)} · p95 {fmtMs(l.p95)}
                {l.failed ? <span className="text-rose-300"> · {fmtCount(l.failed)} failed</span> : null}
              </span>
            </div>
            {l.error && <div className="mt-1 text-xs text-rose-300">{l.error}</div>}
            <ProgressBar className="mt-1.5" value={l.elapsed} max={run.live?.planned ?? run.plannedSec} tone={l.error ? 'rose' : 'sky'} />
          </div>
        ))}
      </div>
    </Card>
  );
}

function NoteCard({ run }: { run: RunDetail }) {
  const [note, setNote] = useState(run.note ?? '');
  const save = useAction((value: string) => loadApi.patchRun(run.id, { note: value || null }), { invalidate: ['load-test-run', 'load-test'], success: 'Note saved' });
  const dirty = note.trim() !== (run.note ?? '');
  return (
    <Card className="mt-5 flex flex-wrap items-center gap-3 p-4">
      <MessageSquare className="size-4 text-zinc-500" />
      <Input
        className="min-w-0 flex-1"
        value={note}
        maxLength={500}
        placeholder="Add a note: what changed, what you learned (shown in run lists and notifications)"
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && dirty) save.mutate(note.trim());
        }}
      />
      <Button size="sm" variant="secondary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate(note.trim())}>
        Save note
      </Button>
    </Card>
  );
}
