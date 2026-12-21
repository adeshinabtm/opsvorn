// RUM performance overview: Core Web Vitals (p75 with rating shares), traffic and error totals,
// p75 trends, the slowest views and breakdowns by browser, device, OS, country and version.
import { formatDuration, formatVital, type RumBreakdown, type RumPerformance, type RumViewRow, VITAL_BY_KEY, VITALS, type VitalKey, vitalRating } from '@shared/rum';
import { clsx } from 'clsx';
import { ArrowRight, Bug, Eye, Frown, Gauge, Timer, UsersRound } from 'lucide-react';
import { Link } from 'react-router';
import { EmptyState, QueryState, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, Card, Spinner } from '../../components/ui';
import { formatCompact, formatPct } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { type RumParams, useRumBreakdown, useRumPerformance } from './api';
import {
  DimensionValue,
  type FilterKey,
  isBreakdown,
  loadingRating,
  RATING_META,
  RatingBar,
  RumGate,
  RumHeader,
  ShareBar,
  useParam,
  useRumHref,
  useRumQuery,
  VitalValue,
  vitalThresholdText,
} from './common';

export default function RumPerformancePage() {
  useDocumentTitle('RUM performance');
  const { range, query, filters, setFilter, clearFilters } = useRumQuery();
  const filtered = Object.keys(filters).some((k) => k !== 'synthetics');
  return (
    <div>
      <RumHeader tab="performance" range={range} />
      <RumGate>
        <Overview query={query} range={range} filtered={filtered} setFilter={setFilter} clearFilters={() => clearFilters()} />
      </RumGate>
    </div>
  );
}

type Metric = 'loading' | VitalKey;

const METRICS: Array<{ value: Metric; label: string }> = [
  { value: 'loading', label: 'Loading' },
  { value: 'lcp', label: 'LCP' },
  { value: 'fcp', label: 'FCP' },
  { value: 'ttfb', label: 'TTFB' },
  { value: 'inp', label: 'INP' },
  { value: 'cls', label: 'CLS' },
];
const isMetric = (v: string): v is Metric => METRICS.some((m) => m.value === v);

function Overview({
  query,
  range,
  filtered,
  setFilter,
  clearFilters,
}: {
  query: RumParams;
  range: { from: number; to: number; setAbsolute: (from: number, to: number) => void };
  filtered: boolean;
  setFilter: (k: FilterKey, v: string | null) => void;
  clearFilters: () => void;
}) {
  const perf = useRumPerformance(query);
  const href = useRumHref();
  return (
    <QueryState query={perf}>
      {(data) =>
        data.views === 0 && data.sessions === 0 && data.errors === 0 ? (
          <Card>
            <EmptyState
              icon={<Gauge />}
              title="No page views in this time range"
              description={filtered ? 'Nothing matches the current filters. Clear them or pick a wider time range.' : 'Pick a wider time range, or check that the snippet is installed on your pages.'}
              action={
                filtered ? (
                  <Button onClick={clearFilters}>Clear filters</Button>
                ) : (
                  <Link to="/rum/apps" className="text-xs text-accent-300 hover:text-accent-200">
                    Open the setup guide
                  </Link>
                )
              }
            />
          </Card>
        ) : (
          <div className={clsx('flex flex-col gap-4 transition-opacity', perf.isPlaceholderData && 'opacity-60')}>
            <VitalCards data={data} href={href} />
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
              <Stat label="Sessions" icon={<UsersRound />} value={formatCompact(data.sessions)} sub={`${formatCompact(data.views)} page views`} to={href('/rum/sessions')} />
              <Stat
                label="Loading time · p75"
                icon={<Timer />}
                value={formatDuration(data.loading.p75)}
                sub={`p50 ${formatDuration(data.loading.p50)} · p90 ${formatDuration(data.loading.p90)}`}
                tone={loadingTone(data.loading.p75)}
              />
              <Stat label="Page views" icon={<Eye />} value={formatCompact(data.views)} sub={`${data.sessions ? (data.views / data.sessions).toFixed(1) : '0'} per session`} to={href('/rum/views')} />
              <Stat
                label="Errors"
                icon={<Bug />}
                value={formatCompact(data.errors)}
                sub={`${formatPct(data.errorSessionRate * 100, 1)} of sessions had errors`}
                tone={data.errors ? 'rose' : 'neutral'}
                to={href('/rum/errors')}
              />
              <Stat
                label="Frustration signals"
                icon={<Frown />}
                value={formatCompact(data.frustrations)}
                sub="Rage and error clicks"
                tone={data.frustrations ? 'amber' : 'neutral'}
                to={href('/rum/sessions', { hasFrustration: 'true' })}
              />
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <MetricTrend data={data} range={range} />
              <Card>
                <div className="flex items-center justify-between gap-3 border-b border-zinc-800/70 px-4 py-3">
                  <div>
                    <h3 className="text-[13px] font-semibold text-zinc-100">Traffic and errors</h3>
                    <p className="mt-0.5 text-xs text-zinc-500">Page views and errors per {stepLabel(data.step)}</p>
                  </div>
                </div>
                <div className="p-3 pt-4">
                  <TimeseriesChart
                    type="bars"
                    height={220}
                    from={range.from}
                    to={range.to}
                    onZoom={range.setAbsolute}
                    syncId="rum-perf"
                    legend="always"
                    series={[
                      { key: 'views', label: 'Page views', color: '#818cf8', points: data.trend.map((p) => [p.t, p.views]) },
                      { key: 'errors', label: 'Errors', color: '#fb7185', points: data.trend.map((p) => [p.t, p.errors]) },
                    ]}
                  />
                </div>
              </Card>
            </div>
            <SlowestViews views={data.slowestViews} onPick={(route) => setFilter('view', route)} href={href} />
            <Breakdowns query={query} setFilter={setFilter} />
          </div>
        )
      }
    </QueryState>
  );
}

