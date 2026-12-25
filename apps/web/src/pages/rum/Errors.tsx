// RUM error tracking: browser errors grouped into issues by fingerprint, with occurrences in the
// selected range, a sparkline, affected sessions and triage status.
import { RUM_ERROR_SOURCES, type RumIssue } from '@shared/rum';
import { clsx } from 'clsx';
import { Bug, CircleCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { EmptyState, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { Badge, Card } from '../../components/ui';
import { formatCompact } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useRumIssues } from './api';
import { FilterSelect, RumGate, RumHeader, SOURCE_LABELS, SortTH, Sparkline, STATUS_META, useBackState, useParam, useRumHref, useRumQuery } from './common';

const STATUSES = ['open', 'resolved', 'ignored', 'all'] as const;
type StatusFilter = (typeof STATUSES)[number];
const SORTS = ['count', 'sessions', 'last', 'first'] as const;
type Sort = (typeof SORTS)[number];

export default function RumErrorsPage() {
  useDocumentTitle('RUM errors');
  const { range, query } = useRumQuery();
  const [rawStatus, setStatus] = useParam('status', 'open');
  const [source, setSource] = useParam('source', '');
  const [rawSort, setSort] = useParam('sort', 'count');
  const [search, setSearch] = useParam('query', '');
  const [text, setText] = useState(search);
  const debounced = useDebounced(text, 300);
  useEffect(() => {
    if (debounced.trim() !== search) setSearch(debounced.trim());
    // Only the debounced input drives the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);

  const status: StatusFilter = (STATUSES as readonly string[]).includes(rawStatus) ? (rawStatus as StatusFilter) : 'open';
  const sort: Sort = (SORTS as readonly string[]).includes(rawSort) ? (rawSort as Sort) : 'count';
  const issues = useRumIssues({ ...query, status, source, query: search, sort, limit: 200 });
  const navigate = useNavigate();
  const href = useRumHref();
  const here = useBackState();
  const th = (k: Sort, label: string, className = 'text-right', title?: string, priority?: 2 | 3) => (
    <SortTH k={k} label={label} sort={sort} dir="desc" onSort={setSort} className={className} title={title} priority={priority} />
  );

  return (
    <div>
      <RumHeader tab="errors" range={range} />
      <RumGate>
        <Card className={clsx('transition-opacity', issues.isPlaceholderData && 'opacity-60')}>
          <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
            <SegmentedControl
              size="sm"
              value={status}
              onChange={(v) => setStatus(v)}
              options={[
                { value: 'open', label: 'Open' },
                { value: 'resolved', label: 'Resolved' },
                { value: 'ignored', label: 'Ignored' },
                { value: 'all', label: 'All' },
              ]}
            />
            <FilterSelect
              label="Source"
              value={source}
              onChange={(v) => setSource(v || null)}
              all="All sources"
              options={RUM_ERROR_SOURCES.map((s) => ({ value: s, label: SOURCE_LABELS[s] ?? s }))}
            />
            <SearchInput value={text} onChange={setText} placeholder="Search message, type or culprit…" className="ml-auto w-full sm:w-72" />
          </div>
          <QueryState query={issues}>
            {(data) =>
              data.issues.length === 0 ? (
                <EmptyState
                  compact
                  icon={status === 'open' && !search && !source ? <CircleCheck /> : <Bug />}
                  title={status === 'open' && !search && !source ? 'No open errors in this time range' : 'No matching errors'}
                  description={
                    status === 'open' && !search && !source
                      ? 'Uncaught exceptions, unhandled rejections, console errors and failed requests appear here, grouped into issues.'
                      : 'Try another status, source or search, or widen the time range.'
                  }
                />
              ) : (
                <Table>
                  <THead>
                    <TH>Error</TH>
                    <TH priority={2} className="max-md:hidden">Trend</TH>
                    {th('count', 'Events', 'text-right', 'Occurrences in the time range')}
                    {th('sessions', 'Sessions', 'text-right', 'Affected sessions in the time range')}
                    {th('last', 'Last seen', 'text-right')}
                    {th('first', 'First seen', 'text-right max-lg:hidden', undefined, 3)}
                    <TH className="text-right">Status</TH>
                  </THead>
                  <tbody>
                    {data.issues.map((issue) => (
                      <IssueRow key={issue.id} issue={issue} onOpen={() => navigate(href(`/rum/errors/${issue.id}`), { state: here })} />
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

function IssueRow({ issue, onOpen }: { issue: RumIssue; onOpen: () => void }) {
  const meta = STATUS_META[issue.status];
  return (
    <TR onClick={onOpen}>
      <TD className="max-w-[36rem] min-w-64">
        <div className="flex items-center gap-2">
          <span className="truncate font-mono text-xs font-semibold text-rose-300">{issue.type}</span>
          <Badge tone="neutral" className="shrink-0">
            {SOURCE_LABELS[issue.source] ?? issue.source}
          </Badge>
        </div>
        <div className="mt-0.5 truncate text-[13px] text-zinc-100" title={issue.message}>
          {issue.message || '(no message)'}
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
          {issue.culprit && (
            <span className="truncate font-mono" title={issue.culprit}>
              {issue.culprit}
            </span>
          )}
          {issue.culprit && <span className="text-zinc-700">·</span>}
          <span className="shrink-0">{issue.appName}</span>
          {issue.lastVersion && <span className="shrink-0 text-zinc-600">v{issue.lastVersion}</span>}
        </div>
      </TD>
      <TD priority={2} className="max-md:hidden">
        <Sparkline values={issue.sparkline} />
      </TD>
      <TD className="tabular text-right font-medium text-zinc-100">{formatCompact(issue.count)}</TD>
      <TD className="tabular text-right text-zinc-300">{formatCompact(issue.sessions)}</TD>
      <TD className="text-right text-xs whitespace-nowrap text-zinc-400">
        <RelativeTime value={issue.lastSeenAt} />
      </TD>
      <TD priority={3} className="text-right text-xs whitespace-nowrap text-zinc-500 max-lg:hidden">
        <RelativeTime value={issue.firstSeenAt} />
      </TD>
      <TD className="text-right">
        <Badge tone={meta.tone}>{meta.label}</Badge>
      </TD>
    </TR>
  );
}
