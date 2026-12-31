import { clsx } from 'clsx';
import { ArrowLeftRight, ArrowRight, Bug, CheckCircle2, GitCommitHorizontal, Radar, Rocket, TriangleAlert } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { DeploymentComparison, DeploymentIssue, DeploymentStats, DeploymentVerdict, DeploymentVersion } from '@shared/insights';
import { AXIS_PROPS, BAR_CURSOR, CHART_COLORS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Select } from '../../components/form';
import { TimeseriesChart, type TimeseriesMarker } from '../../components/timeseries';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { formatCompact, formatDateTime, formatTime, relativeTime, pluralize } from '../../lib/format';
import { errorRateClass, formatDur, formatErrorRate, formatRps } from '../apm/util';
import { useDeploymentCompare, useDeployments } from './api';
import { formatSpan } from './meta';

const A_COLOR = '#38bdf8';
const B_COLOR = '#c084fc';

const VERDICT_META: Record<DeploymentVerdict, { label: string; tone: 'emerald' | 'rose' | 'neutral'; icon: ReactNode }> = {
  healthy: { label: 'Healthy', tone: 'emerald', icon: <CheckCircle2 /> },
  regressed: { label: 'Regressed', tone: 'rose', icon: <TriangleAlert /> },
  insufficient_data: { label: 'Not enough data', tone: 'neutral', icon: null },
};

/** "first 2 h" (or "first 40 min" while the version is younger). */
const verdictScope = (w: { from: number; to: number }) => `first ${formatSpan(w.to - w.from)}`;

const windowText = (w: { from: number; to: number }) =>
  `${formatDateTime(w.from)} – ${new Date(w.from).toDateString() === new Date(w.to).toDateString() ? formatTime(w.to) : formatDateTime(w.to)}`;

export function VerdictBadge({ verdict, title }: { verdict: DeploymentVerdict; title?: string }) {
  const m = VERDICT_META[verdict];
  return (
    <Badge tone={m.tone} icon={m.icon ?? undefined} title={title}>
      {m.label}
    </Badge>
  );
}

/** The compared pair lives in the URL (?a=&b=) so a comparison can be linked from an insight. */
function useComparePair(): [string, string, (a: string | null, b: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const set = (a: string | null, b: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of [['a', a], ['b', b]] as const) {
          if (v) next.set(k, v);
          else next.delete(k);
        }
        return next;
      },
      { replace: true },
    );
  return [params.get('a') ?? '', params.get('b') ?? '', set];
}

