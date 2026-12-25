import { clsx } from 'clsx';
import { ArrowLeftRight, ArrowRight, CircleCheck, CircleX, Flag, GitCompareArrows, Minus } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { formatDuration, formatThresholdValue, REGRESSION_TOLERANCE, type MetricDelta, type RunComparison, type RunDetail, type RunListItem, type RunPoint, type StepDelta } from '@shared/loadtest';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Select } from '../../components/form';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { isActive, paths, useComparison, useRun, useRunSeries, useTestRuns } from './api';
import { snapToGrid, XYChart, type XYSeries } from './charts';
import { ERROR_COLOR, fmtCount, formatDelta, fmtMs, fmtMsTick, fmtPctTick, fmtRate, fmtRps, groupLabel, LATENCY_COLORS, MethodBadge, RPS_COLOR, RunBadge } from './util';

const BASE_COLOR = '#a1a1aa';

/** /load-tests/runs/:runId/compare?baseline=…: a run against its baseline (or any earlier run of the test). */
export default function Compare() {
  const { runId } = useParams();
  const [params] = useSearchParams();
  const run = useRun(runId);
  const cmp = useComparison(runId, params.get('baseline'));
  useDocumentTitle(run.data ? `Compare #${run.data.number} · ${run.data.testName}` : 'Compare runs');
  if (run.isLoading) return <LoadingState />;
  if (run.error || !run.data) return <ErrorState error={run.error ?? new Error('Run not found')} onRetry={() => void run.refetch()} />;
  return <ComparePage run={run.data} cmp={cmp.data} loading={cmp.isLoading} error={cmp.error} />;
}

function ComparePage({ run, cmp, loading, error }: { run: RunDetail; cmp: RunComparison | undefined; loading: boolean; error: Error | null }) {
  const navigate = useNavigate();
  const runs = useTestRuns(run.testId, 100);
  const candidates = (runs.data ?? []).filter((r) => r.id !== run.id && !isActive(r.status) && r.mode === 'test' && r.reqs);
  const baseId = cmp?.baseline.id ?? null;

  return (
    <>
      <PageHeader
        title={cmp ? `Run #${run.number} vs #${cmp.baseline.number}` : `Compare run #${run.number}`}
        icon={<GitCompareArrows />}
        back={{ to: paths.run(run.id), label: `${run.testName} #${run.number}` }}
        description={
          <>
            <Link to={paths.test(run.testId)} className="text-zinc-300 hover:text-zinc-100">
              {run.testName}
            </Link>
            . Changes beyond {Math.round(REGRESSION_TOLERANCE * 100)}% in the wrong direction (or more than half a point of errors) count as regressions.
          </>
        }
        actions={
          <>
            <Select
              aria-label="Compare with"
              className="w-[22rem]"
              value={baseId ?? ''}
              onChange={(e) => navigate(paths.compare(run.id, e.target.value), { replace: true })}
              options={[
                ...(baseId && !candidates.some((r) => r.id === baseId) && cmp ? [{ value: baseId, label: runLabel(cmp.baseline, run) }] : []),
                ...candidates.map((r) => ({ value: r.id, label: runLabel(r, run) })),
              ]}
              placeholder={baseId ? undefined : 'Pick a run to compare with'}
            />
            {cmp && (
              <ButtonLink to={paths.compare(cmp.baseline.id, run.id)} variant="secondary" icon={<ArrowLeftRight />}>
                Swap
              </ButtonLink>
            )}
          </>
        }
      />
      {loading ? (
        <LoadingState />
      ) : error || !cmp ? (
        <Card>
          <EmptyState
            icon={<GitCompareArrows />}
            title="Nothing to compare with yet"
            description={error ? errorMessage(error) : 'Pick another finished run of this test.'}
            action={
              <ButtonLink to={paths.run(run.id)} variant="secondary">
                Back to the run
              </ButtonLink>
            }
          />
        </Card>
      ) : (
        <Comparison run={run} cmp={cmp} />
      )}
    </>
  );
}

