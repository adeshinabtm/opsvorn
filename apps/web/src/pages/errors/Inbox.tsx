// The issue inbox: every error group from APM, RUM, logs, mobile and SDKs in one list.
import { clsx } from 'clsx';
import { Archive, BellPlus, Bookmark, BookmarkPlus, ChevronLeft, ChevronRight, CircleCheck, EyeOff, GitMerge, PackageCheck, RotateCcw, UserRound, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { BulkBar, EmptyState, ErrorState, LoadingState, Stat, Table, TD, TH, THead, TR, Tabs } from '../../components/data';
import { Checkbox, Field, Input } from '../../components/form';
import { Menu, Modal, Popover, type MenuItem } from '../../components/overlay';
import { SearchBar, setSearchTerm, termState } from '../../components/searchbar';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Avatar, Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, formatNumber, relativeTime, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { errorsApi, useAssignees, useFacets, useIssues, useOverview, useSavedFilters } from './api';
import {
  ErrorsHeader,
  LevelMark,
  NewBadges,
  PriorityBadge,
  SOURCE_LABELS,
  SourceBadges,
  SparkBars,
  SpikeBadge,
  StatusBadge,
  assigneeText,
  isSpiking,
  issueHref,
  issueRef,
  useParam,
  useSetParams,
} from './common';
import type { IssueListItem, IssuePatch, IssueSort, IssueTab } from './types';

const PAGE = 50;
const RANGES = ['1h', '4h', '1d', '7d', '14d', '30d', '90d'];

const SORT_OPTIONS: Array<{ value: IssueSort; label: string }> = [
  { value: 'last_seen', label: 'Last seen' },
  { value: 'first_seen', label: 'First seen' },
  { value: 'events', label: 'Events' },
  { value: 'users', label: 'Users' },
  { value: 'priority', label: 'Priority' },
  { value: 'trend', label: 'Trending' },
];

const STATUS_TABS: Array<{ value: IssueTab; label: string }> = [
  { value: 'unresolved', label: 'Unresolved' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'ignored', label: 'Ignored' },
  { value: 'archived', label: 'Archived' },
  { value: 'all', label: 'All' },
];

/** A search that filters on status (is:resolved, status:ignored, -is:archived) picks its own statuses. */
const STATUS_SEARCH = /(?:^|[\s(-])(?:status:|is:"?(?:unresolved|resolved|ignored|archived)\b)/i;

/** Monitors filter the errors of traces, which have these fields but no issue status, assignee or level. */
const MONITOR_TERMS = /(?<![^\s(])-?(?:service|env|version):(?:"[^"]*"|\([^)]*\)|[^\s)]+)/gi;
const monitorHref = (search: string) => {
  const q = search.match(MONITOR_TERMS)?.join(' ');
  return `/monitors/new?type=error_tracking${q ? `&q=${encodeURIComponent(q)}` : ''}`;
};

const EXAMPLES: Array<[string, string]> = [
  ['is:regressed', 'Came back after being resolved'],
  ['assigned:me', 'Assigned to you (or assigned:none, assigned:#payments)'],
  ['service:checkout env:production', 'One service in production'],
  ['source:rum users:>100', 'Browser errors hitting more than 100 users'],
  ['release:2.14.1 is:new', 'New in a release'],
  ['last_seen:-1h level:fatal', 'Fatal errors in the last hour'],
  ['TypeError -is:handled', 'Free text, excluding handled errors'],
];

export default function Inbox() {
  useDocumentTitle('Error tracking');
  const range = useTimeRange('14d');
  const [q] = useParam('q');
  const [status, setStatus] = useParam('status');
  const [sort, setSort] = useParam('sort', 'last_seen');
  const [offsetRaw, setOffset] = useParam('offset', '0');
  const setParams = useSetParams();
  const offset = Math.max(0, Number(offsetRaw) || 0);
  const picked = STATUS_TABS.find((t) => t.value === status)?.value;
  const sortKey = (SORT_OPTIONS.some((s) => s.value === sort) ? sort : 'last_seen') as IssueSort;
  const params = { q, status: picked, sort: sortKey, from: range.from, to: range.to, limit: PAGE, offset };
  const list = useIssues(params);
  // Without a picked tab the server lists unresolved issues, or every status when the search names one.
  const served = list.data && !list.isPlaceholderData ? list.data.status : undefined;
  const tab: IssueTab = picked ?? served ?? (STATUS_SEARCH.test(q) ? 'all' : 'unresolved');
  const overview = useOverview({ q, from: range.from, to: range.to });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const canWrite = useCan('responder');

  const issues = list.data?.issues ?? [];
  const pageIds = issues.map((i) => i.id);
  const allOnPage = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  const someOnPage = pageIds.some((id) => selected.has(id));
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // A search that names statuses replaces the picked tab.
  const applyFilter = (next: string) => {
    setSelected(new Set());
    setParams(STATUS_SEARCH.test(next) ? { q: next, status: null } : { q: next });
  };

  return (
    <div>
      <ErrorsHeader
        tab="issues"
        actions={
          <>
            {canWrite && (
              <ButtonLink size="sm" icon={<BellPlus />} to={monitorHref(q)} title="Get alerted about new, regressed or frequent errors">
                Create monitor
              </ButtonLink>
            )}
            <TimeRangePicker value={range} presets={RANGES} />
          </>
        }
      />

      <OverviewStrip overview={overview.data} loading={overview.isLoading} onZoom={range.setAbsolute} />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchBar value={q} onSubmit={applyFilter} placeholder="Search issues, e.g. is:regressed service:checkout TypeError" examples={EXAMPLES} className="flex-1 basis-[22rem]" />
        <SavedSearches
          q={q}
          sort={sortKey}
          onPick={(f) => {
            setSelected(new Set());
            setParams({ q: f.query, sort: f.sort === 'last_seen' ? null : f.sort, ...(STATUS_SEARCH.test(f.query) ? { status: null } : {}) });
          }}
        />
      </div>

      <FacetFilters q={q} onChange={applyFilter} />

      <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
        <Tabs
          tabs={STATUS_TABS.map((t) => ({ value: t.value, label: t.label, count: list.data?.counts[t.value] ?? null }))}
          value={tab}
          onChange={(v) => {
            setSelected(new Set());
            setStatus(v);
          }}
          className="flex-1"
        />
        <label className="flex items-center gap-1.5 pb-1.5 text-xs text-zinc-500">
          Sort
          <select
            aria-label="Sort issues"
            value={sortKey}
            onChange={(e) => setSort(e.target.value)}
            className="h-7 cursor-pointer rounded-md border border-zinc-800 bg-zinc-950/60 px-2 text-xs text-zinc-200 focus:border-accent-500 focus:outline-none"
          >
            {SORT_OPTIONS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {list.error && !list.data ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : !list.data ? (
        <LoadingState />
      ) : issues.length === 0 ? (
        <EmptyState
          icon={<CircleCheck />}
          title={q || tab !== 'unresolved' ? 'No issues match' : 'Inbox zero'}
          description={
            q || tab !== 'unresolved'
              ? 'Try another search, status or time range.'
              : 'No unresolved errors in this time range. Errors from APM spans, RUM, logs, mobile apps and compatible SDKs land here.'
          }
          action={
            q ? (
              <Button size="sm" onClick={() => applyFilter('')}>
                Clear search
              </Button>
            ) : (
              <Link to="/errors/settings" className="text-xs text-accent-300 hover:text-accent-200">
                Connect an SDK
              </Link>
            )
          }
        />
      ) : (
        <Card className="overflow-hidden">
          <IssueTable
            issues={issues}
            showStatus={tab === 'all'}
            selected={selected}
            onToggle={canWrite ? toggle : undefined}
            allSelected={allOnPage}
            someSelected={someOnPage}
            onToggleAll={() =>
              setSelected((prev) => {
                const next = new Set(prev);
                if (allOnPage) pageIds.forEach((id) => next.delete(id));
                else pageIds.forEach((id) => next.add(id));
                return next;
              })
            }
          />
          <Pager total={list.data.total} offset={offset} count={issues.length} onPage={(o) => setOffset(String(o))} />
        </Card>
      )}

      {canWrite && <InboxBulkBar selected={selected} issues={issues} onDone={() => setSelected(new Set())} tab={tab} />}
    </div>
  );
}

// ------------------------------------------------------------------------------- overview

function OverviewStrip({
  overview,
  loading,
  onZoom,
}: {
  overview: ReturnType<typeof useOverview>['data'];
  loading: boolean;
  onZoom: (from: number, to: number) => void;
}) {
  const points = useMemo<Array<[number, number | null]>>(() => (overview ? overview.series.map((v, i) => [overview.from + i * overview.step, v]) : []), [overview]);
  return (
    <div className="mb-4 grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)] xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4">
        <Stat label="Events" value={overview ? formatCompact(overview.events) : '—'} sub="in this range" />
        <Stat label="Unresolved" value={overview ? formatNumber(overview.unresolved) : '—'} tone={overview?.unresolved ? 'rose' : 'neutral'} sub={overview ? `${formatNumber(overview.issues)} ${overview.issues === 1 ? 'issue' : 'issues'} seen` : undefined} />
        <Stat label="New" value={overview ? formatNumber(overview.newIssues) : '—'} tone={overview?.newIssues ? 'accent' : 'neutral'} sub="first seen" />
        <Stat label="Regressed" value={overview ? formatNumber(overview.regressed) : '—'} tone={overview?.regressed ? 'amber' : 'neutral'} sub="came back" />
      </div>
      <Card className="px-3 pt-2 pb-1">
        <TimeseriesChart
          series={[{ key: 'events', label: 'Error events', points, color: '#fb7185' }]}
          type="bars"
          height={118}
          from={overview?.from}
          to={overview?.to}
          legend="none"
          loading={loading}
          onZoom={onZoom}
          emptyLabel="No error events in this range"
        />
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------------------- filters

function FacetFilters({ q, onChange }: { q: string; onChange: (q: string) => void }) {
  const facets = useFacets();
  const f = facets.data;
  if (!f) return null;
  const groups: Array<{ field: string; label: string; values: Array<{ value: string; label: string; count?: number }> }> = [
    { field: 'service', label: 'Service', values: f.services.map((v) => ({ value: v.value, label: v.value, count: v.count })) },
    { field: 'env', label: 'Env', values: f.envs.map((v) => ({ value: v.value, label: v.value, count: v.count })) },
    { field: 'release', label: 'Release', values: f.releases.map((v) => ({ value: v.value, label: v.value, count: v.count })) },
    { field: 'source', label: 'Source', values: f.sources.map((v) => ({ value: v.value, label: SOURCE_LABELS[v.value] ?? v.value, count: v.count })) },
    { field: 'team', label: 'Team', values: f.teams.map((t) => ({ value: t, label: `#${t}` })) },
  ];
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      {groups
        .filter((g) => g.values.length > 0)
        .map((g) => {
          const current = g.values.find((v) => termState(q, g.field, v.value) === 'include')?.value ?? '';
          return (
            <label
              key={g.field}
              className={clsx(
                'flex h-7 items-center gap-1.5 rounded-md border pr-1 pl-2 text-xs',
                current ? 'border-accent-500/50 bg-accent-500/10 text-accent-100' : 'border-zinc-800 bg-zinc-950/60 text-zinc-500',
              )}
            >
              {g.label}
              <select
                aria-label={`Filter by ${g.label.toLowerCase()}`}
                value={current}
                onChange={(e) => {
                  let next = current ? setSearchTerm(q, g.field, current, 'remove') : q;
                  if (e.target.value) next = setSearchTerm(next, g.field, e.target.value, 'include');
                  onChange(next);
                }}
                className="max-w-40 cursor-pointer truncate bg-transparent text-xs text-zinc-200 focus:outline-none"
              >
                <option value="">All</option>
                {g.values.map((v) => (
                  <option key={v.value} value={v.value}>
                    {v.label}
                    {v.count !== undefined ? ` (${formatCompact(v.count)})` : ''}
                  </option>
                ))}
              </select>
            </label>
          );
        })}
      {(['is:new', 'is:regressed', 'assigned:me', 'is:unassigned'] as const).map((chip) => {
        const [field, value] = chip.split(':') as [string, string];
        const on = termState(q, field, value) === 'include';
        return (
          <button
            key={chip}
            type="button"
            onClick={() => onChange(setSearchTerm(q, field, value, on ? 'remove' : 'include'))}
            className={clsx(
              'h-7 rounded-md border px-2 font-mono text-[11px] transition-colors',
              on ? 'border-accent-500/50 bg-accent-500/10 text-accent-100' : 'border-zinc-800 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300',
            )}
          >
            {chip}
          </button>
        );
      })}
    </div>
  );
}

function SavedSearches({ q, sort, onPick }: { q: string; sort: IssueSort; onPick: (f: { query: string; sort: IssueSort }) => void }) {
  const saved = useSavedFilters();
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const save = useAction(() => errorsApi.saveFilter({ name: name.trim(), query: q, sort }), {
    invalidate: [['errors', 'saved-filters']],
    success: 'Search saved',
    onSuccess: () => {
      setNaming(false);
      setName('');
    },
  });
  const remove = useAction((id: string) => errorsApi.deleteFilter(id), { invalidate: [['errors', 'saved-filters']] });
  const filters = saved.data?.filters ?? [];
  return (
    <>
      <Popover
        align="right"
        width="w-80"
        trigger={({ toggle }) => (
          <Button variant="secondary" size="sm" icon={<Bookmark />} onClick={toggle}>
            Saved
            {filters.length > 0 && <span className="text-zinc-500">{filters.length}</span>}
          </Button>
        )}
      >
        {(close) => (
          <div className="p-1">
            {filters.length === 0 && <p className="px-2 py-2 text-xs text-zinc-500">No saved searches yet.</p>}
            {filters.map((f) => (
              <div key={f.id} className="group flex items-center gap-1 rounded-md hover:bg-zinc-800/60">
                <button
                  type="button"
                  onClick={() => {
                    onPick({ query: f.query, sort: f.sort });
                    close();
                  }}
                  className="min-w-0 flex-1 px-2 py-1.5 text-left"
                >
                  <div className="truncate text-xs font-medium text-zinc-200">{f.name}</div>
                  <div className="truncate font-mono text-[11px] text-zinc-500">{f.query || 'everything'}</div>
                </button>
                <button
                  type="button"
                  aria-label={`Delete saved search ${f.name}`}
                  onClick={() => remove.mutate(f.id)}
                  className="mr-1 rounded p-1 text-zinc-600 opacity-0 group-hover:opacity-100 hover:text-rose-300"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            ))}
            <div className="mt-1 border-t border-zinc-800 pt-1">
              <button
                type="button"
                onClick={() => {
                  close();
                  setNaming(true);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800/60"
              >
                <BookmarkPlus className="size-3.5" />
                Save current search
              </button>
            </div>
          </div>
        )}
      </Popover>
      <Modal
        open={naming}
        onClose={() => setNaming(false)}
        title="Save search"
        description={<span className="font-mono">{q || 'everything'}</span>}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setNaming(false)}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!name.trim() || save.isPending} onClick={() => save.mutate()}>
              Save
            </Button>
          </>
        }
      >
        <Field label="Name">
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Checkout regressions" maxLength={200} />
        </Field>
      </Modal>
    </>
  );
}

// ------------------------------------------------------------------------------- table

export function IssueTable({
  issues,
  showStatus,
  selected,
  onToggle,
  allSelected,
  someSelected,
  onToggleAll,
  compact,
  usersLabel = 'Users',
}: {
  issues: Array<IssueListItem | (Omit<IssueListItem, 'spark' | 'windowCount'> & { spark?: number[]; windowCount?: number })>;
  showStatus?: boolean;
  selected?: Set<string>;
  onToggle?: (id: string) => void;
  allSelected?: boolean;
  someSelected?: boolean;
  onToggleAll?: () => void;
  compact?: boolean;
  /** Release lists count events per release but users across all releases. */
  usersLabel?: string;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const back = { back: location.pathname + location.search };
  return (
    <Table>
      <THead>
        {onToggle && (
          <TH className="w-8">
            <Checkbox checked={Boolean(allSelected)} indeterminate={!allSelected && someSelected} onChange={() => onToggleAll?.()} ariaLabel="Select all on this page" />
          </TH>
        )}
        <TH>Issue</TH>
        {!compact && <TH className="hidden xl:table-cell">Trend</TH>}
        <TH className="text-right">Events</TH>
        <TH className="text-right">{usersLabel}</TH>
        <TH className="text-right">Seen</TH>
        {!compact && <TH>Priority</TH>}
        {!compact && <TH>Assignee</TH>}
      </THead>
      <tbody>
        {issues.map((i) => {
          const spark = i.spark ?? [];
          return (
            <TR key={i.id} selected={selected?.has(i.id)} onClick={() => navigate(issueHref(i), { state: back })}>
              {onToggle && (
                <TD className="w-8" onClick={(e) => e.stopPropagation()}>
                  <Checkbox checked={Boolean(selected?.has(i.id))} onChange={() => onToggle(i.id)} ariaLabel={`Select ${issueRef(i.shortId)}`} />
                </TD>
              )}
              <TD className="w-full max-w-0 min-w-64">
                <div className="flex min-w-0 gap-2.5">
                  <LevelMark level={i.level} />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <Link to={issueHref(i)} state={back} onClick={(e) => e.stopPropagation()} className="max-w-full font-medium wrap-anywhere text-zinc-100 hover:text-accent-200">
                        {i.errorType ?? i.title}
                      </Link>
                      {i.errorType && i.message && <span className="min-w-0 flex-1 basis-36 truncate text-zinc-400" title={i.message}>{i.message}</span>}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{i.culprit ?? i.service}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px] text-zinc-500">{issueRef(i.shortId)}</span>
                      <Badge tone="neutral">{i.service}</Badge>
                      <SourceBadges sources={i.sources} />
                      <NewBadges issue={i} />
                      {isSpiking(spark) && i.status === 'unresolved' && <SpikeBadge />}
                      {(showStatus || i.status === 'ignored' || i.resolveMode === 'next_release') && i.status !== 'unresolved' && <StatusBadge issue={i} />}
                      {i.handled === false && <Badge tone="rose">Unhandled</Badge>}
                      {i.links.length > 0 && (
                        <Badge tone="sky" title={i.links.map((l) => l.title ?? l.url).join('\n')}>
                          {i.links.length === 1 ? (i.links[0]!.title ?? i.links[0]!.kind) : `${i.links.length} links`}
                        </Badge>
                      )}
                    </div>
                  </div>
                </div>
              </TD>
              {!compact && (
                <TD className="hidden xl:table-cell">
                  <SparkBars values={spark} width={110} height={26} />
                </TD>
              )}
              <TD className="text-right tabular">
                <div className="text-zinc-100">{formatCompact(i.windowCount ?? i.count)}</div>
                {i.windowCount !== undefined && i.windowCount !== i.count && <div className="text-[11px] text-zinc-500">{formatCompact(i.count)} total</div>}
              </TD>
              <TD className="text-right tabular text-zinc-300">{i.userCount ? formatCompact(i.userCount) : <span className="text-zinc-600">—</span>}</TD>
              <TD className="text-right text-xs whitespace-nowrap">
                <div className="text-zinc-300">{relativeTime(i.lastSeenAt)}</div>
                <div className="text-[11px] text-zinc-500">{relativeTime(i.firstSeenAt)} old</div>
              </TD>
              {!compact && (
                <TD>
                  <PriorityBadge priority={i.priority} />
                </TD>
              )}
              {!compact && (
                <TD className="max-w-40">
                  {i.assignee ? (
                    <span className="flex min-w-0 items-center gap-1.5 text-xs text-zinc-300">
                      <Avatar name={assigneeText(i.assignee, i.assigneeName)} size="xs" />
                      <span className="truncate">{assigneeText(i.assignee, i.assigneeName)}</span>
                    </span>
                  ) : (
                    <span className="text-xs text-zinc-600">—</span>
                  )}
                </TD>
              )}
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}

function Pager({ total, offset, count, onPage }: { total: number; offset: number; count: number; onPage: (offset: number) => void }) {
  if (total <= PAGE && offset === 0) return null;
  return (
    <div className="flex items-center justify-between border-t border-zinc-800 px-4 py-2 text-xs text-zinc-500">
      <span className="tabular">
        {formatNumber(offset + 1)}–{formatNumber(offset + count)} of {formatNumber(total)}
      </span>
      <div className="flex items-center gap-1">
        <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={offset === 0} onClick={() => onPage(Math.max(0, offset - PAGE))}>
          Previous
        </Button>
        <Button size="xs" variant="ghost" disabled={offset + count >= total} onClick={() => onPage(offset + PAGE)}>
          Next
          <ChevronRight className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------- bulk actions

function InboxBulkBar({ selected, issues, onDone, tab }: { selected: Set<string>; issues: IssueListItem[]; onDone: () => void; tab: IssueTab }) {
  const assignees = useAssignees();
  const ids = [...selected];
  const bulk = useAction((patch: IssuePatch) => errorsApi.bulk(ids, patch), {
    invalidate: [['errors']],
    success: (r) => `Updated ${r.updated} ${r.updated === 1 ? 'issue' : 'issues'}`,
    onSuccess: onDone,
  });
  const merge = useAction(() => errorsApi.merge(ids), {
    invalidate: [['errors']],
    success: (r) => `Merged ${r.merged} into ${issueRef(r.target.shortId)}`,
    onSuccess: onDone,
  });
  const assignItems: MenuItem[] = [
    { label: 'Assign to me', icon: <UserRound />, onClick: () => bulk.mutate({ assignee: 'me' }) },
    { label: 'Unassign', onClick: () => bulk.mutate({ assignee: null }) },
  ];
  const people = assignees.data?.users ?? [];
  const teams = assignees.data?.teams ?? [];
  if (people.length || teams.length) assignItems.push('divider');
  for (const t of teams) assignItems.push({ label: `#${t}`, onClick: () => bulk.mutate({ assignee: `team:${t}` }) });
  for (const u of people.slice(0, 25)) assignItems.push({ label: u.name, hint: u.email, onClick: () => bulk.mutate({ assignee: `user:${u.id}` }) });
  const firstSelected = issues.find((i) => selected.has(i.id));
  const busy = bulk.isPending || merge.isPending;
  return (
    <BulkBar count={selected.size} onClear={onDone}>
      {tab !== 'resolved' && (
        <Button size="sm" variant="subtle" icon={<CircleCheck />} disabled={busy} onClick={() => bulk.mutate({ resolve: { mode: 'now' } })}>
          Resolve
        </Button>
      )}
      {tab !== 'resolved' && (
        <Button size="sm" variant="subtle" icon={<PackageCheck />} disabled={busy} onClick={() => bulk.mutate({ resolve: { mode: 'next_release' } })}>
          In next release
        </Button>
      )}
      {tab !== 'ignored' && (
        <Button size="sm" variant="subtle" icon={<EyeOff />} disabled={busy} onClick={() => bulk.mutate({ ignore: null })}>
          Ignore
        </Button>
      )}
      {tab !== 'unresolved' && (
        <Button size="sm" variant="subtle" icon={<RotateCcw />} disabled={busy} onClick={() => bulk.mutate({ status: 'unresolved' })}>
          Unresolve
        </Button>
      )}
      <Menu
        align="left"
        width="w-60"
        trigger={({ toggle }) => (
          <Button size="sm" variant="subtle" icon={<UserRound />} disabled={busy} onClick={toggle}>
            Assign
          </Button>
        )}
        items={assignItems}
      />
      <Menu
        align="left"
        width="w-40"
        trigger={({ toggle }) => (
          <Button size="sm" variant="subtle" disabled={busy} onClick={toggle}>
            Priority
          </Button>
        )}
        items={(['high', 'medium', 'low'] as const).map((p) => ({ label: p[0]!.toUpperCase() + p.slice(1), onClick: () => bulk.mutate({ priority: p }) }))}
      />
      {selected.size > 1 && (
        <Button
          size="sm"
          variant="subtle"
          icon={<GitMerge />}
          disabled={busy}
          onClick={async () => {
            const ok = await confirmDialog({
              title: `Merge ${pluralize(selected.size, 'issue')}?`,
              message: `Their events and fingerprints move into ${firstSelected ? issueRef(firstSelected.shortId) : 'the first selected issue'}. You can unmerge fingerprints later from the issue page.`,
              confirmLabel: 'Merge',
            });
            if (ok) merge.mutate();
          }}
        >
          Merge
        </Button>
      )}
      {tab !== 'archived' && (
        <Button size="sm" variant="subtle" icon={<Archive />} disabled={busy} onClick={() => bulk.mutate({ status: 'archived' })}>
          Archive
        </Button>
      )}
    </BulkBar>
  );
}