function loadingTone(ms: number | null): 'emerald' | 'amber' | 'rose' | 'neutral' {
  const rating = loadingRating(ms);
  return rating === 'good' ? 'emerald' : rating === 'needs_improvement' ? 'amber' : rating === 'poor' ? 'rose' : 'neutral';
}

function stepLabel(ms: number): string {
  if (ms % 86_400_000 === 0) return ms === 86_400_000 ? 'day' : `${ms / 86_400_000} days`;
  if (ms % 3_600_000 === 0) return ms === 3_600_000 ? 'hour' : `${ms / 3_600_000} hours`;
  if (ms % 60_000 === 0) return ms === 60_000 ? 'minute' : `${ms / 60_000} minutes`;
  return `${Math.round(ms / 1000)} seconds`;
}

// ------------------------------------------------------------------------------------- vitals

function VitalCards({ data, href }: { data: RumPerformance; href: (path: string, o?: Record<string, string>) => string }) {
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      {data.vitals.map((v) => {
        const def = VITAL_BY_KEY[v.key];
        const rating = vitalRating(v.key, v.p75);
        const meta = rating ? RATING_META[rating] : null;
        return (
          <Link
            key={v.key}
            to={href('/rum/views', { sort: v.key })}
            title={`${def.title}: ${def.description} ${vitalThresholdText(v.key)}. Open views sorted by ${def.label}.`}
            className="group flex flex-col rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4 shadow-sm shadow-black/20 transition-colors hover:border-zinc-700 hover:bg-zinc-900/70"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-zinc-300">{def.label}</span>
              {meta ? (
                <Badge tone={meta.tone} className="max-sm:hidden">
                  {meta.label}
                </Badge>
              ) : (
                <Badge tone="neutral">No data</Badge>
              )}
            </div>
            <div className="mt-0.5 truncate text-[11px] text-zinc-500">{def.title}</div>
            <div className={clsx('tabular mt-3 text-[26px] leading-none font-semibold tracking-tight', meta ? meta.text : 'text-zinc-600')}>{formatVital(v.key, v.p75)}</div>
            <div className="mt-1.5 text-[11px] text-zinc-500">
              p75 · {formatCompact(v.count)} {v.count === 1 ? 'view' : 'views'}
            </div>
            <RatingBar good={v.good} needsImprovement={v.needsImprovement} poor={v.poor} className="mt-3" />
            <div className="tabular mt-1.5 flex justify-between text-[10px]">
              <span className="text-emerald-300/90" title="Good">
                {pctText(v.good, v.count)}
              </span>
              <span className="text-amber-300/90" title="Needs improvement">
                {pctText(v.needsImprovement, v.count)}
              </span>
              <span className="text-rose-300/90" title="Poor">
                {pctText(v.poor, v.count)}
              </span>
            </div>
          </Link>
        );
      })}
    </div>
  );
}

