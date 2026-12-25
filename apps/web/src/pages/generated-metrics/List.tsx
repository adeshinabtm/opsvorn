// /generated-metrics: every generated metric with its source, filter, group-by, status, series,
// daily volume and a 24-hour sparkline.
import { Plus, Search, Sigma } from 'lucide-react';
import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { GENMETRIC_SOURCES, GENMETRIC_SOURCE_LABELS, genMetricMeasureLabel, type GenMetricListItem, type GenMetricSource } from '@shared/genmetrics';
import { EmptyState, ErrorState, LoadingState, PageHeader, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatCompact, formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useGenMetrics } from './api';
import { newGenMetricHref } from './links';
import { GroupByChips, KindBadge, SourceBadge, StatusBadge, UsageSparkline } from './parts';

type SourceFilter = 'all' | GenMetricSource;

const QUICK_STARTS: Array<{ title: string; description: string; href: string }> = [
  {
    title: 'Error logs by service',
    description: 'Count of logs with status:error, one series per service.',
    href: newGenMetricHref({ source: 'logs', query: 'status:error' }),
  },
  {
    title: 'Entry span latency',
    description: 'Distribution of entry span durations with p50 to p99.',
    href: newGenMetricHref({ source: 'spans', entryOnly: true }),
  },
  {
    title: 'Largest contentful paint by view',
    description: 'LCP of every RUM view, excluding synthetic sessions.',
    href: newGenMetricHref({ source: 'rum', rumEvent: 'view' }),
  },
];

function matches(m: GenMetricListItem, q: string): boolean {
  if (!q) return true;
  const needle = q.toLowerCase();
  return [m.name, m.query, m.description ?? '', m.owner ?? '', ...m.groupBy].some((s) => s.toLowerCase().includes(needle));
}

