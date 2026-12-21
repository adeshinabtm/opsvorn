import { clsx } from 'clsx';
import { History, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { ChangeAction, CloudChange } from '@shared/cloudmap';
import { AXIS_PROPS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard } from '../../components/data';
import { MultiSelect, SearchInput } from '../../components/form';
import { Button, Card, Spinner } from '../../components/ui';
import { formatCompact, formatDateTime, formatNumber, formatTime } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useChanges, useResources, useSources, useTimeline, type ChangeFilters } from './api';
import { formatDay } from './MapControls';
import { ACTION_COLORS, ACTION_LABELS, ActionBadge, CloudMapNav, countOf, TypeIcon, typeLabel } from './parts';
import { DiffList, ResourceDrawer } from './ResourceDrawer';

const ACTIONS: ChangeAction[] = ['created', 'changed', 'deleted'];
const TIMELINE_DAYS = 30;

const list = (p: URLSearchParams, key: string) =>
  (p.get(key) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** `resource` filters the feed to one resource (the drawer's "all changes" link); `open` shows a resource's details. */
interface ChangesState {
  resource: string | null;
  action: string[];
  provider: string[];
  type: string[];
  q: string;
  open: string | null;
}

function readChanges(p: URLSearchParams): ChangesState {
  return {
    resource: p.get('resource') || null,
    action: list(p, 'action').filter((a) => (ACTIONS as string[]).includes(a)),
    provider: list(p, 'provider'),
    type: list(p, 'type'),
    q: p.get('q') ?? '',
    open: p.get('open') || null,
  };
}

function useChangesState(): [ChangesState, (patch: Partial<ChangesState>) => void] {
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => readChanges(params), [params]);
  const update = (patch: Partial<ChangesState>) =>
    setParams(
      (prev) => {
        const next = { ...readChanges(prev), ...patch };
        const p = new URLSearchParams(prev);
        const set = (k: string, v: string | null) => (v ? p.set(k, v) : p.delete(k));
        set('resource', next.resource);
        set('action', next.action.join(','));
        set('provider', next.provider.join(','));
        set('type', next.type.join(','));
        set('q', next.q);
        set('open', next.open);
        return p;
      },
      { replace: true },
    );
  return [state, update];
}

/** The change feed: every resource created, changed or deleted, newest first, with the field diffs. */
export default function Changes() {
  useDocumentTitle('Infrastructure changes');
  const [state, update] = useChangesState();

  const [search, setSearch] = useState(state.q);
  const debounced = useDebounced(search, 250);
  const written = useRef(state.q);
  const updateRef = useRef(update);
  useEffect(() => {
    updateRef.current = update;
  });
  useEffect(() => {
    if (debounced === written.current) return;
    written.current = debounced;
    updateRef.current({ q: debounced });
  }, [debounced]);
  useEffect(() => {
    if (state.q === written.current) return;
    written.current = state.q;
    setSearch(state.q);
  }, [state.q]);

  const filters: ChangeFilters = {
    resource: state.resource ?? undefined,
    action: state.action,
    provider: state.provider,
    type: state.type,
    q: state.q || undefined,
  };
  const feed = useChanges(filters);
  const timeline = useTimeline(TIMELINE_DAYS);
  // Facets (deleted resources included: their changes are in the feed too).
  const facets = useResources({ deleted: true, limit: 1 }).data?.facets;
  const sources = useSources().data;

  const labels = useMemo(
    () => ({
      account: new Map((facets?.account ?? []).map((f) => [f.value, f.label])),
      source: new Map((sources ?? []).map((s) => [s.id, s.label])),
    }),
    [facets, sources],
  );

  const changes = useMemo(() => feed.data?.pages.flatMap((p) => p.changes) ?? [], [feed.data]);
  const days = useMemo(() => groupByDay(changes), [changes]);
  const filtered = Boolean(state.resource || state.action.length || state.provider.length || state.type.length || state.q);
  const resourceName = state.resource ? (changes.find((c) => c.resourceId === state.resource)?.name ?? state.resource) : null;

  const chart = timeline.data?.days ?? [];
  const total = chart.reduce((n, d) => n + d.created + d.changed + d.deleted, 0);

  let body: ReactNode;
  if (!feed.data && feed.isError) body = <ErrorState error={feed.error} onRetry={() => void feed.refetch()} />;
  else if (!feed.data) body = <LoadingState label="Loading changes" />;
  else if (!changes.length)
    body = (
      <EmptyState
        icon={<History />}
        title={filtered ? 'No changes match' : 'No changes yet'}
        description={
          filtered
            ? 'Loosen the filters or the search to see more of the feed.'
            : 'Every collection compares the inventory with the one before: resources created, changed or deleted show up here, with what changed.'
        }
        action={
          filtered ? (
            <Button
              size="sm"
              onClick={() => {
                setSearch('');
                update({ resource: null, action: [], provider: [], type: [], q: '' });
              }}
            >
              Clear filters
            </Button>
          ) : undefined
        }
      />
    );
  else
    body = (
      <>
        <div className={clsx(feed.isPlaceholderData && 'opacity-60 transition-opacity')}>
          {days.map(([day, items]) => (
            <section key={day}>
              <h3 className="sticky top-0 z-[1] border-y border-zinc-800/70 bg-zinc-900/95 px-4 py-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase backdrop-blur first:border-t-0">
                {dayHeading(items[0]!.at)} <span className="ml-1 font-normal normal-case tabular text-zinc-600">{countOf(items.length, 'change')}</span>
              </h3>
              <ul className="divide-y divide-zinc-800/60">
                {items.map((c) => (
                  <ChangeRow key={c.id} change={c} labels={labels} onOpen={(id) => update({ open: id })} />
                ))}
              </ul>
            </section>
          ))}
        </div>
        {feed.hasNextPage && (
          <div className="flex justify-center border-t border-zinc-800/70 p-3">
            <Button size="sm" variant="ghost" loading={feed.isFetchingNextPage} onClick={() => void feed.fetchNextPage()}>
              Load more
            </Button>
          </div>
        )}
      </>
    );

  return (
    <div>
      <PageHeader
        title="Infrastructure changes"
        icon={<History />}
        description="What was created, changed or deleted in your infrastructure, collection by collection, with the exact fields that moved."
        meta={timeline.data ? <span>{countOf(total, 'change')} in the last {TIMELINE_DAYS} days</span> : undefined}
      />
      <CloudMapNav />
      <SectionCard title="Changes per day" description={`Last ${TIMELINE_DAYS} days, all resources`} className="mb-4" bodyClassName="p-3">
        {timeline.isPending ? (
          <div className="grid h-40 place-items-center">
            <Spinner />
          </div>
        ) : timeline.isError ? (
          <ErrorState error={timeline.error} onRetry={() => void timeline.refetch()} />
        ) : (
          <div className="h-40">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chart} margin={{ top: 4, right: 4, left: -8, bottom: 0 }}>
                <CartesianGrid {...GRID_PROPS} />
                <XAxis dataKey="day" {...AXIS_PROPS} tickFormatter={(d: string) => formatDay(d)} interval="preserveStartEnd" minTickGap={20} />
                <YAxis {...AXIS_PROPS} width={40} allowDecimals={false} tickFormatter={(v: number) => formatCompact(v)} />
                <Tooltip
                  cursor={{ fill: 'rgba(255,255,255,0.04)' }}
                  content={(p) => <ChartTooltip props={p} format={(v) => formatNumber(v)} title={(label) => (typeof label === 'string' ? `${formatDay(label)} (UTC)` : '')} />}
                />
                {ACTIONS.map((a, i) => (
                  <Bar key={a} dataKey={a} name={ACTION_LABELS[a]} stackId="c" fill={ACTION_COLORS[a]} fillOpacity={0.8} radius={i === ACTIONS.length - 1 ? [2, 2, 0, 0] : undefined} isAnimationActive={false} />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </SectionCard>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search name or id…" className="w-full sm:w-64" />
        <MultiSelect
          className="w-full sm:w-52"
          placeholder="Any action"
          value={state.action}
          onChange={(action) => update({ action })}
          options={ACTIONS.map((a) => ({ value: a, label: ACTION_LABELS[a] }))}
        />
        <MultiSelect
          className="w-full sm:w-52"
          placeholder="Any provider"
          value={state.provider}
          onChange={(provider) => update({ provider })}
          options={(facets?.provider ?? []).map((f) => ({ value: f.value, label: f.label }))}
        />
        <MultiSelect
          className="w-full sm:w-64"
          placeholder="Any type"
          value={state.type}
          onChange={(type) => update({ type })}
          options={(facets?.type ?? []).map((f) => ({ value: f.value, label: f.label, hint: f.value }))}
        />
        {state.resource && (
          <span className="inline-flex h-7 max-w-80 items-center gap-1.5 rounded-lg border border-accent-500/40 bg-accent-500/10 pr-1 pl-2.5 text-xs text-accent-100">
            <span className="truncate">Resource: {resourceName}</span>
            <button type="button" aria-label="Show all resources" onClick={() => update({ resource: null })} className="cursor-pointer rounded p-0.5 hover:bg-white/10">
              <X className="size-3.5" />
            </button>
          </span>
        )}
      </div>
      <Card className="overflow-hidden">{body}</Card>
      <ResourceDrawer id={state.open} onClose={() => update({ open: null })} onSelect={(id) => update({ open: id })} />
    </div>
  );
}

type Labels = { account: Map<string, string>; source: Map<string, string> };

function ChangeRow({ change: c, labels, onOpen }: { change: CloudChange; labels: Labels; onOpen(id: string): void }) {
  const where = [typeLabel(c.type), c.account ? (labels.account.get(c.account) ?? c.account) : null, c.region].filter(Boolean).join(' · ');
  return (
    <li className="flex gap-3 px-4 py-3">
      <time dateTime={c.at} title={formatDateTime(c.at)} className="tabular w-16 shrink-0 pt-0.5 text-[11px] whitespace-nowrap text-zinc-500">
        {formatTime(c.at)}
      </time>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <ActionBadge action={c.action} />
          <button type="button" onClick={() => onOpen(c.resourceId)} className="focus-ring inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded text-[13px] font-medium text-zinc-100 hover:underline">
            <TypeIcon type={c.type} size={14} />
            <span className="truncate">{c.name}</span>
          </button>
          <span className="min-w-0 truncate text-xs text-zinc-500">{where}</span>
          {c.service && <span className="text-xs text-violet-300/90">{c.service}</span>}
          <span className="ml-auto shrink-0 text-[11px] text-zinc-500">via {labels.source.get(c.source) ?? c.source}</span>
        </div>
        {c.diff.length > 0 && <DiffList diff={c.diff} max={6} />}
      </div>
    </li>
  );
}

/** Changes grouped by local day, newest first (the feed is already in that order). */
function groupByDay(changes: CloudChange[]): Array<[string, CloudChange[]]> {
  const out: Array<[string, CloudChange[]]> = [];
  for (const c of changes) {
    const key = new Date(c.at).toDateString();
    const last = out[out.length - 1];
    if (last && last[0] === key) last[1].push(c);
    else out.push([key, [c]]);
  }
  return out;
}

function dayHeading(at: string): string {
  const d = new Date(at);
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}
