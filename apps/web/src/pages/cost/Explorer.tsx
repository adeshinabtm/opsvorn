import { ArrowDownToLine, ChevronRight, Compass, Filter } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  COST_METRIC_HINTS,
  COST_METRIC_LABELS,
  COST_METRICS,
  COST_OTHER_KEY,
  costDimensionLabel,
  daysBetween,
  type CostFilter,
  type CostGranularity,
  type CostMetric,
  type CostQueryRequest,
} from '@shared/cost';
import { ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { MultiSelect, SegmentedControl, Select } from '../../components/form';
import { Button, Card } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { costApi, useCostQuery } from './api';
import {
  ChartLegend,
  CostChart,
  CostNav,
  Delta,
  FilterChips,
  FilterEditor,
  formatShare,
  money,
  NoCostData,
  RangePicker,
  readFilter,
  seriesColor,
  Sparkline,
  useCostRange,
  useDimensionOptions,
  type CostChartType,
} from './parts';

/** Where a click on a row of each dimension drills to next. */
const DRILL: Record<string, string[]> = {
  provider: ['service', 'usage_type', 'resource'],
  billing_account: ['account', 'service', 'usage_type', 'resource'],
  account: ['service', 'usage_type', 'resource'],
  service: ['usage_type', 'resource'],
  category: ['service', 'usage_type', 'resource'],
  region: ['service', 'usage_type', 'resource'],
  usage_type: ['resource'],
  charge_category: ['service', 'usage_type', 'resource'],
  pricing_category: ['service', 'usage_type', 'resource'],
  team: ['service', 'opsvorn_service', 'usage_type', 'resource'],
  opsvorn_service: ['service', 'usage_type', 'resource'],
};

function nextDimension(group: string, filter: CostFilter): string | null {
  const chain = DRILL[group] ?? (group.startsWith('tag:') ? ['service', 'usage_type', 'resource'] : []);
  return chain.find((d) => !(d in filter) && d !== group) ?? null;
}

const TOP_OPTIONS = ['5', '10', '20', '50'];
const CHART_TYPES: { value: CostChartType; label: string }[] = [
  { value: 'bars', label: 'Bars' },
  { value: 'area', label: 'Area' },
  { value: 'line', label: 'Lines' },
];

function writeFilter(p: URLSearchParams, filter: CostFilter) {
  for (const key of [...p.keys()]) if (key.startsWith('f.')) p.delete(key);
  for (const [dim, values] of Object.entries(filter)) for (const v of values) p.append(`f.${dim}`, v);
}

export default function Explorer() {
  useDocumentTitle('Cost explorer');
  const [params, setParams] = useSearchParams();
  const range = useCostRange('30d');
  const group = params.get('group') ?? 'service';
  const metricParam = params.get('metric') as CostMetric | null;
  const metric: CostMetric = metricParam && COST_METRICS.includes(metricParam) ? metricParam : 'effective';
  const span = daysBetween(range.from, range.to) + 1;
  const granParam = params.get('gran');
  const granularity: CostGranularity = granParam === 'month' || granParam === 'day' ? granParam : span > 120 ? 'month' : 'day';
  const chartParam = params.get('chart') as CostChartType | null;
  const chart: CostChartType = chartParam && CHART_TYPES.some((c) => c.value === chartParam) ? chartParam : 'bars';
  const top = TOP_OPTIONS.includes(params.get('top') ?? '') ? Number(params.get('top')) : 10;
  const filter = useMemo(() => readFilter(params), [params]);
  const [showFilters, setShowFilters] = useState(false);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const dimensionOptions = useDimensionOptions();

  const body: CostQueryRequest = { from: range.from, to: range.to, groupBy: group === 'none' ? null : group, filter, metric, granularity, limit: top };
  const query = useCostQuery(body, range.ready);
  const data = query.data;

  useEffect(() => setHidden(new Set()), [group]);

  const update = (fn: (p: URLSearchParams) => void) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        fn(n);
        return n;
      },
      { replace: true },
    );
  const setParam = (key: string, value: string | null, fallback?: string) => update((p) => (value === null || value === fallback ? p.delete(key) : p.set(key, value)));
  const setFilter = (f: CostFilter) => update((p) => writeFilter(p, f));

  const drill = (key: string) => {
    if (group === 'none' || key === COST_OTHER_KEY) return;
    const next = { ...filter, [group]: [key] };
    const dim = nextDimension(group, next);
    update((p) => {
      writeFilter(p, next);
      if (dim) p.set('group', dim);
    });
  };

  const [exporting, setExporting] = useState(false);
  const exportCsv = async () => {
    setExporting(true);
    try {
      const csv = await costApi.exportCsv({ ...body, limit: 100 });
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `opsvorn-cost-${range.from}-to-${range.to}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setExporting(false);
    }
  };

  const totals = useMemo(() => new Map((data?.series ?? []).map((s) => [s.key, s.total])), [data]);
  const filterCount = Object.keys(filter).length;
  const groupOptions = [{ value: 'none', label: 'No grouping', group: 'Dimensions' }, ...dimensionOptions];
  if (!groupOptions.some((o) => o.value === group)) groupOptions.push({ value: group, label: costDimensionLabel(group), group: 'Tags' });
  const empty = data && !data.series.length && !data.total && !filterCount;

  return (
    <>
      <PageHeader
        icon={<Compass />}
        title="Cost explorer"
        description="Slice spend by provider, account, service, team, Opsvorn service or any resource tag. Click a row to drill down."
        actions={
          <Button icon={<ArrowDownToLine />} onClick={exportCsv} loading={exporting} disabled={!data?.series.length}>
            Export CSV
          </Button>
        }
      />
      <CostNav />
      <Card className="mb-5 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <RangePicker range={range} />
          <div className="flex items-center gap-2">
            <span className="text-xs text-zinc-500">Group by</span>
            <MultiSelect single options={groupOptions} value={[group]} onChange={(v) => setParam('group', v[0] ?? 'service', 'service')} className="w-48" />
          </div>
          <Select
            aria-label="Top groups"
            className="w-28"
            value={String(top)}
            onChange={(e) => setParam('top', e.target.value, '10')}
            options={TOP_OPTIONS.map((t) => ({ value: t, label: `Top ${t}` }))}
          />
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <SegmentedControl
              size="sm"
              value={metric}
              onChange={(m) => setParam('metric', m, 'effective')}
              options={COST_METRICS.map((m) => ({ value: m, label: <span title={COST_METRIC_HINTS[m]}>{COST_METRIC_LABELS[m]}</span> }))}
            />
            <SegmentedControl
              size="sm"
              value={granularity}
              onChange={(g) => setParam('gran', g)}
              options={[
                { value: 'day', label: 'Daily' },
                { value: 'month', label: 'Monthly' },
              ]}
            />
            <SegmentedControl size="sm" value={chart} onChange={(c) => setParam('chart', c, 'bars')} options={CHART_TYPES} />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-zinc-800/70 pt-3">
          <Button size="sm" variant={showFilters ? 'secondary' : 'ghost'} icon={<Filter />} onClick={() => setShowFilters((s) => !s)}>
            Filters{filterCount ? ` (${filterCount})` : ''}
          </Button>
          <FilterChips filter={filter} onRemove={(dim) => setFilter(Object.fromEntries(Object.entries(filter).filter(([k]) => k !== dim)))} />
          {filterCount > 0 && (
            <button type="button" className="cursor-pointer text-xs text-zinc-500 hover:text-zinc-200" onClick={() => setFilter({})}>
              Clear all
            </button>
          )}
        </div>
        {showFilters && (
          <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
            <FilterEditor value={filter} onChange={setFilter} range={range} />
          </div>
        )}
      </Card>

      {query.error ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : !data ? (
        <LoadingState />
      ) : empty ? (
        <Card>
          <NoCostData />
        </Card>
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat
              label={`Total, ${COST_METRIC_LABELS[metric].toLowerCase()}`}
              value={money(data.total, data.currency)}
              sub={
                <>
                  <Delta value={data.total} previous={data.previousTotal} /> vs the previous {pluralize(span, 'day')}
                </>
              }
            />
            <Stat label="Average per day" value={money(data.total / Math.max(1, span), data.currency)} sub={pluralize(span, 'day')} />
            <Stat label="Previous period" value={money(data.previousTotal, data.currency)} sub="Same number of days before" />
            <Stat
              label="Groups"
              value={group === 'none' ? '—' : (data.series.filter((s) => s.key !== COST_OTHER_KEY).length + data.otherGroups).toLocaleString()}
              sub={group === 'none' ? 'No grouping' : data.otherGroups ? `${data.otherGroups} folded into Other` : costDimensionLabel(group)}
            />
          </div>

          <SectionCard
            title={group === 'none' ? 'Cost over time' : `Cost by ${costDimensionLabel(group).toLowerCase()}`}
            description={`${COST_METRIC_LABELS[metric]} cost per ${granularity === 'day' ? 'day' : 'month'}`}
            actions={query.isFetching ? <span className="text-xs text-zinc-500">Updating…</span> : undefined}
          >
            {data.series.length ? (
              <>
                <CostChart buckets={data.buckets} series={data.series} type={chart} granularity={data.granularity} currency={data.currency} height={300} hidden={hidden} />
                {group !== 'none' && (
                  <ChartLegend
                    series={data.series}
                    hidden={hidden}
                    totals={totals}
                    currency={data.currency}
                    onToggle={(key) =>
                      setHidden((h) => {
                        const n = new Set(h);
                        if (n.has(key)) n.delete(key);
                        else n.add(key);
                        return n;
                      })
                    }
                  />
                )}
              </>
            ) : (
              <div className="py-16 text-center text-xs text-zinc-500">No cost matches these filters in this range.</div>
            )}
          </SectionCard>

          {group !== 'none' && data.series.length > 0 && (
            <Card>
              <Table>
                <THead>
                  <TH>{costDimensionLabel(group)}</TH>
                  <TH className="text-right">Total</TH>
                  <TH className="text-right">Previous</TH>
                  <TH className="text-right">Change</TH>
                  <TH className="text-right">Share</TH>
                  <TH>Trend</TH>
                  <TH className="w-8" />
                </THead>
                <tbody>
                  {data.series.map((s, i) => {
                    const canDrill = s.key !== COST_OTHER_KEY;
                    return (
                      <TR key={s.key} onClick={canDrill ? () => drill(s.key) : undefined}>
                        <TD>
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="size-2.5 shrink-0 rounded-sm" style={{ background: seriesColor(i, s.key) }} />
                            <span className={s.key ? 'truncate text-zinc-100' : 'truncate text-zinc-500 italic'} title={s.key}>
                              {s.label || '(none)'}
                            </span>
                            {s.key === COST_OTHER_KEY && <span className="text-xs text-zinc-500">{pluralize(data.otherGroups, 'group')}</span>}
                          </div>
                        </TD>
                        <TD className="tabular text-right font-medium text-zinc-100">{money(s.total, data.currency)}</TD>
                        <TD className="tabular text-right text-zinc-400">{money(s.previous, data.currency)}</TD>
                        <TD className="text-right text-xs">
                          <Delta value={s.total} previous={s.previous} />
                        </TD>
                        <TD className="tabular text-right text-zinc-400">{data.total ? formatShare(s.total / data.total, 1) : '—'}</TD>
                        <TD>
                          <Sparkline values={s.values} color={seriesColor(i, s.key)} />
                        </TD>
                        <TD className="text-zinc-600">{canDrill && nextDimension(group, { ...filter, [group]: [s.key] }) && <ChevronRight className="size-4" />}</TD>
                      </TR>
                    );
                  })}
                </tbody>
              </Table>
            </Card>
          )}
          <p className="text-xs text-zinc-500">
            Amortized cost spreads commitments over the usage they cover; billed cost is the invoice; list cost is the on-demand price before discounts.{' '}
            {group === 'team' || group === 'opsvorn_service' ? 'Shared costs split by allocation rules count toward each target with its share.' : ''}
          </p>
        </div>
      )}
    </>
  );
}
