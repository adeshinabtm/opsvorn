// RUM views explorer: every view route with traffic, time spent, loading-time percentiles and the
// p75 of each vital, sortable. A row opens the performance overview filtered to that view.
import { formatDuration, type RumViewRow, VITALS } from '@shared/rum';
import { clsx } from 'clsx';
import { Flame, LayoutList } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { EmptyState, QueryState, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Card } from '../../components/ui';
import { formatCompact } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useRumViews } from './api';
import { RatingBar, RumGate, RumHeader, SortTH, useParam, useRumHref, useRumQuery, VitalValue } from './common';

const SORTS = ['views', 'sessions', 'errors', 'timeSpent', 'loading', 'lcp', 'inp', 'cls', 'fcp', 'ttfb'] as const;
type Sort = (typeof SORTS)[number];
const isSort = (v: string): v is Sort => (SORTS as readonly string[]).includes(v);

export default function RumViewsPage() {
  useDocumentTitle('RUM views');
  const { range, query } = useRumQuery();
  const [rawSort, setSort] = useParam('sort', 'views');
  const [rawDir, setDir] = useParam('dir', 'desc');
  const sort: Sort = isSort(rawSort) ? rawSort : 'views';
  const dir = rawDir === 'asc' ? 'asc' : 'desc';
  const [search, setSearch] = useState('');
  const views = useRumViews({ ...query, sort, dir, limit: 500 });
  const navigate = useNavigate();
  const href = useRumHref();

  const onSort = (k: Sort) => {
    if (k === sort) setDir(dir === 'desc' ? 'asc' : 'desc');
    else {
      setSort(k);
      setDir('desc');
    }
  };
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const list = views.data?.views ?? [];
    return needle ? list.filter((v) => v.route.toLowerCase().includes(needle)) : list;
  }, [views.data, search]);

  const th = (k: Sort, label: string, title?: string, priority?: 2 | 3) => (
    <SortTH k={k} label={label} sort={sort} dir={dir} onSort={onSort} className="text-right" title={title} priority={priority} />
  );

  return (
    <div>
      <RumHeader tab="views" range={range} />
      <RumGate>
        <Card className={clsx('transition-opacity', views.isPlaceholderData && 'opacity-60')}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/70 px-4 py-3">
            <div>
              <h3 className="text-[13px] font-semibold text-zinc-100">Views</h3>
              <p className="mt-0.5 text-xs text-zinc-500">
                Routes with ids collapsed (<span className="font-mono">/product/?</span>). Loading time percentiles and p75 vitals; click a view to open its
                performance.
              </p>
            </div>
            <SearchInput value={search} onChange={setSearch} placeholder="Filter routes…" />
          </div>
          <QueryState query={views}>
            {(data) =>
              data.views.length === 0 ? (
                <EmptyState compact icon={<LayoutList />} title="No page views in this time range" description="Widen the time range or clear the filters." />
              ) : rows.length === 0 ? (
                <EmptyState compact icon={<LayoutList />} title="No matching routes" description={`Nothing matches “${search}”.`} />
              ) : (
                <Table>
                  <THead>
                    <TH>View</TH>
                    {th('views', 'Views')}
                    {th('sessions', 'Sessions', undefined, 3)}
                    {th('timeSpent', 'Time spent', 'Average time spent on the view', 2)}
                    <TH className="text-right max-2xl:hidden" title="Loading time, 50th percentile">
                      Load p50
                    </TH>
                    {th('loading', 'Load p75', 'Loading time, 75th percentile')}
                    <TH priority={3} className="text-right" title="Loading time, 90th percentile">
                      p90
                    </TH>
                    <TH className="text-right max-2xl:hidden" title="Loading time, 99th percentile">
                      p99
                    </TH>
                    {VITALS.map((v) => th(v.key, v.label, `${v.title}, 75th percentile`))}
                    {th('errors', 'Errors')}
                  </THead>
                  <tbody>
                    {rows.map((v) => (
                      <ViewRow key={v.route} v={v} heatmap={href('/rum/replay/heatmaps', { view: v.route })} onOpen={() => navigate(href('/rum', { view: v.route }))} />
                    ))}
                  </tbody>
                </Table>
              )
            }
          </QueryState>
        </Card>
      </RumGate>
    </div>
  );
}

function ViewRow({ v, heatmap, onOpen }: { v: RumViewRow; heatmap: string; onOpen: () => void }) {
  const lcp = v.vitals.lcp;
  return (
    <TR onClick={onOpen}>
      <TD className="max-w-80 min-w-48">
        <span className="block truncate font-mono text-xs text-zinc-100" title={v.route}>
          {v.route}
        </span>
        <div className="mt-1.5 flex items-center gap-3">
          {lcp.count > 0 && <RatingBar good={lcp.good} needsImprovement={lcp.needsImprovement} poor={lcp.poor} className="w-28" />}
          <Link
            to={heatmap}
            onClick={(e) => e.stopPropagation()}
            title="Click and scroll heatmaps of this view, from session replays"
            className="focus-ring inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-accent-300"
          >
            <Flame className="size-3" />
            Heatmap
          </Link>
        </div>
      </TD>
      <TD className="tabular text-right text-zinc-200">{formatCompact(v.views)}</TD>
      <TD priority={3} className="tabular text-right text-zinc-400">{formatCompact(v.sessions)}</TD>
      <TD priority={2} className="tabular text-right whitespace-nowrap text-zinc-400">{formatDuration(v.avgTimeSpent)}</TD>
      <TD className="tabular text-right whitespace-nowrap text-zinc-400 max-2xl:hidden">{formatDuration(v.loading.p50)}</TD>
      <TD className="tabular text-right font-medium whitespace-nowrap text-zinc-100">{formatDuration(v.loading.p75)}</TD>
      <TD priority={3} className="tabular text-right whitespace-nowrap text-zinc-400">{formatDuration(v.loading.p90)}</TD>
      <TD className="tabular text-right whitespace-nowrap text-zinc-400 max-2xl:hidden">{formatDuration(v.loading.p99)}</TD>
      {VITALS.map((def) => (
        <TD key={def.key} className="text-right whitespace-nowrap">
          <VitalValue k={def.key} value={v.vitals[def.key].p75} />
        </TD>
      ))}
      <TD className={clsx('tabular text-right', v.errors ? 'text-rose-300' : 'text-zinc-600')}>{formatCompact(v.errors)}</TD>
    </TR>
  );
}
