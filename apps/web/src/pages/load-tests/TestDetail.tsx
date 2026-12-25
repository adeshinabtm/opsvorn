import { clsx } from 'clsx';
import { Activity, CalendarClock, Copy, Download, EllipsisVertical, FileCode2, Gauge, History, Mountain, Pencil, Play, Square, Terminal, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { EXECUTOR_META, formatDuration, parseThreshold, planTotals, type LoadTest, type RunListItem, type TrendPoint } from '@shared/loadtest';
import { CodeBlock, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle, useServices } from '../../lib/hooks';
import { downloadText } from '../monitors/util';
import { isActive, loadApi, paths, useLoadTest, useTestRuns, useTrend } from './api';
import { ChartCard, ProfileChart, XYChart } from './charts';
import { RunsTable, slug } from './Home';
import { RunDialog } from './RunDialog';
import { scenarioLine } from './ScriptEditor';
import { describeCron, ERROR_COLOR, fmtCount, fmtMs, fmtMsTick, fmtRate, fmtRps, LATENCY_COLORS, ProgressBar, RPS_COLOR, runVerdict, VUS_COLOR } from './util';

/** /load-tests/:id: the plan, the trend across runs, the runs, and CI snippets. */
export default function TestDetail() {
  const { id } = useParams();
  const test = useLoadTest(id);
  useDocumentTitle(test.data?.name ?? 'Load test');
  if (test.isLoading) return <LoadingState />;
  if (test.error || !test.data) return <ErrorState error={test.error ?? new Error('Load test not found')} onRetry={() => void test.refetch()} />;
  return <Detail test={test.data} />;
}

function Detail({ test }: { test: LoadTest }) {
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const runs = useTestRuns(test.id, 100);
  const trend = useTrend(test.id, 40);
  const services = useServices();
  const [dialog, setDialog] = useState<'test' | 'breakpoint' | null>(null);
  const service = services.data?.find((s) => s.id === test.serviceId);
  const list = runs.data ?? [];
  const active = list.filter((r) => isActive(r.status));
  const finished = list.filter((r) => !isActive(r.status));
  // Breaking-point searches are exploratory and have no verdict: the headline numbers follow regular runs.
  const last = finished.find((r) => r.mode === 'test');

  const start = useAction(() => loadApi.start(test.id, {}), { invalidate: ['load-test', 'load-tests', 'load-test-runs'], onSuccess: (run) => navigate(paths.run(run.id)) });
  const stop = useAction((runId: string) => loadApi.stop(runId), { invalidate: ['load-test', 'load-test-runs'], success: 'Stopping the run' });
  const clone = useAction(() => loadApi.clone(test.id), { invalidate: ['load-tests'], success: 'Test cloned', onSuccess: (t) => navigate(paths.test(t.id)) });
  const remove = useAction(() => loadApi.remove(test.id), { invalidate: ['load-tests', 'load-test-runs'], success: 'Test deleted', onSuccess: () => navigate(paths.home) });
  const exportTest = useAction(async () => {
    const data = await loadApi.exportTest(test.id);
    downloadText(`${slug(test.name)}.opsvorn-loadtest.json`, JSON.stringify(data, null, 2), 'application/json');
  });
  const totals = planTotals(test.config.scenarios);

  return (
    <>
      <PageHeader
        title={test.name}
        icon={<Gauge />}
        back={{ to: paths.home, label: 'Load tests' }}
        description={test.description || undefined}
        meta={
          <div className="flex flex-wrap items-center gap-1.5">
            {test.kind === 'script' && (
              <Badge tone="slate" icon={<FileCode2 />} title="Runs a k6 script">
                k6 script
              </Badge>
            )}
            {service && (
              <Link to={`/services/${service.id}`}>
                <Badge tone="accent">{service.name}</Badge>
              </Link>
            )}
            {test.apmService && (
              <Badge tone="violet" icon={<Activity />} title="APM service correlated with runs">
                {test.apmService}
              </Badge>
            )}
            {test.schedule?.enabled && (
              <Badge tone="sky" icon={<CalendarClock />} title={`${test.schedule.cron} (${test.schedule.timezone})`}>
                {describeCron(test.schedule.cron)}
                {test.nextRunAt && (
                  <span className="text-sky-300/70">
                    {' '}
                    · next <RelativeTime value={test.nextRunAt} />
                  </span>
                )}
              </Badge>
            )}
            {test.tags.map((t) => (
              <Badge key={t}>{t}</Badge>
            ))}
          </div>
        }
        actions={
          canEdit && (
            <>
              <ButtonLink to={paths.edit(test.id)} variant="secondary" icon={<Pencil />}>
                Edit
              </ButtonLink>
              <Button variant="secondary" icon={<Play />} onClick={() => setDialog('test')}>
                Run with options
              </Button>
              <Button variant="primary" icon={<Play />} onClick={() => start.mutate()} loading={start.isPending}>
                Run now
              </Button>
              <Menu
                width="w-60"
                trigger={({ toggle }) => (
                  <IconButton label="More actions" onClick={toggle}>
                    <EllipsisVertical />
                  </IconButton>
                )}
                items={[
                  { label: 'Find the breaking point…', icon: <Mountain />, onClick: () => setDialog('breakpoint'), hint: 'Step the load up until thresholds break' },
                  { label: 'Clone', icon: <Copy />, onClick: () => clone.mutate() },
                  { label: 'Export JSON', icon: <Download />, onClick: () => exportTest.mutate() },
                  'divider',
                  {
                    label: 'Delete',
                    icon: <Trash2 />,
                    danger: true,
                    disabled: active.length > 0,
                    hint: active.length ? 'Stop the running test first' : undefined,
                    onClick: async () => {
                      const ok = await confirmDialog({ title: `Delete ${test.name}?`, message: 'The test and all of its runs and results are deleted.', confirmLabel: 'Delete test', danger: true });
                      if (ok) remove.mutate();
                    },
                  },
                ]}
              />
            </>
          )
        }
      />
      {dialog && <RunDialog testId={test.id} open onClose={() => setDialog(null)} initialMode={dialog} />}

      {active.map((r) => (
        <ActiveRunBanner key={r.id} run={r} onStop={canEdit ? () => stop.mutate(r.id) : undefined} stopping={stop.isPending && stop.variables === r.id} />
      ))}

      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Last run"
          value={last ? runVerdict(last).label : 'Never run'}
          tone={!last ? 'neutral' : last.result === 'passed' ? 'emerald' : last.result === 'failed' || last.status === 'error' ? 'rose' : 'neutral'}
          sub={
            last ? (
              <span>
                #{last.number}
                {last.version && <span className="font-mono"> · {last.version}</span>} · <RelativeTime value={last.finishedAt ?? last.startedAt ?? last.createdAt} />
              </span>
            ) : (
              'Run it to get a baseline'
            )
          }
          to={last ? paths.run(last.id) : undefined}
        />
        <Stat label="p95 latency" value={fmtMs(last?.p95)} sub={<Change trend={trend.data} baselineId={test.baselineRunId} pick={(p) => p.p95} lowerIsBetter format={fmtMs} />} />
        <Stat label="Throughput" value={fmtRps(last?.rps)} sub={<Change trend={trend.data} baselineId={test.baselineRunId} pick={(p) => p.rps} format={fmtRps} />} />
        <Stat
          label="Error rate"
          value={fmtRate(last?.failRate)}
          tone={(last?.failRate ?? 0) > 0.01 ? 'rose' : 'neutral'}
          sub={last ? `${fmtCount(last.reqs)} requests` : 'No requests yet'}
        />
      </div>

      <div className="mb-5 grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_400px]">
        <TrendCard test={test} trend={trend.data ?? []} loading={trend.isLoading} />
        <SectionCard
          title="Load plan"
          icon={<Gauge />}
          bodyClassName="p-4"
          actions={
            canEdit && (
              <Link to={paths.edit(test.id)} className="text-xs text-accent-300 hover:text-accent-200">
                Edit
              </Link>
            )
          }
        >
          <ProfileChart scenarios={test.config.scenarios} height={150} />
          <div className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
            <PlanFigure label="Peak VUs" value={fmtCount(totals.vus)} />
            {totals.rps !== null ? (
              <PlanFigure label="Peak requests" value={fmtRps(totals.rps)} title="Requests per second at the peak of the arrival-rate scenarios" />
            ) : (
              <PlanFigure label="Model" value="Closed" title="Virtual users loop through the flow as fast as responses come back; arrival-rate executors fix the rate instead" />
            )}
            <PlanFigure label="Duration" value={formatDuration(totals.durationSec)} />
          </div>
          <ul className="mt-3 flex flex-col gap-1 border-t border-zinc-800/70 pt-3 text-xs">
            {test.config.scenarios.map((s) => (
              <li key={s.name} className="flex justify-between gap-3">
                <span className="truncate font-mono text-zinc-300">{s.name}</span>
                <span className="shrink-0 text-zinc-500">{test.kind === 'script' ? scenarioLine(s) : EXECUTOR_META[s.executor.type].label}</span>
              </li>
            ))}
          </ul>
          <div className="mt-3 border-t border-zinc-800/70 pt-3">
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Thresholds</div>
            {test.config.thresholds.length ? (
              <ul className="flex flex-col gap-1">
                {test.config.thresholds.map((t, i) => (
                  <li key={i} className="flex items-center gap-2 font-mono text-[11.5px] text-zinc-300">
                    <span className="min-w-0 flex-1 truncate" title={t.metric}>
                      {t.metric}
                    </span>
                    <span className="shrink-0 text-zinc-100">{t.condition}</span>
                    {t.abortOnFail && (
                      <Badge tone="orange" className="shrink-0">
                        abort
                      </Badge>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-zinc-500">None: runs finish without a pass/fail verdict.</p>
            )}
          </div>
        </SectionCard>
      </div>

      {test.kind === 'script' && <ScriptSection test={test} canEdit={canEdit} />}

      <SectionCard
        title="Runs"
        icon={<History />}
        className="mb-5"
        description={test.baselineRunId ? 'Runs are compared with the baseline run; set it from any run.' : 'Mark a good run as the baseline to compare new runs against it.'}
      >
        {runs.isLoading ? (
          <LoadingState />
        ) : !list.length ? (
          <EmptyState
            compact
            icon={<History />}
            title="No runs yet"
            description="Run the test to record its first results."
            action={
              canEdit && (
                <Button variant="primary" icon={<Play />} onClick={() => start.mutate()} loading={start.isPending}>
                  Run now
                </Button>
              )
            }
          />
        ) : (
          <RunsTable runs={list} baselineId={test.baselineRunId} />
        )}
      </SectionCard>

      <CiCard test={test} />
    </>
  );
}

function ScriptSection({ test, canEdit }: { test: LoadTest; canEdit: boolean }) {
  const script = test.config.script ?? '';
  const lines = script.split('\n').length;
  const [open, setOpen] = useState(lines <= 40);
  return (
    <SectionCard
      title="Script"
      icon={<FileCode2 />}
      className="mb-5"
      description={`${lines.toLocaleString()} lines of k6 JavaScript. Scenarios and thresholds come from its options.`}
      actions={
        <div className="flex items-center gap-3 text-xs">
          <button type="button" className="cursor-pointer text-zinc-400 hover:text-zinc-200" onClick={() => downloadText(`${slug(test.name)}.js`, script, 'text/javascript')}>
            Download .js
          </button>
          {canEdit && (
            <Link to={paths.edit(test.id)} className="text-accent-300 hover:text-accent-200">
              Edit
            </Link>
          )}
        </div>
      }
      bodyClassName="p-4"
    >
      <div className={clsx('relative overflow-hidden rounded-lg', !open && 'max-h-72')}>
        <CodeBlock code={script} />
        {!open && (
          <div className="absolute inset-x-0 bottom-0 flex h-20 items-end justify-center bg-gradient-to-t from-zinc-950 to-transparent pb-3">
            <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
              Show all {lines.toLocaleString()} lines
            </Button>
          </div>
        )}
      </div>
    </SectionCard>
  );
}

function PlanFigure({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="rounded-lg bg-zinc-950/50 px-2 py-1.5" title={title}>
      <div className="text-[10px] tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="tabular mt-0.5 text-sm font-semibold text-zinc-100">{value}</div>
    </div>
  );
}

/** Change of the last finished run against the baseline run, or the run before it when there is no baseline. */
function Change({
  trend,
  baselineId,
  pick,
  lowerIsBetter,
  format,
}: {
  trend: TrendPoint[] | undefined;
  baselineId: string | null;
  pick: (p: TrendPoint) => number | null;
  lowerIsBetter?: boolean;
  format: (v: number) => string;
}) {
  const points = (trend ?? []).filter((p) => p.mode === 'test' && pick(p) !== null);
  if (points.length < 2) return <span>No earlier run</span>;
  const current = points[points.length - 1]!;
  const baseline = baselineId && baselineId !== current.id ? points.find((p) => p.id === baselineId) : undefined;
  const against = baseline ?? points[points.length - 2]!;
  const cur = pick(current)!;
  const prev = pick(against)!;
  const label = baseline ? `baseline #${against.number}` : `#${against.number}`;
  if (!prev) return <span>{label}: {format(prev)}</span>;
  const change = (cur - prev) / prev;
  const worse = lowerIsBetter ? change > 0.1 : change < -0.1;
  const better = lowerIsBetter ? change < -0.1 : change > 0.1;
  return (
    <span className={clsx(worse && 'text-rose-300', better && 'text-emerald-300')} title={`${format(cur)} vs ${format(prev)}`}>
      {change >= 0 ? '+' : ''}
      {(change * 100).toFixed(Math.abs(change) < 0.1 ? 1 : 0)}% vs {label}
    </span>
  );
}

function ActiveRunBanner({ run, onStop, stopping }: { run: RunListItem; onStop?: () => void; stopping: boolean }) {
  const p = run.progress;
  return (
    <Card className="mb-5 border-sky-500/30 bg-sky-500/[0.04] p-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="relative flex size-2.5">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-sky-400 opacity-60" />
          <span className="relative inline-flex size-2.5 rounded-full bg-sky-400" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-zinc-100">
            Run #{run.number} is {run.status === 'queued' ? 'queued' : p?.stopping ? 'stopping' : 'running'}
            {run.mode === 'breakpoint' && <span className="text-zinc-400"> · breaking-point search</span>}
          </div>
          {p && (
            <div className="tabular mt-0.5 text-xs text-zinc-400">
              {formatDuration(Math.round(p.elapsed))} of {formatDuration(p.planned)} · {fmtCount(p.vus)} VUs · {fmtRps(p.rps)} · p95 {fmtMs(p.p95)}
            </div>
          )}
        </div>
        {onStop && (
          <Button size="sm" variant="danger" icon={<Square />} onClick={onStop} loading={stopping} disabled={p?.stopping}>
            Stop
          </Button>
        )}
        <ButtonLink size="sm" variant="primary" to={paths.run(run.id)} icon={<Activity />}>
          Watch live
        </ButtonLink>
      </div>
      {p && <ProgressBar className="mt-3" value={p.elapsed} max={p.planned} tone={p.stopping ? 'amber' : 'sky'} />}
    </Card>
  );
}

// ---------------------------------------------------------------- trend

type TrendMetric = 'latency' | 'throughput' | 'errors';

/** Threshold lines worth drawing on the trend: untagged p95/p99 duration and error-rate limits. */
function trendThresholds(test: LoadTest) {
  const out: { p95?: number; p99?: number; errors?: number } = {};
  for (const t of test.config.thresholds) {
    try {
      const p = parseThreshold(t);
      if (Object.keys(p.tags).length) continue;
      if (p.metric === 'http_req_duration' && p.agg === 'p' && (p.p === 95 || p.p === 99)) out[p.p === 95 ? 'p95' : 'p99'] = p.value;
      if (p.metric === 'http_req_failed' && p.agg === 'rate') out.errors = p.value * 100;
    } catch {
      // Invalid thresholds can't be drawn.
    }
  }
  return out;
}

function TrendCard({ test, trend, loading }: { test: LoadTest; trend: TrendPoint[]; loading: boolean }) {
  const navigate = useNavigate();
  const [metric, setMetric] = useState<TrendMetric>('latency');
  const points = useMemo(() => trend.filter((p) => p.mode === 'test'), [trend]);
  const byNumber = useMemo(() => new Map(points.map((p) => [p.number, p])), [points]);
  const limits = trendThresholds(test);
  const title = (x: number) => {
    const p = byNumber.get(x);
    if (!p) return `#${x}`;
    return (
      <span>
        #{p.number} · {runVerdict({ ...p, mode: 'test' }).label}
        {(p.version || p.commit) && <span className="font-mono text-zinc-400"> · {p.version ?? p.commit!.slice(0, 7)}</span>}
      </span>
    );
  };
  const xs = (pick: (p: TrendPoint) => number | null): Array<[number, number | null]> => points.map((p) => [p.number, pick(p)]);
  // One tick per run, thinned to at most ~12 so long histories stay legible.
  const every = Math.max(1, Math.ceil(points.length / 12));
  const ticks = points.filter((_, i) => i % every === 0 || i === points.length - 1).map((p) => p.number);
  const failedMarkers = points.filter((p) => p.result === 'failed' || p.status === 'error').map((p) => ({ x: p.number, label: '', color: '#f43f5e' }));
  const versions = points.filter((p, i) => p.version && p.version !== points[i - 1]?.version);

  return (
    <ChartCard
      title="Trend"
      sub={points.length ? `The last ${pluralize(points.length, 'run')}${versions.length ? ` · ${versions.length} version${versions.length === 1 ? '' : 's'}` : ''}. Click a point to open the run.` : undefined}
      actions={
        <SegmentedControl<TrendMetric>
          size="sm"
          value={metric}
          onChange={setMetric}
          options={[
            { value: 'latency', label: 'Latency' },
            { value: 'throughput', label: 'Throughput' },
            { value: 'errors', label: 'Errors' },
          ]}
        />
      }
    >
      {loading ? (
        <div className="h-[260px]" />
      ) : points.length < 2 ? (
        <div className="flex h-[260px] items-center justify-center rounded-md border border-dashed border-zinc-800 px-6 text-center text-xs text-zinc-500">
          {points.length ? 'One more run and the trend starts.' : 'Each finished run adds a point: p95, throughput and errors per run, labelled with the version CI sends.'}
        </div>
      ) : (
        <XYChart
          height={260}
          xTicks={ticks}
          xFormat={(x) => `#${x}`}
          titleFormat={title}
          onClickX={(x) => {
            const p = byNumber.get(x);
            if (p) navigate(paths.run(p.id));
          }}
          markers={failedMarkers}
          series={
            metric === 'latency'
              ? [
                  { key: 'p95', label: 'p95', color: LATENCY_COLORS.p95, points: xs((p) => p.p95), dots: true },
                  { key: 'p99', label: 'p99', color: LATENCY_COLORS.p99, points: xs((p) => p.p99), dashed: true, dots: true },
                ]
              : metric === 'throughput'
                ? [
                    { key: 'rps', label: 'Requests/s', color: RPS_COLOR, points: xs((p) => p.rps), type: 'area' },
                    { key: 'vus', label: 'Peak VUs', color: VUS_COLOR, points: xs((p) => p.vusMax), axis: 'right', dashed: true, dots: true },
                  ]
                : [{ key: 'errors', label: 'Error rate', color: ERROR_COLOR, points: xs((p) => (p.failRate === null ? null : p.failRate * 100)), type: 'area' }]
          }
          yFormat={metric === 'latency' ? fmtMsTick : metric === 'errors' ? (v) => `${+v.toFixed(2)}%` : (v) => `${Math.round(v)}/s`}
          rightFormat={(v) => `${Math.round(v)}`}
          thresholds={
            metric === 'latency'
              ? [
                  ...(limits.p95 !== undefined ? [{ value: limits.p95, label: `p95 < ${fmtMs(limits.p95)}`, color: LATENCY_COLORS.p95 }] : []),
                  ...(limits.p99 !== undefined ? [{ value: limits.p99, label: `p99 < ${fmtMs(limits.p99)}`, color: LATENCY_COLORS.p99 }] : []),
                ]
              : metric === 'errors' && limits.errors !== undefined
                ? [{ value: limits.errors, label: `limit ${+limits.errors.toFixed(2)}%` }]
                : undefined
          }
        />
      )}
    </ChartCard>
  );
}

// ---------------------------------------------------------------- CI

type CiTab = 'shell' | 'github';

function CiCard({ test }: { test: LoadTest }) {
  const [tab, setTab] = useState<CiTab>('github');
  const origin = typeof window === 'undefined' ? 'https://opsvorn.example.com' : window.location.origin;
  const shell = ciScript(test, origin);
  const yaml = githubWorkflow(test, origin);
  const hasThresholds = test.config.thresholds.length > 0;
  return (
    <SectionCard
      title="Run from CI"
      icon={<Terminal />}
      description={
        <>
          Gate a deploy on this test: start a run with an{' '}
          <Link to="/profile?tab=api-keys" className="text-accent-300 hover:text-accent-200">
            API key
          </Link>{' '}
          (responder or above), wait for it, and fail the build when {hasThresholds ? 'a threshold fails' : 'it errors (add thresholds for a pass/fail verdict)'}. Pass the version or commit to label the trend.
        </>
      }
      actions={
        <SegmentedControl<CiTab>
          size="sm"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'github', label: 'GitHub Actions' },
            { value: 'shell', label: 'Shell' },
          ]}
        />
      }
      bodyClassName="p-4"
    >
      <CodeBlock code={tab === 'github' ? yaml : shell} label={tab === 'github' ? '.github/workflows/load-test.yml' : 'load-test.sh'} />
      <p className="mt-3 text-xs leading-relaxed text-zinc-500">
        The start request accepts overrides: <code className="text-zinc-300">baseUrl</code>, <code className="text-zinc-300">variables</code>, <code className="text-zinc-300">vus</code>,{' '}
        <code className="text-zinc-300">rate</code>, <code className="text-zinc-300">duration</code>, <code className="text-zinc-300">locations</code>, <code className="text-zinc-300">version</code>,{' '}
        <code className="text-zinc-300">commit</code> and <code className="text-zinc-300">note</code>. Results download as{' '}
        <code className="text-zinc-300">/runs/:id/junit.xml</code> and <code className="text-zinc-300">/runs/:id/summary.json</code>.
      </p>
    </SectionCard>
  );
}

function ciScript(test: LoadTest, origin: string): string {
  return `#!/usr/bin/env bash
# Runs "${test.name}" and fails when it fails its thresholds.
set -euo pipefail
OPSVORN_URL="\${OPSVORN_URL:-${origin}}"
AUTH="Authorization: Bearer $OPSVORN_API_KEY"

run=$(curl -fsS -X POST "$OPSVORN_URL/api/v1/load-tests/${test.id}/runs" -H "$AUTH" \\
  -H 'content-type: application/json' \\
  -d "{\\"version\\": \\"\${VERSION:-}\\", \\"commit\\": \\"\${GIT_COMMIT:-}\\"}")
id=$(jq -r .id <<<"$run")
echo "Load test running: $(jq -r .url <<<"$run")"

# Long-poll until the run finishes (each request waits up to 60 s).
while :; do
  run=$(curl -fsS "$OPSVORN_URL/api/v1/load-tests/runs/$id?wait=60" -H "$AUTH")
  status=$(jq -r .status <<<"$run")
  [[ $status == queued || $status == running ]] || break
done

curl -fsS "$OPSVORN_URL/api/v1/load-tests/runs/$id/junit.xml" -H "$AUTH" -o load-test-junit.xml
jq -r '"\\(.status) \\(.result // "") · \\(.reqs) requests · p95 \\(.p95 // 0 | floor) ms · \\((.failRate // 0) * 10000 | floor / 100)% errors"' <<<"$run"
[[ $status != error && $(jq -r .result <<<"$run") != failed ]]
`;
}

function githubWorkflow(test: LoadTest, origin: string): string {
  const script = ciScript(test, origin)
    .split('\n')
    .slice(3)
    .filter((l, i, all) => !(i === all.length - 1 && !l))
    .map((l) => (l ? `          ${l}` : ''))
    .join('\n');
  return `name: Load test
on:
  workflow_dispatch:
  deployment_status:

jobs:
  load-test:
    if: github.event_name == 'workflow_dispatch' || github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    steps:
      - name: ${test.name}
        env:
          OPSVORN_URL: ${origin}
          OPSVORN_API_KEY: \${{ secrets.OPSVORN_API_KEY }}
          VERSION: \${{ github.ref_name }}
          GIT_COMMIT: \${{ github.sha }}
        run: |
          set -euo pipefail
${script}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: load-test-results
          path: load-test-junit.xml
`;
}