const pctText = (share: number, count: number) => (count ? `${Math.round(share * 100)}%` : '—');

function MetricTrend({ data, range }: { data: RumPerformance; range: { from: number; to: number; setAbsolute: (from: number, to: number) => void } }) {
  const [raw, setMetric] = useParam('metric', 'lcp');
  const metric: Metric = isMetric(raw) ? raw : 'lcp';
  const def = metric === 'loading' ? null : VITAL_BY_KEY[metric];
  const format = (v: number) => (def ? formatVital(def.key, v) : formatDuration(v));
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/70 px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-zinc-100">{def ? `${def.title} · p75` : 'Loading time · p75'}</h3>
          <p className="mt-0.5 truncate text-xs text-zinc-500">{def ? vitalThresholdText(def.key) : 'Until the page is visually complete and idle (initial loads and route changes)'}</p>
        </div>
        <SegmentedControl size="sm" options={METRICS} value={metric} onChange={(v) => setMetric(v)} />
      </div>
      <div className="p-3 pt-4">
        <TimeseriesChart
          type="line"
          height={220}
          from={range.from}
          to={range.to}
          onZoom={range.setAbsolute}
          syncId="rum-perf"
          format={format}
          legend="none"
          thresholds={
            def
              ? [
                  { value: def.good, label: 'good', color: RATING_META.good.color },
                  { value: def.poor, label: 'poor', color: RATING_META.poor.color },
                ]
              : undefined
          }
          series={[{ key: metric, label: def ? `${def.label} p75` : 'Loading p75', color: '#818cf8', points: data.trend.map((p) => [p.t, p[metric]]) }]}
        />
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------------------------- slowest views

function SlowestViews({ views, onPick, href }: { views: RumViewRow[]; onPick: (route: string) => void; href: (path: string, o?: Record<string, string>) => string }) {
  return (
    <Card>
      <div className="flex items-center justify-between gap-3 border-b border-zinc-800/70 px-4 py-3">
        <div>
          <h3 className="text-[13px] font-semibold text-zinc-100">Slowest views</h3>
          <p className="mt-0.5 text-xs text-zinc-500">By p75 loading time. Click a view to focus the overview on it.</p>
        </div>
        <Link to={href('/rum/views', { sort: 'loading' })} className="inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
          All views <ArrowRight className="size-3.5" />
        </Link>
      </div>
      {views.length === 0 ? (
        <EmptyState compact icon={<Timer />} title="No loading times measured" description="Loading times are measured for initial page loads and route changes." />
      ) : (
        <Table>
          <THead>
            <TH>View</TH>
            <TH className="text-right">Views</TH>
            <TH className="text-right">Loading p75</TH>
            {VITALS.slice(0, 3).map((v) => (
              <TH key={v.key} className="text-right">
                {v.label} p75
              </TH>
            ))}
            <TH className="text-right">Errors</TH>
          </THead>
          <tbody>
            {views.map((v) => (
              <TR key={v.route} onClick={() => onPick(v.route)}>
                <TD className="max-w-96">
                  <span className="block truncate font-mono text-xs text-zinc-100" title={v.route}>
                    {v.route}
                  </span>
                </TD>
                <TD className="tabular text-right text-zinc-300">{formatCompact(v.views)}</TD>
                <TD className={clsx('tabular text-right font-medium', toneText(loadingTone(v.loading.p75)))}>{formatDuration(v.loading.p75)}</TD>
                {VITALS.slice(0, 3).map((def) => (
                  <TD key={def.key} className="text-right">
                    <VitalValue k={def.key} value={v.vitals[def.key]?.p75} />
                  </TD>
                ))}
                <TD className={clsx('tabular text-right', v.errors ? 'text-rose-300' : 'text-zinc-600')}>{formatCompact(v.errors)}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function toneText(tone: 'emerald' | 'amber' | 'rose' | 'neutral') {
  return { emerald: 'text-emerald-300', amber: 'text-amber-300', rose: 'text-rose-300', neutral: 'text-zinc-500' }[tone];
}

// ------------------------------------------------------------------------------------- breakdowns

const BREAKDOWN_TABS: Array<{ value: RumBreakdown; label: string }> = [
  { value: 'browser', label: 'Browser' },
  { value: 'device', label: 'Device' },
  { value: 'os', label: 'OS' },
  { value: 'country', label: 'Country' },
  { value: 'version', label: 'Version' },
];

function Breakdowns({ query, setFilter }: { query: RumParams; setFilter: (k: FilterKey, v: string | null) => void }) {
  const [raw, setBy] = useParam('by', 'browser');
  const by: RumBreakdown = isBreakdown(raw) && raw !== 'view' && raw !== 'env' ? raw : 'browser';
  const res = useRumBreakdown({ ...query, by, limit: 15 });
  const rows = res.data?.by === by ? res.data.rows : undefined;
  const total = rows?.reduce((s, r) => s + r.views, 0) ?? 0;
  const label = BREAKDOWN_TABS.find((t) => t.value === by)!.label;
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/70 px-4 py-3">
        <div>
          <h3 className="text-[13px] font-semibold text-zinc-100">Breakdown</h3>
          <p className="mt-0.5 text-xs text-zinc-500">Page views and p75 performance by {label.toLowerCase()}. Click a row to filter by it.</p>
        </div>
        <div className="flex items-center gap-2">
          {res.isFetching && <Spinner className="size-3.5" />}
          <SegmentedControl size="sm" options={BREAKDOWN_TABS} value={by} onChange={(v) => setBy(v)} />
        </div>
      </div>
      {!rows ? (
        <div className="flex h-40 items-center justify-center">
          <Spinner />
        </div>
      ) : rows.length === 0 ? (
        <EmptyState compact icon={<Gauge />} title={`No page views by ${label.toLowerCase()}`} />
      ) : (
        <Table>
          <THead>
            <TH>{label}</TH>
            <TH className="w-48">Page views</TH>
            <TH className="text-right">Sessions</TH>
            <TH className="text-right">Errors</TH>
            <TH className="text-right">Loading p75</TH>
            <TH className="text-right">LCP p75</TH>
            <TH className="text-right">INP p75</TH>
            <TH className="text-right">CLS p75</TH>
          </THead>
          <tbody>
            {rows.map((r) => (
              <TR key={r.value || '(unknown)'} onClick={r.value ? () => setFilter(by, r.value) : undefined}>
                <TD className="max-w-72 truncate text-zinc-100">
                  <DimensionValue dim={by} value={r.value} />
                </TD>
                <TD>
                  <div className="flex items-center gap-2">
                    <span className="tabular w-12 shrink-0 text-right text-zinc-300">{formatCompact(r.views)}</span>
                    <ShareBar value={total ? r.views / total : 0} className="w-24" />
                    <span className="tabular text-[11px] text-zinc-500">{total ? Math.round((r.views / total) * 100) : 0}%</span>
                  </div>
                </TD>
                <TD className="tabular text-right text-zinc-300">{formatCompact(r.sessions)}</TD>
                <TD className={clsx('tabular text-right', r.errors ? 'text-rose-300' : 'text-zinc-600')}>{formatCompact(r.errors)}</TD>
                <TD className={clsx('tabular text-right', toneText(loadingTone(r.loadingP75)))}>{formatDuration(r.loadingP75)}</TD>
                <TD className="text-right">
                  <VitalValue k="lcp" value={r.lcpP75} />
                </TD>
                <TD className="text-right">
                  <VitalValue k="inp" value={r.inpP75} />
                </TD>
                <TD className="text-right">
                  <VitalValue k="cls" value={r.clsP75} />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
