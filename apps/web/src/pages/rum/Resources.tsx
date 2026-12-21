// RUM resources: the API calls and assets pages loaded, by endpoint or by host, with call counts,
// failure rates, latency percentiles and size. Calls that carried a trace id link to the backend
// trace of the slowest one.
import { formatDuration, RUM_RESOURCE_KINDS, type RumResourceRow } from '@shared/rum';
import { clsx } from 'clsx';
import { ArrowLeftRight, Server, Waypoints, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { EmptyState, QueryState, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { Badge, Card } from '../../components/ui';
import { formatBytes, formatCompact, formatPct, titleCase } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useRumResources } from './api';
import { FilterSelect, RumGate, RumHeader, ShareBar, SortTH, traceHref, useParam, useRumQuery } from './common';

const SORTS = ['count', 'errors', 'errorRate', 'p50', 'p75', 'p95', 'p99', 'size'] as const;
type Sort = (typeof SORTS)[number];
const isSort = (v: string): v is Sort => (SORTS as readonly string[]).includes(v);

type GroupBy = 'endpoint' | 'host';

const KIND_OPTIONS = [{ value: 'api', label: 'API calls (fetch + XHR)' }, ...RUM_RESOURCE_KINDS.map((k) => ({ value: k, label: kindLabel(k) }))];

function kindLabel(kind: string): string {
  return kind === 'xhr' ? 'XHR' : kind === 'css' ? 'CSS' : titleCase(kind);
}

export default function RumResourcesPage() {
  useDocumentTitle('RUM resources');
  const { range, query } = useRumQuery();
  const [, setParams] = useSearchParams();
  const [rawGroup, setGroup] = useParam('groupBy', 'endpoint');
  const [kind, setKind] = useParam('kind', '');
  const [host, setHost] = useParam('host', '');
  const [rawSort, setSort] = useParam('sort', 'count');
  const [search, setSearch] = useParam('query', '');
  const [text, setText] = useState(search);
  const debounced = useDebounced(text, 300);
  useEffect(() => {
    if (debounced.trim() !== search) setSearch(debounced.trim());
    // Only the debounced input drives the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);

  const groupBy: GroupBy = rawGroup === 'host' ? 'host' : 'endpoint';
  const sort: Sort = isSort(rawSort) ? rawSort : 'count';
  const resources = useRumResources({ ...query, groupBy, kind, host, query: search, sort, limit: 500 });
  const byHost = groupBy === 'host';

  const openHost = (h: string) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        p.delete('groupBy');
        p.set('host', h);
        return p;
      },
      { replace: false },
    );

  const th = (k: Sort, label: string, title?: string) => <SortTH k={k} label={label} sort={sort} dir="desc" onSort={setSort} className="text-right" title={title} />;

  return (
    <div>
      <RumHeader tab="resources" range={range} />
      <RumGate>
        <Card className={clsx('transition-opacity', resources.isPlaceholderData && 'opacity-60')}>
          <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
            <SegmentedControl<GroupBy>
              size="sm"
              value={groupBy}
              onChange={(v) => setGroup(v)}
              options={[
                { value: 'endpoint', label: 'Endpoints', icon: <ArrowLeftRight /> },
                { value: 'host', label: 'Hosts', icon: <Server /> },
              ]}
            />
            <FilterSelect label="Type" value={kind} onChange={(v) => setKind(v || null)} all="All types" options={KIND_OPTIONS} />
            {host && (
              <button
                type="button"
                onClick={() => setHost(null)}
                title="Clear the host filter"
                className="focus-ring inline-flex h-7 max-w-72 cursor-pointer items-center gap-1.5 rounded-md border border-accent-500/50 bg-accent-500/10 px-2.5 text-xs text-zinc-50 hover:bg-accent-500/20"
              >
                <span className="text-accent-200">Host</span>
                <span className="truncate font-mono">{host}</span>
                <X className="size-3.5 shrink-0 text-accent-200" />
              </button>
            )}
            <SearchInput value={text} onChange={setText} placeholder={byHost ? 'Search hosts…' : 'Search endpoints or hosts…'} className="ml-auto w-full sm:w-72" />
          </div>
          <QueryState query={resources}>
            {(data) =>
              data.resources.length === 0 ? (
                <EmptyState
                  compact
                  icon={<ArrowLeftRight />}
                  title={search || kind || host ? 'No matching resources' : 'No resources in this time range'}
                  description={
                    search || kind || host
                      ? 'Clear the search or filters to see everything that loaded.'
                      : 'Resources are recorded as pages load assets and call APIs. Widen the time range or clear the filters.'
                  }
                />
              ) : (
                <Table>
                  <THead>
                    <TH>{byHost ? 'Host' : 'Endpoint'}</TH>
                    {th('count', byHost ? 'Requests' : 'Calls')}
                    {th('errors', 'Errors', 'Responses with status ≥ 400, or requests that failed outright')}
                    {th('errorRate', 'Error rate')}
                    {th('p50', 'p50', 'Duration, 50th percentile')}
                    {th('p75', 'p75', 'Duration, 75th percentile')}
                    {th('p95', 'p95', 'Duration, 95th percentile')}
                    {th('p99', 'p99', 'Duration, 99th percentile')}
                    {th('size', 'Avg size', 'Average transfer size')}
                    <TH className="text-right" title="Calls linked to a backend trace; the link opens the slowest one">
                      Traces
                    </TH>
                  </THead>
                  <tbody>
                    {data.resources.map((r) => (
                      <ResourceRow key={`${r.host}|${r.name}|${r.kind}`} r={r} byHost={byHost} onOpenHost={() => openHost(r.host)} />
                    ))}
                  </tbody>
                </Table>
              )
            }
          </QueryState>
          {resources.data && resources.data.resources.length >= 500 && (
            <p className="border-t border-zinc-800/70 px-4 py-2.5 text-xs text-zinc-500">Showing the 500 busiest; search or filter to narrow down.</p>
          )}
        </Card>
      </RumGate>
    </div>
  );
}

function ResourceRow({ r, byHost, onOpenHost }: { r: RumResourceRow; byHost: boolean; onOpenHost: () => void }) {
  const api = r.kind === 'fetch' || r.kind === 'xhr';
  const [method, ...rest] = api ? r.name.split(' ') : [];
  const path = api && rest.length ? rest.join(' ') : r.name;
  return (
    <TR onClick={byHost ? onOpenHost : undefined}>
      <TD className="max-w-[28rem] min-w-56">
        {byHost ? (
          <span className="flex min-w-0 items-center gap-2">
            <Server className="size-3.5 shrink-0 text-zinc-500" />
            <span className="truncate font-mono text-xs text-zinc-100" title={r.host}>
              {r.host || '(unknown host)'}
            </span>
          </span>
        ) : (
          <>
            <span className="flex min-w-0 items-center gap-1.5">
              {api && method && <span className="shrink-0 font-mono text-[11px] font-semibold text-sky-300">{method}</span>}
              <span className="truncate font-mono text-xs text-zinc-100" title={r.name}>
                {path || '/'}
              </span>
              <Badge tone={api ? 'sky' : 'neutral'} className="shrink-0">
                {kindLabel(r.kind)}
              </Badge>
            </span>
            <span className="mt-0.5 block truncate text-[11px] text-zinc-500">{r.host || '(unknown host)'}</span>
          </>
        )}
      </TD>
      <TD className="tabular text-right text-zinc-200">{formatCompact(r.count)}</TD>
      <TD className={clsx('tabular text-right', r.errors ? 'text-rose-300' : 'text-zinc-600')}>{formatCompact(r.errors)}</TD>
      <TD className="text-right">
        <span className={clsx('tabular', r.errorRate > 0 ? 'text-rose-300' : 'text-zinc-600')}>{formatPct(r.errorRate * 100, 1)}</span>
        {r.errorRate > 0 && <ShareBar value={r.errorRate} color="bg-rose-400/70" className="mt-1 ml-auto w-16" />}
      </TD>
      <TD className="tabular text-right text-zinc-400">{formatDuration(r.p50)}</TD>
      <TD className="tabular text-right font-medium text-zinc-100">{formatDuration(r.p75)}</TD>
      <TD className="tabular text-right text-zinc-400">{formatDuration(r.p95)}</TD>
      <TD className="tabular text-right text-zinc-400">{formatDuration(r.p99)}</TD>
      <TD className="tabular text-right text-zinc-400">{formatBytes(r.avgSize)}</TD>
      <TD className="text-right whitespace-nowrap">
        {r.sampleTraceId ? (
          <Link
            to={traceHref(r.sampleTraceId)}
            onClick={(e) => e.stopPropagation()}
            title="Open the trace of the slowest traced call"
            className="tabular inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200"
          >
            <Waypoints className="size-3.5" />
            {formatCompact(r.traced)}
          </Link>
        ) : (
          <span className="tabular text-xs text-zinc-600">{formatCompact(r.traced)}</span>
        )}
      </TD>
    </TR>
  );
}