/** Deployments tab of the APM service page: versions, rollout and a side-by-side comparison. */
export function DeploymentsTab({ service, env, from, to }: { service: string; env: string; from: number; to: number }) {
  const deps = useDeployments({ service, env: env || null, from, to });
  const [a, b, setPair] = useComparePair();
  const data = deps.data;
  const versions = useMemo(() => data?.versions ?? [], [data]);
  const colors = useMemo(() => {
    const m = new Map<string, string>();
    [...versions].sort((x, y) => x.firstSeen - y.firstSeen).forEach((v, i) => m.set(v.version, CHART_COLORS[i % CHART_COLORS.length]!));
    return m;
  }, [versions]);
  const markers = useMemo<TimeseriesMarker[]>(
    () => versions.filter((v) => v.previous && v.firstSeen > from).map((v) => ({ at: v.firstSeen, label: v.version, color: '#a78bfa' })),
    [versions, from],
  );

  if (deps.isLoading) return <LoadingState />;
  if (deps.error) return <ErrorState error={deps.error} onRetry={() => void deps.refetch()} />;
  if (!data || !versions.length)
    return (
      <Card>
        <EmptyState
          compact
          icon={<Rocket />}
          title="No versions reported"
          description={
            <>
              Tag spans with a version (<code className="font-mono text-zinc-300">service.version</code> in OpenTelemetry, <code className="font-mono text-zinc-300">DD_VERSION</code> for
              compatible tracers) to track deployments, compare versions and detect faulty deployments.
            </>
          }
        />
      </Card>
    );

  const selected = [a, b].filter((v) => versions.some((x) => x.version === v));
  const toggle = (version: string, on: boolean) => {
    let next = on ? [...selected.filter((v) => v !== version), version] : selected.filter((v) => v !== version);
    if (next.length > 2) next = next.slice(-2);
    const sorted = next.map((v) => versions.find((x) => x.version === v)!).sort((x, y) => x.firstSeen - y.firstSeen);
    setPair(sorted[0]?.version ?? null, sorted[1]?.version ?? null);
  };
  const compareWithPrevious = (v: DeploymentVersion) => v.previous && setPair(v.previous, v.version);
  const maxRequests = Math.max(1, ...versions.map((v) => v.stats.requests));

  return (
    <div className="flex flex-col gap-4">
      {data.rollout.series.length > 0 && (
        <Card className="p-4">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <div className="text-[13px] font-medium text-zinc-200">Rollout</div>
              <div className="text-xs text-zinc-500">Share of requests served by each version</div>
            </div>
          </div>
          <TimeseriesChart
            type="area"
            stacked
            height={170}
            from={from}
            to={to}
            markers={markers}
            format={(v) => `${Math.round(v)}%`}
            series={data.rollout.series.map((s) => ({ key: s.version, label: s.version, points: s.points, color: colors.get(s.version) }))}
          />
        </Card>
      )}

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 px-4 py-3">
          <span className="text-[13px] font-medium text-zinc-200">Versions</span>
          <span className="text-xs text-zinc-500">{versions.length} in range · select two to compare</span>
        </div>
        <Table>
          <THead>
            <TH className="w-8" />
            <TH>Version</TH>
            <TH>Traffic now</TH>
            <TH className="text-right">Requests</TH>
            <TH className="text-right">Error rate</TH>
            <TH className="text-right">p95</TH>
            <TH className="text-right">New issues</TH>
            <TH>Verdict</TH>
            <TH className="w-24" />
          </THead>
          <tbody>
            {versions.map((v) => {
              const prev = v.previousStats;
              const isSel = selected.includes(v.version);
              return (
                <TR key={v.version} selected={isSel}>
                  <TD>
                    <Checkbox checked={isSel} onChange={(on) => toggle(v.version, on)} ariaLabel={`Compare ${v.version}`} />
                  </TD>
                  <TD>
                    <div className="flex items-center gap-2">
                      <span className="size-2 shrink-0 rounded-full" style={{ background: colors.get(v.version) }} />
                      <span className="font-mono text-[13px] font-medium text-zinc-100">{v.version}</span>
                      {v.insightId && (
                        <Link to={`/insights/${v.insightId}`} className="inline-flex items-center gap-1 text-[11px] text-rose-300 hover:underline" title="Faulty deployment insight">
                          <Radar className="size-3" />
                          Insight
                        </Link>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 pl-4 text-[11px] text-zinc-500">
                      <span title={formatDateTime(v.firstSeen)}>first seen {relativeTime(v.firstSeen)}</span>
                      {v.previous && <span className="font-mono">after {v.previous}</span>}
                      {v.event && (
                        <Link to={`/events?event=${encodeURIComponent(v.event.id)}`} className="inline-flex items-center gap-1 hover:text-zinc-300" title={v.event.title}>
                          <GitCommitHorizontal className="size-3" />
                          {v.event.author ?? 'deploy event'}
                        </Link>
                      )}
                    </div>
                  </TD>
                  <TD className="w-36">
                    <div className="flex items-center gap-2">
                      <div className="h-1.5 w-20 overflow-hidden rounded-full bg-zinc-800">
                        <div className="h-full rounded-full" style={{ width: `${Math.max(v.share > 0 ? 3 : 0, v.share)}%`, background: colors.get(v.version) }} />
                      </div>
                      <span className="tabular text-xs text-zinc-300">{v.share >= 1 || v.share === 0 ? Math.round(v.share) : '<1'}%</span>
                    </div>
                  </TD>
                  <TD className="text-right">
                    <div className="tabular text-zinc-200">{formatCompact(v.stats.requests)}</div>
                    <div className="ml-auto mt-1 h-0.5 rounded-full bg-zinc-600/60" style={{ width: `${(v.stats.requests / maxRequests) * 100}%` }} />
                  </TD>
                  <TD className="text-right">
                    <span className={clsx('tabular', errorRateClass(v.stats.errorRate))}>{formatErrorRate(v.stats.errorRate)}</span>
                    {prev && <div className="tabular text-[11px] text-zinc-500">was {formatErrorRate(prev.errorRate)}</div>}
                  </TD>
                  <TD className="text-right">
                    <span className="tabular text-zinc-200">{formatDur(v.stats.p95)}</span>
                    {prev && <div className="tabular text-[11px] text-zinc-500">was {formatDur(prev.p95)}</div>}
                  </TD>
                  <TD className="text-right">
                    {v.newIssues > 0 ? (
                      <span className="inline-flex items-center gap-1 text-rose-300">
                        <Bug className="size-3.5" />
                        <span className="tabular">{v.newIssues}</span>
                      </span>
                    ) : (
                      <span className="text-zinc-600">0</span>
                    )}
                  </TD>
                  <TD className="max-w-[18rem]">
                    {v.previous ? (
                      <>
                        <VerdictBadge
                          verdict={v.verdict}
                          title={[v.verdictWindow && `${v.version}'s ${verdictScope(v.verdictWindow)} vs ${v.previous} before it`, ...v.reasons].filter(Boolean).join('\n') || undefined}
                        />
                        {v.reasons[0] && (
                          <div className={clsx('mt-1 truncate text-[11px]', v.verdict === 'regressed' ? 'text-rose-200/80' : 'text-zinc-500')}>
                            {v.reasons[0]}
                            {v.verdictWindow && <span className="text-zinc-500"> · {verdictScope(v.verdictWindow)}</span>}
                          </div>
                        )}
                      </>
                    ) : (
                      <span className="text-[11px] text-zinc-500">No earlier version</span>
                    )}
                  </TD>
                  <TD className="text-right">
                    {v.previous && (
                      <Button size="xs" variant="ghost" icon={<ArrowLeftRight />} onClick={() => compareWithPrevious(v)}>
                        Compare
                      </Button>
                    )}
                  </TD>
                </TR>
              );
            })}
          </tbody>
        </Table>
      </Card>

      {selected.length === 2 ? (
        <ComparePanel service={service} env={env} a={a} b={b} versions={versions} onPair={setPair} />
      ) : (
        <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-5 text-center text-xs text-zinc-500">
          Select two versions (or use Compare on a row) to see them side by side: stats, endpoints, new and resolved error issues and the latency distribution.
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ comparison

type Better = 'lower' | 'higher' | 'none';

function delta(a: number | null, b: number | null, better: Better, kind: 'pct' | 'pp'): { text: string; tone: string } | null {
  if (a === null || b === null) return null;
  if (kind === 'pp') {
    const d = b - a;
    if (Math.abs(d) < 0.01) return { text: '±0 pp', tone: 'text-zinc-500' };
    const worse = better === 'lower' ? d > 0 : better === 'higher' ? d < 0 : false;
    return { text: `${d > 0 ? '+' : '−'}${Math.abs(d) >= 10 ? Math.abs(d).toFixed(1) : Math.abs(d).toFixed(2)} pp`, tone: better === 'none' ? 'text-zinc-400' : worse ? 'text-rose-300' : 'text-emerald-300' };
  }
  if (a === 0) return b === 0 ? { text: '±0%', tone: 'text-zinc-500' } : null;
  const r = (b - a) / a;
  if (Math.abs(r) < 0.02) return { text: '±0%', tone: 'text-zinc-500' };
  const worse = better === 'lower' ? r > 0 : better === 'higher' ? r < 0 : false;
  const txt = Math.abs(r) >= 1 ? `${(b / a).toFixed(1)}×` : `${r > 0 ? '+' : '−'}${Math.round(Math.abs(r) * 100)}%`;
  return { text: txt, tone: better === 'none' ? 'text-zinc-400' : worse ? 'text-rose-300' : 'text-emerald-300' };
}

const STAT_ROWS: Array<{ label: string; get: (s: DeploymentStats) => number | null; fmt: (v: number | null) => string; better: Better; kind: 'pct' | 'pp' }> = [
  { label: 'Requests', get: (s) => s.requests, fmt: (v) => (v === null ? '—' : formatCompact(v)), better: 'none', kind: 'pct' },
  { label: 'Throughput', get: (s) => s.rps, fmt: formatRps, better: 'none', kind: 'pct' },
  { label: 'Error rate', get: (s) => s.errorRate, fmt: formatErrorRate, better: 'lower', kind: 'pp' },
  { label: 'p50 latency', get: (s) => s.p50, fmt: formatDur, better: 'lower', kind: 'pct' },
  { label: 'p95 latency', get: (s) => s.p95, fmt: formatDur, better: 'lower', kind: 'pct' },
  { label: 'p99 latency', get: (s) => s.p99, fmt: formatDur, better: 'lower', kind: 'pct' },
];

function VersionTag({ version, color, className }: { version: string; color: string; className?: string }) {
  return (
    <span className={clsx('inline-flex items-center gap-1.5 font-mono text-[13px] font-medium text-zinc-100', className)}>
      <span className="size-2 rounded-sm" style={{ background: color }} />
      {version}
    </span>
  );
}

function ComparePanel({
  service,
  env,
  a,
  b,
  versions,
  onPair,
}: {
  service: string;
  env: string;
  a: string;
  b: string;
  versions: DeploymentVersion[];
  onPair: (a: string | null, b: string | null) => void;
}) {
  const cmp = useDeploymentCompare({ service, env: env || null, a, b });
  const options = versions.map((v) => ({ value: v.version, label: v.version }));
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 px-4 py-3">
        <span className="mr-1 text-[13px] font-medium text-zinc-200">Compare</span>
        <span className="size-2 rounded-sm" style={{ background: A_COLOR }} />
        <Select inputSize="sm" className="w-36 font-mono" value={a} onChange={(e) => onPair(e.target.value, b)} options={options} aria-label="Baseline version" />
        <ArrowRight className="size-4 text-zinc-600" />
        <span className="size-2 rounded-sm" style={{ background: B_COLOR }} />
        <Select inputSize="sm" className="w-36 font-mono" value={b} onChange={(e) => onPair(a, e.target.value)} options={options} aria-label="Compared version" />
        <IconButton label="Swap versions" size="sm" onClick={() => onPair(b, a)}>
          <ArrowLeftRight />
        </IconButton>
        {cmp.data && (
          <span className="ml-auto">
            <VerdictBadge verdict={cmp.data.verdict} />
          </span>
        )}
      </div>
      {cmp.isLoading ? (
        <LoadingState />
      ) : cmp.error ? (
        <ErrorState error={cmp.error} onRetry={() => void cmp.refetch()} />
      ) : cmp.data ? (
        <CompareBody c={cmp.data} />
      ) : null}
    </Card>
  );
}

function CompareBody({ c }: { c: DeploymentComparison }) {
  return (
    <div className="flex flex-col gap-5 p-4">
      {c.reasons.length > 0 && (
        <ul className={clsx('flex flex-col gap-1 rounded-md border px-3 py-2 text-xs', c.verdict === 'regressed' ? 'border-rose-500/25 bg-rose-500/5 text-rose-100' : 'border-zinc-800 bg-zinc-900/50 text-zinc-300')}>
          {c.reasons.map((r) => (
            <li key={r} className="flex items-start gap-2">
              <span className={clsx('mt-1.5 size-1 shrink-0 rounded-full', c.verdict === 'regressed' ? 'bg-rose-400' : 'bg-zinc-500')} />
              {r}
            </li>
          ))}
        </ul>
      )}
      <div className="grid gap-5 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <div>
          <div className="mb-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Stats</div>
          <table className="w-full text-[13px]">
            <thead>
              <tr className="text-left text-[11px] text-zinc-500">
                <th className="pb-1.5 font-medium" />
                <th className="pb-1.5 text-right font-medium">
                  <VersionTag version={c.a.version} color={A_COLOR} className="justify-end text-xs" />
                </th>
                <th className="pb-1.5 text-right font-medium">
                  <VersionTag version={c.b.version} color={B_COLOR} className="justify-end text-xs" />
                </th>
                <th className="w-20 pb-1.5 text-right font-medium">Change</th>
              </tr>
            </thead>
            <tbody>
              {STAT_ROWS.map((r) => {
                const va = r.get(c.a.stats);
                const vb = r.get(c.b.stats);
                const d = delta(va, vb, r.better, r.kind);
                return (
                  <tr key={r.label} className="border-t border-zinc-800/60">
                    <td className="py-1.5 text-zinc-400">{r.label}</td>
                    <td className="tabular py-1.5 text-right text-zinc-300">{r.fmt(va)}</td>
                    <td className="tabular py-1.5 text-right text-zinc-100">{r.fmt(vb)}</td>
                    <td className={clsx('tabular py-1.5 text-right text-xs', d?.tone ?? 'text-zinc-600')}>{d?.text ?? '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="mt-2 text-[11px] text-zinc-500">
            {c.a.window.from === c.b.window.from && c.a.window.to === c.b.window.to ? (
              <>While both served traffic, {windowText(c.a.window)}.</>
            ) : (
              <>
                {c.a.version}: {windowText(c.a.window)} · {c.b.version}: {windowText(c.b.window)}.
              </>
            )}
          </div>
        </div>
        <div className="min-w-0">
          <div className="mb-2 flex items-center justify-between text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
            <span>Latency distribution</span>
            <span className="flex items-center gap-3 normal-case">
              <VersionTag version={c.a.version} color={A_COLOR} className="text-[11px] font-normal text-zinc-400" />
              <VersionTag version={c.b.version} color={B_COLOR} className="text-[11px] font-normal text-zinc-400" />
            </span>
          </div>
          <LatencyOverlay c={c} />
        </div>
      </div>
      <EndpointTable c={c} />
      <div className="grid gap-4 md:grid-cols-2">
        <IssueList title={`New in ${c.b.version}`} empty="No new error issues" issues={c.newIssues} tone="rose" />
        <IssueList title={`Gone since ${c.a.version}`} empty="No resolved error issues" issues={c.goneIssues} tone="emerald" />
      </div>
    </div>
  );
}

function LatencyOverlay({ c }: { c: DeploymentComparison }) {
  const rows = c.latency.map((l) => ({ label: formatDur(l.fromMs), range: `${formatDur(l.fromMs)} – ${formatDur(l.toMs)}`, a: l.a, b: l.b }));
  if (!rows.length || rows.every((r) => !r.a && !r.b))
    return <div className="flex h-44 items-center justify-center rounded-md border border-dashed border-zinc-800 text-xs text-zinc-500">No latency data</div>;
  return (
    <div className="h-44">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} barGap={0} barCategoryGap="18%" margin={{ top: 4, right: 4, left: -12, bottom: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="label" {...AXIS_PROPS} interval="preserveStartEnd" minTickGap={12} />
          <YAxis {...AXIS_PROPS} width={44} tickFormatter={(v: number) => `${v}%`} />
          <Tooltip
            cursor={BAR_CURSOR}
            content={(p) => (
              <ChartTooltip
                props={p}
                format={(v) => `${v.toFixed(1)}% of requests`}
                title={(_l, payload) => (payload as { range?: string } | undefined)?.range ?? ''}
              />
            )}
          />
          <Bar dataKey="a" name={c.a.version} fill={A_COLOR} fillOpacity={0.75} radius={[2, 2, 0, 0]} isAnimationActive={false} />
          <Bar dataKey="b" name={c.b.version} fill={B_COLOR} fillOpacity={0.85} radius={[2, 2, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function EndpointTable({ c }: { c: DeploymentComparison }) {
  const [all, setAll] = useState(false);
  const list = all ? c.endpoints : c.endpoints.slice(0, 8);
  if (!c.endpoints.length) return null;
  return (
    <div>
      <div className="mb-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Endpoints · largest regressions first</div>
      <div className="overflow-x-auto rounded-md border border-zinc-800/80">
        <table className="w-full text-[13px]">
          <thead className="bg-zinc-900/60 text-left text-[11px] text-zinc-500">
            <tr>
              <th className="px-3 py-2 font-medium">Endpoint</th>
              <th className="px-3 py-2 text-right font-medium">Requests</th>
              <th className="px-3 py-2 text-right font-medium">Error rate</th>
              <th className="px-3 py-2 text-right font-medium">Δ</th>
              <th className="px-3 py-2 text-right font-medium">p95</th>
              <th className="px-3 py-2 text-right font-medium">Δ</th>
            </tr>
          </thead>
          <tbody>
            {list.map((e) => {
              const err = delta(e.a.errorRate, e.b.errorRate, 'lower', 'pp');
              const lat = delta(e.a.p95, e.b.p95, 'lower', 'pct');
              return (
                <tr key={e.resource} className="border-t border-zinc-800/60">
                  <td className="max-w-[22rem] truncate px-3 py-1.5 font-mono text-xs text-zinc-200" title={e.resource}>
                    {e.resource}
                  </td>
                  <td className="tabular px-3 py-1.5 text-right text-xs text-zinc-400">
                    {formatCompact(e.a.requests)} → <span className="text-zinc-200">{formatCompact(e.b.requests)}</span>
                  </td>
                  <td className="tabular px-3 py-1.5 text-right text-xs text-zinc-400">
                    {formatErrorRate(e.a.errorRate)} → <span className={errorRateClass(e.b.errorRate)}>{formatErrorRate(e.b.errorRate)}</span>
                  </td>
                  <td className={clsx('tabular px-3 py-1.5 text-right text-xs', err?.tone ?? 'text-zinc-600')}>{err?.text ?? '—'}</td>
                  <td className="tabular px-3 py-1.5 text-right text-xs text-zinc-400">
                    {formatDur(e.a.p95)} → <span className="text-zinc-200">{formatDur(e.b.p95)}</span>
                  </td>
                  <td className={clsx('tabular px-3 py-1.5 text-right text-xs', lat?.tone ?? 'text-zinc-600')}>{lat?.text ?? '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {c.endpoints.length > 8 && (
        <button type="button" onClick={() => setAll(!all)} className="mt-1.5 text-xs text-accent-300 hover:underline">
          {all ? 'Show fewer' : `Show all ${pluralize(c.endpoints.length, 'endpoint')}`}
        </button>
      )}
    </div>
  );
}

function IssueList({ title, empty, issues, tone }: { title: string; empty: string; issues: DeploymentIssue[]; tone: 'rose' | 'emerald' }) {
  return (
    <div className="min-w-0">
      <div className="mb-2 flex items-center gap-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
        <Bug className={clsx('size-3.5', tone === 'rose' ? 'text-rose-400' : 'text-emerald-400')} />
        {title}
        {issues.length > 0 && <span className="text-zinc-400">· {issues.length}</span>}
      </div>
      {issues.length === 0 ? (
        <div className="rounded-md border border-dashed border-zinc-800 px-3 py-3 text-xs text-zinc-500">{empty}</div>
      ) : (
        <ul className="divide-y divide-zinc-800/60 overflow-hidden rounded-md border border-zinc-800/80">
          {issues.slice(0, 8).map((i) => (
            <li key={i.id}>
              <Link to={`/apm/errors/${encodeURIComponent(i.id)}`} className="flex items-center gap-3 px-3 py-2 hover:bg-zinc-800/30">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-xs text-zinc-100">{i.type ?? 'Error'}</div>
                  <div className="truncate text-[11px] text-zinc-500">{i.message ?? '—'}</div>
                </div>
                <div className="shrink-0 text-right">
                  <div className="tabular text-xs text-zinc-300">{formatCompact(i.count)}×</div>
                  <div className="text-[11px] text-zinc-600">{relativeTime(i.firstSeen)}</div>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