function runLabel(r: RunListItem, current: RunDetail): string {
  const when = new Date(r.startedAt ?? r.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const parts = [`#${r.number}`, r.version, when, r.result ?? r.status, current.baseline?.id === r.id ? 'baseline' : null];
  return parts.filter(Boolean).join(' · ');
}

function Comparison({ run, cmp }: { run: RunDetail; cmp: RunComparison }) {
  const regressions = cmp.regressions;
  return (
    <div className="flex flex-col gap-5">
      <div
        className={clsx(
          'flex items-center gap-3 rounded-xl border px-4 py-3',
          regressions ? 'border-rose-500/30 bg-rose-500/[0.05] text-rose-300' : 'border-emerald-500/30 bg-emerald-500/[0.05] text-emerald-300',
        )}
        data-testid="compare-verdict"
      >
        {regressions ? <CircleX className="size-[18px]" /> : <CircleCheck className="size-[18px]" />}
        <div className="text-sm font-semibold text-zinc-50">
          {regressions ? `${regressions} regression${regressions === 1 ? '' : 's'} against run #${cmp.baseline.number}` : `No regressions against run #${cmp.baseline.number}`}
        </div>
        <div className="ml-auto text-xs text-zinc-400">
          {cmp.deltas.filter((d) => d.improvement).length} improved · {cmp.steps.filter((s) => s.regression).length} of {pluralize(cmp.steps.length, 'request')} slower or failing more
        </div>
      </div>

      <div className="grid grid-cols-1 items-stretch gap-3 md:grid-cols-[1fr_auto_1fr]">
        <RunCard run={cmp.baseline} label={run.baseline?.id === cmp.baseline.id ? 'Baseline' : 'Earlier run'} />
        <div className="hidden items-center justify-center text-zinc-600 md:flex">
          <ArrowRight className="size-5" />
        </div>
        <RunCard run={cmp.run} label="This run" />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-5">
        <DeltasCard deltas={cmp.deltas} className="xl:col-span-2" />
        <OverlayCharts runId={cmp.run.id} baseId={cmp.baseline.id} className="xl:col-span-3" />
      </div>

      {cmp.steps.length > 0 && <StepsCard steps={cmp.steps} />}
      {cmp.thresholds.length > 0 && <ThresholdsCard rows={cmp.thresholds} baseNumber={cmp.baseline.number} />}
    </div>
  );
}

function RunCard({ run, label }: { run: RunListItem; label: string }) {
  return (
    <Link to={paths.run(run.id)} className="block rounded-xl border border-zinc-800 bg-zinc-900/60 px-4 py-3 transition-colors hover:border-zinc-700">
      <div className="flex items-center gap-2">
        <span className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{label}</span>
        {label === 'Baseline' && <Flag className="size-3 text-violet-300" />}
        <RunBadge run={run} className="ml-auto" />
      </div>
      <div className="mt-1.5 flex items-baseline gap-2">
        <span className="text-lg font-semibold text-zinc-50">#{run.number}</span>
        <span className="text-xs text-zinc-500">
          <RelativeTime value={run.startedAt ?? run.createdAt} />
        </span>
        {run.version && <span className="font-mono text-xs text-zinc-400">{run.version}</span>}
        {run.commit && <span className="font-mono text-xs text-zinc-500">{run.commit.slice(0, 8)}</span>}
      </div>
      <div className="tabular mt-1 text-xs text-zinc-400">
        {run.durationSec !== null ? formatDuration(run.durationSec) : '—'} · {fmtCount(run.reqs)} requests · {fmtCount(run.vusMax)} VUs peak
      </div>
      {run.note && <div className="mt-1 truncate text-xs text-zinc-500">{run.note}</div>}
    </Link>
  );
}

function fmtValue(unit: MetricDelta['unit'], v: number | null): string {
  if (v === null) return '—';
  if (unit === 'ms') return fmtMs(v);
  if (unit === '/s') return fmtRps(v);
  if (unit === '%') return `${v.toFixed(v > 0 && v < 1 ? 2 : 1)}%`;
  return fmtCount(v);
}

function ChangePill({ text, regression, improvement }: { text: string; regression: boolean; improvement: boolean }) {
  return (
    <span
      className={clsx(
        'tabular inline-flex min-w-16 items-center justify-end gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium',
        regression ? 'bg-rose-500/15 text-rose-300' : improvement ? 'bg-emerald-500/15 text-emerald-300' : 'text-zinc-400',
      )}
    >
      {text}
    </span>
  );
}

function DeltasCard({ deltas, className }: { deltas: MetricDelta[]; className?: string }) {
  return (
    <SectionCard className={className} title="Headline metrics" bodyClassName="">
      <Table>
        <THead>
          <TH>Metric</TH>
          <TH className="text-right">Before</TH>
          <TH className="text-right">After</TH>
          <TH className="text-right">Change</TH>
        </THead>
        <tbody>
          {deltas.map((d) => (
            <TR key={d.key}>
              <TD>
                <div className="text-zinc-100">{d.label}</div>
                <div className="text-[11px] text-zinc-500">{d.better === 'lower' ? 'lower is better' : 'higher is better'}</div>
              </TD>
              <TD className="tabular text-right text-zinc-400">{fmtValue(d.unit, d.base)}</TD>
              <TD className="tabular text-right font-medium text-zinc-100">{fmtValue(d.unit, d.current)}</TD>
              <TD className="text-right">
                <ChangePill text={formatDelta(d)} regression={d.regression} improvement={d.improvement} />
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
}

function OverlayCharts({ runId, baseId, className }: { runId: string; baseId: string; className?: string }) {
  const cur = useRunSeries(runId, false);
  const base = useRunSeries(baseId, false);
  const charts = useMemo(() => {
    const c = cur.data?.points ?? [];
    const b = base.data?.points ?? [];
    const grid = c.map((p) => p.el);
    const line = (pts: RunPoint[], pick: (p: RunPoint) => number | null) => pts.map((p): [number, number | null] => [p.el, pick(p)]);
    const pair = (pick: (p: RunPoint) => number | null, color: string, label: string): XYSeries[] => [
      { key: 'cur', label: `This run ${label}`, color, points: line(c, pick) },
      { key: 'base', label: `Before ${label}`, color: BASE_COLOR, points: snapToGrid(line(b, pick), grid), dashed: true, sparse: true },
    ];
    const hi = Math.max(10, c[c.length - 1]?.el ?? 0, b[b.length - 1]?.el ?? 0);
    return {
      domain: [0, hi] as [number, number],
      latency: pair((p) => p.p95, LATENCY_COLORS.p95, 'p95'),
      rps: pair((p) => p.reqs, RPS_COLOR, 'requests/s'),
      errors: pair((p) => (p.reqs ? (p.failed / p.reqs) * 100 : null), ERROR_COLOR, 'error rate'),
    };
  }, [cur.data, base.data]);
  const common = { height: 150, xDomain: charts.domain, syncId: `cmp-${runId}`, legend: 'always' as const, emptyLabel: cur.isLoading || base.isLoading ? 'Loading…' : 'No samples' };
  return (
    <Card className={clsx('flex flex-col gap-4 p-4', className)}>
      <ChartBlock title="p95 latency">
        <XYChart {...common} series={charts.latency} yFormat={fmtMsTick} />
      </ChartBlock>
      <ChartBlock title="Throughput">
        <XYChart {...common} series={charts.rps} yFormat={(v) => `${Math.round(v)}/s`} />
      </ChartBlock>
      <ChartBlock title="Error rate">
        <XYChart {...common} series={charts.errors} yFormat={fmtPctTick} />
      </ChartBlock>
    </Card>
  );
}

function ChartBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 text-[13px] font-medium text-zinc-200">{title}</div>
      {children}
    </div>
  );
}

function StepsCard({ steps }: { steps: StepDelta[] }) {
  const sorted = [...steps].sort((a, b) => Number(b.regression) - Number(a.regression) || (b.change ?? -Infinity) - (a.change ?? -Infinity));
  return (
    <SectionCard title="Requests" description="Matched by step; the worst changes first" bodyClassName="">
      <Table>
        <THead>
          <TH>Request</TH>
          <TH className="text-right">p95 before</TH>
          <TH className="text-right">p95 after</TH>
          <TH className="text-right">Change</TH>
          <TH className="text-right">Errors before</TH>
          <TH className="text-right">Errors after</TH>
          <TH className="text-right">Requests</TH>
        </THead>
        <tbody>
          {sorted.map((s) => {
            const errDelta = s.base && s.current ? s.current.failRate - s.base.failRate : 0;
            return (
              <TR key={s.key} className={s.regression ? 'bg-rose-500/[0.03]' : undefined}>
                <TD className="max-w-[360px]">
                  <div className="flex items-center gap-2">
                    <MethodBadge method={s.method} />
                    <span className="truncate text-zinc-100">{s.name}</span>
                    {!s.current && <Badge tone="neutral">removed</Badge>}
                    {!s.base && <Badge tone="sky">new</Badge>}
                  </div>
                  {s.group && <div className="mt-0.5 truncate text-[11px] text-zinc-500">{groupLabel(s.group)}</div>}
                </TD>
                <TD className="tabular text-right text-zinc-400">{fmtMs(s.base?.p95)}</TD>
                <TD className="tabular text-right font-medium text-zinc-100">{fmtMs(s.current?.p95)}</TD>
                <TD className="text-right">
                  {s.change === null ? (
                    <Minus className="ml-auto size-3.5 text-zinc-600" />
                  ) : (
                    <ChangePill
                      text={formatDelta({ unit: 'ms', base: s.base?.p95 ?? null, current: s.current?.p95 ?? null, change: s.change })}
                      regression={s.change > REGRESSION_TOLERANCE}
                      improvement={s.change < -REGRESSION_TOLERANCE}
                    />
                  )}
                </TD>
                <TD className="tabular text-right text-zinc-400">{s.base ? fmtRate(s.base.failRate) : '—'}</TD>
                <TD className={clsx('tabular text-right', errDelta > 0.005 ? 'font-medium text-rose-300' : 'text-zinc-300')}>{s.current ? fmtRate(s.current.failRate) : '—'}</TD>
                <TD className="tabular text-right text-zinc-400">
                  {fmtCount(s.base?.reqs)} → {fmtCount(s.current?.reqs)}
                </TD>
              </TR>
            );
          })}
        </tbody>
      </Table>
    </SectionCard>
  );
}

function Verdict({ r }: { r: { ok: boolean; observed: number | null; metric: string; condition: string } | null }) {
  if (!r) return <span className="text-xs text-zinc-600">not set</span>;
  return (
    <span className={clsx('inline-flex items-center justify-end gap-1.5 text-xs', r.ok ? 'text-emerald-300' : 'text-rose-300')}>
      {r.ok ? <CircleCheck className="size-3.5" /> : <CircleX className="size-3.5" />}
      <span className="tabular text-zinc-200">{formatThresholdValue(r.metric, r.condition, r.observed)}</span>
    </span>
  );
}

function ThresholdsCard({ rows, baseNumber }: { rows: RunComparison['thresholds']; baseNumber: number }) {
  return (
    <SectionCard title="Thresholds" description={`Observed values and verdicts in run #${baseNumber} and this run`} bodyClassName="">
      <Table>
        <THead>
          <TH>Threshold</TH>
          <TH className="text-right">Before</TH>
          <TH className="text-right">After</TH>
        </THead>
        <tbody>
          {rows.map((t, i) => (
            <TR key={i} className={t.base?.ok && t.current && !t.current.ok ? 'bg-rose-500/[0.03]' : undefined}>
              <TD className="font-mono text-[12.5px] text-zinc-100">
                {t.metric} <span className="text-zinc-400">{t.condition}</span>
                {t.base?.ok && t.current && !t.current.ok && (
                  <Badge tone="rose" className="ml-2 font-sans">
                    newly failing
                  </Badge>
                )}
                {t.base && !t.base.ok && t.current?.ok && (
                  <Badge tone="emerald" className="ml-2 font-sans">
                    fixed
                  </Badge>
                )}
              </TD>
              <TD className="text-right">
                <Verdict r={t.base} />
              </TD>
              <TD className="text-right">
                <Verdict r={t.current} />
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
}

