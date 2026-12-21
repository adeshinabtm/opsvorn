import { clsx } from 'clsx';
import { ChevronDown, ChevronRight, CircleCheck, CircleX, Hourglass, ScrollText } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import {
  ERROR_CLASS_LABELS,
  formatThresholdValue,
  TIMING_LABELS,
  TIMING_PARTS,
  type BreakingPoint,
  type RunDetail,
  type RunSummary,
  type StepSummary,
  type ThresholdResult,
  type ThresholdSpec,
  type TrendStats,
} from '@shared/loadtest';
import { CodeBlock, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Badge } from '../../components/ui';
import { XYChart } from './charts';
import { describeThreshold, ERROR_COLOR, fmtCount, groupLabel, fmtMs, fmtMsTick, fmtPctTick, fmtRate, fmtRps, LATENCY_COLORS, MethodBadge, ProgressBar } from './util';

// ---------------------------------------------------------------- thresholds

function sentence(metric: string, condition: string): string | null {
  try {
    return describeThreshold(metric.replace(/\{.*$/, '').trim(), condition);
  } catch {
    return null;
  }
}

/** Every threshold with its verdict and observed value (pending ones while a run warms up). */
export function ThresholdList({ results, specs, live, className }: { results: ThresholdResult[]; specs: ThresholdSpec[]; live?: boolean; className?: string }) {
  const rows = results.length
    ? results
    : specs.map((s): ThresholdResult & { pending: true } => ({ metric: s.metric, condition: s.condition, ok: true, observed: null, abortOnFail: Boolean(s.abortOnFail), pending: true }));
  const failed = results.filter((r) => !r.ok).length;
  return (
    <SectionCard
      className={className}
      title="Thresholds"
      description={
        results.length
          ? live
            ? `${failed ? `${failed} failing so far` : 'All holding so far'}; final verdicts once the run ends`
            : `${results.length - failed} of ${results.length} passed`
          : 'Evaluated once the first requests complete'
      }
      bodyClassName="divide-y divide-zinc-800/60"
    >
      {rows.map((t, i) => {
        const pending = 'pending' in t || (live && t.observed === null);
        return (
          <div key={`${t.metric}-${t.condition}-${i}`} className="flex items-start gap-3 px-4 py-2.5" data-testid="threshold-row">
            <span className={clsx('mt-0.5 [&_svg]:size-4', pending ? 'text-zinc-500' : t.ok ? 'text-emerald-400' : 'text-rose-400')}>
              {pending ? <Hourglass /> : t.ok ? <CircleCheck /> : <CircleX />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="font-mono text-[12.5px] text-zinc-100">
                {t.metric} <span className="text-zinc-400">{t.condition}</span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-zinc-500">
                {sentence(t.metric, t.condition)}
                {t.abortOnFail && (
                  <Badge tone={t.aborted ? 'rose' : 'neutral'} className="!py-0">
                    {t.aborted ? 'stopped the run' : 'aborts on fail'}
                  </Badge>
                )}
              </div>
              {t.error && <div className="mt-1 text-xs text-amber-300">{t.error}</div>}
            </div>
            <div className={clsx('tabular shrink-0 text-right text-sm font-medium', pending ? 'text-zinc-500' : t.ok ? 'text-zinc-200' : 'text-rose-300')}>
              {pending ? '—' : formatThresholdValue(t.metric, t.condition, t.observed)}
              <div className="text-[11px] font-normal text-zinc-500">observed</div>
            </div>
          </div>
        );
      })}
    </SectionCard>
  );
}

// ---------------------------------------------------------------- the finished-run report

export function RunResults({ run, summary }: { run: RunDetail; summary: RunSummary }) {
  const hasThresholds = summary.thresholds.length > 0 || run.config.thresholds.length > 0;
  return (
    <div className="mt-5 flex flex-col gap-5">
      <div className={clsx('grid grid-cols-1 items-start gap-5', hasThresholds && 'xl:grid-cols-5')}>
        {hasThresholds && <ThresholdList className="xl:col-span-2" results={summary.thresholds} specs={run.config.thresholds} />}
        <TimingCard summary={summary} className={hasThresholds ? 'xl:col-span-3' : undefined} />
      </div>
      {summary.steps.length > 0 && <StepsCard steps={summary.steps} />}
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
        {summary.statuses.length > 0 && <StatusCard summary={summary} />}
        {summary.checkList.length > 0 && <ChecksCard summary={summary} />}
      </div>
      {summary.errors.length > 0 && <ErrorsCard summary={summary} />}
      {(summary.scenarios.length > 1 || summary.groups.length > 0) && <ScenariosCard summary={summary} />}
      {summary.locations.length > 1 && <LocationsCard summary={summary} />}
      {summary.ws && <WsCard ws={summary.ws} />}
      {summary.browser && <BrowserCard browser={summary.browser} />}
    </div>
  );
}

const PHASES: Array<{ part: 'blocked' | 'connecting' | 'tls' | 'sending' | 'waiting' | 'receiving'; label: string; color: string }> = [
  { part: 'blocked', label: 'Blocked', color: '#52525b' },
  { part: 'connecting', label: 'Connect', color: '#818cf8' },
  { part: 'tls', label: 'TLS', color: '#a78bfa' },
  { part: 'sending', label: 'Send', color: '#38bdf8' },
  { part: 'waiting', label: 'Wait (TTFB)', color: '#fbbf24' },
  { part: 'receiving', label: 'Receive', color: '#34d399' },
];

function TimingCard({ summary, className }: { summary: RunSummary; className?: string }) {
  const avg = PHASES.map((p) => ({ ...p, value: Math.max(0, summary.timings[p.part].avg ?? 0) }));
  const total = avg.reduce((n, p) => n + p.value, 0);
  const rows: Array<{ key: string; label: string; metric: string; stats: TrendStats; strong?: boolean }> = [
    ...TIMING_PARTS.map((part) => ({ key: part, label: TIMING_LABELS[part].label, metric: TIMING_LABELS[part].metric, stats: summary.timings[part], strong: part === 'duration' })),
    { key: 'iteration', label: 'Iteration', metric: 'iteration_duration', stats: summary.iterationDuration },
  ];
  return (
    <SectionCard className={className} title="Request timing" description="Every HTTP request of the run (redirect hops included), in milliseconds" bodyClassName="">
      {total > 0 && (
        <div className="border-b border-zinc-800/60 px-4 py-3">
          <div className="mb-2 flex items-center justify-between text-xs">
            <span className="text-zinc-400">Where an average request spends its time</span>
            <span className="tabular text-zinc-300">{fmtMs(total)}</span>
          </div>
          <div className="flex h-2.5 overflow-hidden rounded-full bg-zinc-800">
            {avg.map((p) => (p.value > 0 ? <div key={p.part} title={`${p.label}: ${fmtMs(p.value)}`} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} /> : null))}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1 text-[11px] text-zinc-500">
            {avg.map((p) => (
              <span key={p.part} className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-sm" style={{ background: p.color }} />
                {p.label} <span className="tabular text-zinc-300">{fmtMs(p.value)}</span>
              </span>
            ))}
          </div>
        </div>
      )}
      <Table>
        <THead>
          <TH>Metric</TH>
          {['avg', 'min', 'med', 'p90', 'p95', 'p99', 'max'].map((h) => (
            <TH key={h} className="text-right">
              {h}
            </TH>
          ))}
        </THead>
        <tbody>
          {rows.map((r) => (
            <TR key={r.key}>
              <TD>
                <div className={clsx('text-[13px]', r.strong ? 'font-medium text-zinc-100' : 'text-zinc-300')}>{r.label}</div>
                <div className="font-mono text-[11px] text-zinc-500">{r.metric}</div>
              </TD>
              {(['avg', 'min', 'med', 'p90', 'p95', 'p99', 'max'] as const).map((k) => (
                <TD key={k} className={clsx('tabular text-right whitespace-nowrap', r.strong && k === 'p95' ? 'font-medium text-zinc-50' : 'text-zinc-300')}>
                  {r.stats.count ? msNumber(r.stats[k]) : '—'}
                </TD>
              ))}
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
}

/** A millisecond value without its unit, for tables whose header gives the unit. */
function msNumber(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  if (v < 1) return v.toFixed(2);
  if (v < 100) return v.toFixed(1);
  return Math.round(v).toLocaleString('en-US');
}

// ---------------------------------------------------------------- per request

type StepSort = 'flow' | 'reqs' | 'p95' | 'failRate';

function StatusChips({ statuses, max = 3 }: { statuses: Array<{ status: number; count: number }>; max?: number }) {
  const sorted = [...statuses].sort((a, b) => b.count - a.count);
  return (
    <span className="flex flex-wrap gap-1">
      {sorted.slice(0, max).map((s) => (
        <span key={s.status} className={clsx('tabular rounded px-1.5 py-px font-mono text-[11px]', statusTone(s.status).chip)}>
          {s.status || 'none'} <span className="opacity-70">×{fmtCount(s.count)}</span>
        </span>
      ))}
      {sorted.length > max && <span className="text-[11px] text-zinc-500">+{sorted.length - max}</span>}
    </span>
  );
}

function statusTone(status: number): { chip: string; bar: string; label: string } {
  if (status >= 500) return { chip: 'bg-rose-500/15 text-rose-300', bar: '#f43f5e', label: 'Server error' };
  if (status >= 400) return { chip: 'bg-amber-500/15 text-amber-300', bar: '#f59e0b', label: 'Client error' };
  if (status >= 300) return { chip: 'bg-sky-500/15 text-sky-300', bar: '#38bdf8', label: 'Redirect' };
  if (status >= 200) return { chip: 'bg-emerald-500/15 text-emerald-300', bar: '#34d399', label: 'Success' };
  return { chip: 'bg-zinc-700/50 text-zinc-300', bar: '#71717a', label: 'No response' };
}

function StepsCard({ steps }: { steps: StepSummary[] }) {
  const [sort, setSort] = useState<StepSort>('flow');
  const [open, setOpen] = useState<string | null>(null);
  const rows = useMemo(() => {
    if (sort === 'flow') return steps;
    const key = (s: StepSummary) => (sort === 'p95' ? (s.duration.p95 ?? -1) : sort === 'reqs' ? s.reqs : s.failRate);
    return [...steps].sort((a, b) => key(b) - key(a));
  }, [steps, sort]);
  const scenarios = new Set(steps.map((s) => s.scenario)).size;
  const sortable = (k: StepSort, label: string) => (
    <button type="button" onClick={() => setSort(sort === k ? 'flow' : k)} className={clsx('cursor-pointer uppercase hover:text-zinc-300', sort === k && 'text-zinc-200')}>
      {label}
      {sort === k ? ' ↓' : ''}
    </button>
  );
  return (
    <SectionCard title="Requests" description="Per step of the flow. Click a column to rank by it; click a row for its timings and status codes." bodyClassName="">
      <Table>
        <THead>
          <TH>Request</TH>
          <TH className="text-right">{sortable('reqs', 'Requests')}</TH>
          <TH className="text-right">Rate</TH>
          <TH className="text-right">{sortable('failRate', 'Errors')}</TH>
          <TH className="text-right">med</TH>
          <TH className="text-right">{sortable('p95', 'p95')}</TH>
          <TH className="text-right">p99</TH>
          <TH className="text-right">max</TH>
          <TH>Checks</TH>
          <TH>Status</TH>
        </THead>
        <tbody>
          {rows.map((s) => {
            const expanded = open === s.key;
            const checks = s.checks.passes + s.checks.fails;
            return (
              <Fragment key={s.key}>
                <TR onClick={() => setOpen(expanded ? null : s.key)} selected={expanded}>
                  <TD className="max-w-[340px]">
                    <div className="flex items-center gap-2">
                      {expanded ? <ChevronDown className="size-3.5 shrink-0 text-zinc-500" /> : <ChevronRight className="size-3.5 shrink-0 text-zinc-600" />}
                      <MethodBadge method={s.method} />
                      <span className="truncate text-zinc-100">{s.name}</span>
                    </div>
                    {(s.group || scenarios > 1) && (
                      <div className="mt-0.5 truncate pl-[22px] text-[11px] text-zinc-500">
                        {[scenarios > 1 ? s.scenario : null, groupLabel(s.group) || null].filter(Boolean).join(' › ')}
                      </div>
                    )}
                  </TD>
                  <TD className="tabular text-right text-zinc-300">{fmtCount(s.reqs)}</TD>
                  <TD className="tabular text-right text-zinc-400">{fmtRps(s.rps)}</TD>
                  <TD className={clsx('tabular text-right', s.failRate > 0 ? 'text-rose-300' : 'text-zinc-500')}>{fmtRate(s.failRate)}</TD>
                  <TD className="tabular text-right text-zinc-300">{fmtMs(s.duration.med)}</TD>
                  <TD className="tabular text-right font-medium text-zinc-100">{fmtMs(s.duration.p95)}</TD>
                  <TD className="tabular text-right text-zinc-300">{fmtMs(s.duration.p99)}</TD>
                  <TD className="tabular text-right text-zinc-400">{fmtMs(s.duration.max)}</TD>
                  <TD className={clsx('tabular', s.checks.fails ? 'text-amber-300' : 'text-zinc-400')}>{checks ? `${fmtCount(s.checks.passes)}/${fmtCount(checks)}` : '—'}</TD>
                  <TD>
                    <StatusChips statuses={s.statuses} max={2} />
                  </TD>
                </TR>
                {expanded && (
                  <tr className="border-b border-zinc-800/50 bg-zinc-950/40">
                    <td colSpan={10} className="px-4 py-3">
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                        <StatsGrid title="Duration" stats={s.duration} />
                        <StatsGrid title="Waiting (time to first byte)" stats={s.waiting} />
                        <div>
                          <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Status codes</div>
                          <StatusChips statuses={s.statuses} max={12} />
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </Table>
    </SectionCard>
  );
}

function StatsGrid({ title, stats }: { title: string; stats: TrendStats }) {
  return (
    <div>
      <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{title}</div>
      <div className="grid grid-cols-4 gap-x-3 gap-y-1 text-xs">
        {(['avg', 'min', 'med', 'max', 'p90', 'p95', 'p99'] as const).map((k) => (
          <div key={k}>
            <span className="text-zinc-500">{k} </span>
            <span className="tabular text-zinc-200">{fmtMs(stats[k])}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function StatusCard({ summary }: { summary: RunSummary }) {
  const total = summary.statuses.reduce((n, s) => n + s.count, 0) || 1;
  const rows = [...summary.statuses].sort((a, b) => b.count - a.count);
  return (
    <SectionCard title="Status codes" description={`${fmtCount(total)} responses`}>
      <div className="flex flex-col gap-2.5">
        {rows.map((s) => {
          const tone = statusTone(s.status);
          return (
            <div key={s.status}>
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-zinc-300">
                  <span className="mr-1.5 font-mono font-medium text-zinc-100">{s.status || '—'}</span>
                  {tone.label}
                </span>
                <span className="tabular text-zinc-400">
                  {fmtCount(s.count)} <span className="text-zinc-500">· {fmtRate(s.count / total)}</span>
                </span>
              </div>
              <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-zinc-800">
                <div className="h-full rounded-full" style={{ width: `${Math.max(0.5, (s.count / total) * 100)}%`, background: tone.bar }} />
              </div>
            </div>
          );
        })}
      </div>
    </SectionCard>
  );
}

function ChecksCard({ summary }: { summary: RunSummary }) {
  const { passes, fails } = summary.checks;
  return (
    <SectionCard title="Checks" description={`${fmtCount(passes)} passed · ${fmtCount(fails)} failed. Failed checks count as errors but don't fail the run unless a threshold says so.`} bodyClassName="">
      <Table>
        <THead>
          <TH>Check</TH>
          <TH className="text-right">Passed</TH>
          <TH className="text-right">Failed</TH>
          <TH className="w-36">Rate</TH>
        </THead>
        <tbody>
          {summary.checkList.map((c, i) => {
            const rate = c.passes + c.fails ? c.passes / (c.passes + c.fails) : 1;
            return (
              <TR key={`${c.step}-${c.name}-${i}`}>
                <TD>
                  <div className="text-zinc-100">{c.name}</div>
                  <div className="text-[11px] text-zinc-500">{[c.step, groupLabel(c.group)].filter(Boolean).join(' · ')}</div>
                </TD>
                <TD className="tabular text-right text-zinc-300">{fmtCount(c.passes)}</TD>
                <TD className={clsx('tabular text-right', c.fails ? 'text-rose-300' : 'text-zinc-500')}>{fmtCount(c.fails)}</TD>
                <TD>
                  <div className="flex items-center gap-2">
                    <ProgressBar className="flex-1" value={rate} max={1} tone={rate >= 0.999 ? 'emerald' : rate >= 0.95 ? 'amber' : 'rose'} />
                    <span className="tabular w-12 text-right text-xs text-zinc-400">{fmtRate(rate, rate === 1 ? 0 : 1)}</span>
                  </div>
                </TD>
              </TR>
            );
          })}
        </tbody>
      </Table>
    </SectionCard>
  );
}

function ErrorsCard({ summary }: { summary: RunSummary }) {
  const [open, setOpen] = useState<number | null>(0);
  const total = summary.errors.reduce((n, e) => n + e.count, 0);
  return (
    <SectionCard title="Errors" description={`${fmtCount(total)} errors in ${summary.errors.length} group${summary.errors.length === 1 ? '' : 's'}, with sample requests and responses`} bodyClassName="divide-y divide-zinc-800/60">
      {summary.errors.map((e, i) => {
        const expanded = open === i;
        return (
          <div key={`${e.class}-${e.step}`}>
            <button type="button" onClick={() => setOpen(expanded ? null : i)} className="flex w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left hover:bg-zinc-800/25">
              {expanded ? <ChevronDown className="size-3.5 shrink-0 text-zinc-500" /> : <ChevronRight className="size-3.5 shrink-0 text-zinc-600" />}
              <Badge tone={e.class === 'http_5xx' || e.class === 'timeout' ? 'rose' : e.class === 'http_4xx' || e.class === 'check' ? 'amber' : 'neutral'}>{ERROR_CLASS_LABELS[e.class] ?? e.class}</Badge>
              <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{e.step}</span>
              <span className="tabular shrink-0 text-sm font-medium text-zinc-100">{fmtCount(e.count)}</span>
              <span className="tabular w-14 shrink-0 text-right text-xs text-zinc-500">{fmtRate(e.count / Math.max(1, summary.reqs))}</span>
            </button>
            {expanded && (
              <div className="flex flex-col gap-3 bg-zinc-950/40 px-4 py-3">
                {e.samples.length === 0 && <div className="text-xs text-zinc-500">No samples kept for this group.</div>}
                {e.samples.map((s, j) => (
                  <div key={j} className="rounded-lg border border-zinc-800/80 bg-zinc-900/60 p-3">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                      <span className="tabular text-zinc-500">{new Date(s.at).toLocaleTimeString()}</span>
                      {s.location && <span className="text-zinc-500">{s.location}</span>}
                      <MethodBadge method={s.method} />
                      <span className="min-w-0 flex-1 truncate font-mono text-zinc-300" title={s.url}>
                        {s.url}
                      </span>
                      {s.status !== null && <span className={clsx('rounded px-1.5 py-px font-mono text-[11px]', statusTone(s.status).chip)}>{s.status}</span>}
                    </div>
                    <div className="mt-1.5 text-xs text-rose-200/90">{s.message}</div>
                    {s.response && <CodeBlock className="mt-2" code={s.response} wrap />}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </SectionCard>
  );
}

function ScenariosCard({ summary }: { summary: RunSummary }) {
  return (
    <SectionCard title="Scenarios and groups" bodyClassName="">
      <Table>
        <THead>
          <TH>Scenario</TH>
          <TH className="text-right">Iterations</TH>
          <TH className="text-right">Dropped</TH>
          <TH className="text-right">Interrupted</TH>
          <TH className="text-right">Iteration med</TH>
          <TH className="text-right">Iteration p95</TH>
        </THead>
        <tbody>
          {summary.scenarios.map((s) => (
            <TR key={s.name}>
              <TD className="font-medium text-zinc-100">{s.name}</TD>
              <TD className="tabular text-right text-zinc-300">{fmtCount(s.iterations)}</TD>
              <TD className={clsx('tabular text-right', s.dropped ? 'text-amber-300' : 'text-zinc-500')}>{fmtCount(s.dropped)}</TD>
              <TD className={clsx('tabular text-right', s.interrupted ? 'text-amber-300' : 'text-zinc-500')}>{fmtCount(s.interrupted)}</TD>
              <TD className="tabular text-right text-zinc-300">{fmtMs(s.duration.med)}</TD>
              <TD className="tabular text-right text-zinc-100">{fmtMs(s.duration.p95)}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
      {summary.groups.length > 0 && (
        <Table className="border-t border-zinc-800/70">
          <THead>
            <TH>Group</TH>
            <TH>Scenario</TH>
            <TH className="text-right">Runs</TH>
            <TH className="text-right">avg</TH>
            <TH className="text-right">p95</TH>
            <TH className="text-right">max</TH>
          </THead>
          <tbody>
            {summary.groups.map((g) => (
              <TR key={`${g.scenario}-${g.name}`}>
                <TD className="text-zinc-100">{groupLabel(g.name)}</TD>
                <TD className="text-zinc-400">{g.scenario}</TD>
                <TD className="tabular text-right text-zinc-300">{fmtCount(g.count)}</TD>
                <TD className="tabular text-right text-zinc-300">{fmtMs(g.duration.avg)}</TD>
                <TD className="tabular text-right text-zinc-100">{fmtMs(g.duration.p95)}</TD>
                <TD className="tabular text-right text-zinc-400">{fmtMs(g.duration.max)}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}

function LocationsCard({ summary }: { summary: RunSummary }) {
  return (
    <SectionCard title="Locations" description="Each location ran its share of the VUs and arrival rate" bodyClassName="">
      <Table>
        <THead>
          <TH>Location</TH>
          <TH>Status</TH>
          <TH className="text-right">Requests</TH>
          <TH className="text-right">Rate</TH>
          <TH className="text-right">Errors</TH>
          <TH className="text-right">p95</TH>
          <TH className="text-right">Peak VUs</TH>
        </THead>
        <tbody>
          {summary.locations.map((l) => (
            <TR key={l.id}>
              <TD>
                <div className="text-zinc-100">{l.name}</div>
                {l.error && <div className="text-xs text-rose-300">{l.error}</div>}
              </TD>
              <TD className="text-zinc-400">{l.status}</TD>
              <TD className="tabular text-right text-zinc-300">{fmtCount(l.reqs)}</TD>
              <TD className="tabular text-right text-zinc-400">{fmtRps(l.rps)}</TD>
              <TD className={clsx('tabular text-right', l.failRate > 0 ? 'text-rose-300' : 'text-zinc-500')}>{fmtRate(l.failRate)}</TD>
              <TD className="tabular text-right text-zinc-100">{fmtMs(l.p95)}</TD>
              <TD className="tabular text-right text-zinc-300">{fmtCount(l.vusMax)}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
}

function WsCard({ ws }: { ws: NonNullable<RunSummary['ws']> }) {
  return (
    <SectionCard title="WebSockets">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Sessions" value={fmtCount(ws.sessions)} />
        <Stat label="Failed sessions" value={fmtCount(ws.failed)} tone={ws.failed ? 'rose' : 'neutral'} />
        <Stat label="Messages sent" value={fmtCount(ws.messagesSent)} />
        <Stat label="Messages received" value={fmtCount(ws.messagesReceived)} />
        <Stat label="Connect p95" value={fmtMs(ws.connecting.p95)} sub={`med ${fmtMs(ws.connecting.med)}`} />
        <Stat label="Session p95" value={fmtMs(ws.session.p95)} sub={`med ${fmtMs(ws.session.med)}`} />
      </div>
    </SectionCard>
  );
}

/** Web Vitals with Google's good / needs improvement / poor limits. */
const VITALS: Array<{ key: 'lcp' | 'fcp' | 'ttfb' | 'cls' | 'load'; label: string; good: number; poor: number; unit: 'ms' | '' }> = [
  { key: 'lcp', label: 'Largest contentful paint', good: 2500, poor: 4000, unit: 'ms' },
  { key: 'fcp', label: 'First contentful paint', good: 1800, poor: 3000, unit: 'ms' },
  { key: 'ttfb', label: 'Time to first byte', good: 800, poor: 1800, unit: 'ms' },
  { key: 'cls', label: 'Cumulative layout shift', good: 0.1, poor: 0.25, unit: '' },
  { key: 'load', label: 'Page load', good: 3000, poor: 6000, unit: 'ms' },
];

function BrowserCard({ browser }: { browser: NonNullable<RunSummary['browser']> }) {
  return (
    <SectionCard title="Browser pages" description={`${fmtCount(browser.pages)} page loads · ${fmtCount(browser.failed)} failed. Graded on p95 against the Web Vitals limits.`}>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        {VITALS.map((v) => {
          const stats = browser[v.key];
          const p95 = stats.p95;
          const fmt = (x: number | null) => (x === null ? '—' : v.unit === 'ms' ? fmtMs(x) : x.toFixed(3));
          const grade = p95 === null ? null : p95 <= v.good ? 'good' : p95 <= v.poor ? 'needs work' : 'poor';
          return (
            <Stat
              key={v.key}
              label={v.label}
              value={fmt(p95)}
              tone={grade === 'good' ? 'emerald' : grade === 'poor' ? 'rose' : grade ? 'amber' : 'neutral'}
              sub={`med ${fmt(stats.med)}${grade ? ` · ${grade}` : ''}`}
            />
          );
        })}
      </div>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- breaking point

export function BreakpointCard({ result }: { result: BreakingPoint }) {
  const steps = result.steps;
  const held = [...steps].reverse().find((s) => s.ok);
  const broke = steps.find((s) => !s.ok);
  const series = [
    { key: 'p95', label: 'p95', color: LATENCY_COLORS.p95, points: steps.map((s): [number, number | null] => [s.targetRps, s.p95]) },
    { key: 'p99', label: 'p99', color: LATENCY_COLORS.p99, points: steps.map((s): [number, number | null] => [s.targetRps, s.p99]) },
    { key: 'err', label: 'Error rate', color: ERROR_COLOR, points: steps.map((s): [number, number | null] => [s.targetRps, s.failRate * 100]), axis: 'right' as const, dashed: true },
  ];
  return (
    <SectionCard
      className="mt-5"
      title="Breaking point"
      description="The arrival rate (iterations started per second) climbed step by step until a threshold failed; each step held its rate long enough to be judged on its own."
    >
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-5">
        <div className="flex flex-col gap-3 xl:col-span-2">
          <div className="grid grid-cols-2 gap-3">
            <Stat
              label="Sustainable"
              value={held ? `${+held.targetRps.toFixed(2)} it/s` : 'None'}
              tone={held ? 'emerald' : 'rose'}
              sub={held ? `${fmtRps(result.maxSustainableRps ?? held.rps)} requests · every threshold held` : 'broke at the first step'}
            />
            <Stat
              label="Broke at"
              value={result.brokeAtRps === null ? 'Never' : `${+result.brokeAtRps.toFixed(2)} it/s`}
              tone={result.brokeAtRps === null ? 'emerald' : 'rose'}
              sub={result.brokeAtRps === null ? 'held up to the last step' : `${broke ? `${fmtRps(broke.rps)} requests · ` : ''}${result.brokenBy ?? 'a threshold failed'}`}
            />
          </div>
          <Table className="rounded-lg border border-zinc-800/80">
            <THead>
              <TH>Iterations/s</TH>
              <TH className="text-right">Requests/s</TH>
              <TH className="text-right">p95</TH>
              <TH className="text-right">Errors</TH>
              <TH />
            </THead>
            <tbody>
              {steps.map((s) => (
                <TR key={s.targetRps} className={s.ok ? undefined : 'bg-rose-500/[0.04]'}>
                  <TD className="tabular text-zinc-200">{+s.targetRps.toFixed(2)}</TD>
                  <TD className="tabular text-right text-zinc-300">{fmtRps(s.rps)}</TD>
                  <TD className="tabular text-right text-zinc-100">{fmtMs(s.p95)}</TD>
                  <TD className={clsx('tabular text-right', s.failRate ? 'text-rose-300' : 'text-zinc-500')}>{fmtRate(s.failRate)}</TD>
                  <TD className="text-right" title={s.failing.join('\n') || undefined}>
                    {s.ok ? <CircleCheck className="ml-auto size-4 text-emerald-400" /> : <CircleX className="ml-auto size-4 text-rose-400" />}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </div>
        <div className="xl:col-span-3">
          <XYChart
            series={series}
            height={300}
            xTicks={steps.map((s) => s.targetRps)}
            xFormat={(v) => `${+v.toFixed(1)} it/s`}
            titleFormat={(x) => `Target ${+x.toFixed(2)} iterations/s`}
            yFormat={fmtMsTick}
            rightFormat={fmtPctTick}
            markers={result.brokeAtRps !== null ? [{ x: result.brokeAtRps, label: 'broke', color: '#f43f5e' }] : undefined}
            emptyLabel="No completed steps"
          />
        </div>
      </div>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- run log

const LEVEL_STYLE: Record<string, string> = { error: 'text-rose-300', warn: 'text-amber-300', info: 'text-zinc-300', debug: 'text-zinc-500' };

export function LogsCard({ run }: { run: RunDetail }) {
  const [all, setAll] = useState(false);
  const logs = all ? run.logs : run.logs.slice(-12);
  const start = new Date(run.startedAt ?? run.createdAt).getTime();
  return (
    <SectionCard
      className="mt-5"
      icon={<ScrollText />}
      title="Run log"
      actions={
        run.logs.length > 12 ? (
          <button type="button" className="cursor-pointer text-xs text-zinc-400 hover:text-zinc-200" onClick={() => setAll(!all)}>
            {all ? 'Show the last 12' : `Show all ${run.logs.length}`}
          </button>
        ) : undefined
      }
      bodyClassName="max-h-80 overflow-y-auto px-4 py-3"
    >
      <div className="flex flex-col gap-1 font-mono text-[12px] leading-relaxed">
        {logs.map((l, i) => (
          <div key={i} className="flex gap-3">
            <span className="tabular shrink-0 text-zinc-600" title={new Date(l.at).toLocaleString()}>
              {l.at >= start ? `+${Math.round((l.at - start) / 1000)}s` : new Date(l.at).toLocaleTimeString()}
            </span>
            {l.location && <span className="shrink-0 text-zinc-500">[{l.location}]</span>}
            <span className={clsx('min-w-0 break-words', LEVEL_STYLE[l.level] ?? 'text-zinc-300')}>{l.message}</span>
          </div>
        ))}
      </div>
    </SectionCard>
  );
}