export default function GenMetricList() {
  useDocumentTitle('Generated metrics');
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const source = (GENMETRIC_SOURCES as readonly string[]).includes(params.get('source') ?? '') ? (params.get('source') as GenMetricSource) : 'all';
  const list = useGenMetrics();
  const setParam = (key: string, value: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value && value !== 'all') next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  const rows = useMemo(() => list.data ?? [], [list.data]);
  const visible = rows.filter((m) => (source === 'all' || m.source === source) && matches(m, q.trim()));
  const counts = useMemo(() => {
    const bySource: Record<GenMetricSource, number> = { logs: 0, spans: 0, rum: 0 };
    let series = 0;
    let events = 0;
    let overLimit = 0;
    let active = 0;
    for (const m of rows) {
      bySource[m.source]++;
      series += m.series;
      events += m.eventsPerDay;
      if (m.status === 'over_limit') overLimit++;
      if (m.enabled) active++;
    }
    return { bySource, series, events, overLimit, active };
  }, [rows]);

  const create = canEdit && (
    <ButtonLink to="/generated-metrics/new" variant="primary" icon={<Plus />}>
      New metric
    </ButtonLink>
  );

  return (
    <>
      <PageHeader
        icon={<Sigma />}
        title="Generated metrics"
        description="Count and measure 100% of ingested logs, spans and RUM events — before exclusion filters and sampling — as long-retention metrics you can graph, alert on and keep for months."
        actions={create}
      />
      {list.isLoading ? (
        <LoadingState />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : !rows.length ? (
        <Card>
          <EmptyState
            icon={<Sigma />}
            title="No generated metrics yet"
            description="Pick a source and a filter, choose what to measure and which tags to keep. Opsvorn counts every matching event as it arrives, even the ones your exclusion filters and sampling drop, and can backfill stored history."
            action={create}
          />
          {canEdit && (
            <div className="grid grid-cols-1 gap-3 border-t border-zinc-800/70 p-4 md:grid-cols-3">
              {QUICK_STARTS.map((s) => (
                <button
                  key={s.title}
                  type="button"
                  onClick={() => navigate(s.href)}
                  className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-left transition-colors hover:border-zinc-700 hover:bg-zinc-900/60"
                >
                  <div className="text-[13px] font-medium text-zinc-200">{s.title}</div>
                  <div className="mt-0.5 text-xs text-zinc-500">{s.description}</div>
                </button>
              ))}
            </div>
          )}
        </Card>
      ) : (
        <>
          <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Generated metrics" value={rows.length} icon={<Sigma />} sub={`${formatNumber(counts.active)} enabled`} />
            <Stat label="Series this hour" value={formatNumber(counts.series)} sub="Billed like custom metrics" />
            <Stat label="Events counted · 24h" value={formatCompact(counts.events)} sub="Before sampling and exclusion filters" />
            <Stat label="Over cardinality limit" value={counts.overLimit} tone={counts.overLimit ? 'amber' : 'neutral'} sub={counts.overLimit ? 'Extra groups fold into "other"' : 'Every group kept'} />
          </div>
          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 p-3">
              <SearchInput value={q} onChange={(v) => setParam('q', v)} placeholder="Search names, filters, tags or owners" className="sm:w-80" />
              <SegmentedControl<SourceFilter>
                size="sm"
                value={source}
                onChange={(v) => setParam('source', v)}
                options={[
                  { value: 'all', label: 'All', count: rows.length },
                  ...GENMETRIC_SOURCES.map((s) => ({ value: s, label: GENMETRIC_SOURCE_LABELS[s], count: counts.bySource[s] })),
                ]}
              />
              <span className="ml-auto text-xs text-zinc-500">
                {visible.length} of {rows.length}
              </span>
            </div>
            <Table>
              <THead>
                <TH>Metric</TH>
                <TH>Source</TH>
                <TH priority={3}>Filter</TH>
                <TH priority={2}>Group by</TH>
                <TH>Status</TH>
                <TH className="text-right">Series</TH>
                <TH className="text-right">Events / day</TH>
                <TH>Last 24h</TH>
              </THead>
              <tbody>
                {visible.map((m) => (
                  <TR key={m.id} onClick={() => navigate(`/generated-metrics/${m.id}`)}>
                    <TD className="max-w-[17rem]">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-mono text-xs text-zinc-100">{m.name}</span>
                        <KindBadge def={m} />
                      </div>
                      <div className="mt-0.5 truncate text-[11px] text-zinc-500">{m.description || genMetricMeasureLabel(m)}</div>
                    </TD>
                    <TD>
                      <SourceBadge source={m.source} />
                    </TD>
                    <TD priority={3} className="max-w-[15rem]">
                      {m.query.trim() ? (
                        <code className="block truncate font-mono text-[11px] text-zinc-300" title={m.query}>
                          {m.query}
                        </code>
                      ) : (
                        <span className="text-xs text-zinc-500">All {m.source === 'rum' ? 'events' : m.source}</span>
                      )}
                    </TD>
                    <TD priority={2} className="max-w-[12rem]">
                      <GroupByChips groupBy={m.groupBy} max={3} />
                    </TD>
                    <TD>
                      <StatusBadge status={m.status} />
                    </TD>
                    <TD className="text-right font-mono text-xs text-zinc-300 tabular-nums" title={`Limit ${pluralize(m.cardinalityLimit, 'group')} per hour`}>
                      {formatNumber(m.series)}
                    </TD>
                    <TD className="text-right font-mono text-xs text-zinc-300 tabular-nums">{formatCompact(m.eventsPerDay)}</TD>
                    <TD>
                      <UsageSparkline values={m.sparkline} width={80} />
                    </TD>
                  </TR>
                ))}
                {!visible.length && (
                  <tr>
                    <td colSpan={8}>
                      <EmptyState compact icon={<Search />} title="No generated metric matches" description="Try another search or source." />
                    </td>
                  </tr>
                )}
              </tbody>
            </Table>
          </Card>
        </>
      )}
    </>
  );
}
