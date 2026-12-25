// Audit explorer: search and filter every change, sign-in and export; open an event for its full record; export CSV or JSON.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ChevronRight, Download, FileJson, FileSpreadsheet, KeyRound, Radio, ScrollText, ShieldAlert, ShieldX, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { formatDateTime, formatNumber, formatTime, pluralize } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { MultiSelect, SearchInput, Select, type MultiOption } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Avatar, Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useHasPermission } from '../auth/api';
import { auditApi, auditExportUrl, type AuditEvent, type AuditFilters } from './api';
import { MetaSummary } from './details';
import { EventDrawer } from './EventDrawer';
import { actionLabel, actionTone, entityLabel, entityLink, entityName, systemActor, viaLabel } from './labels';

const PAGE_SIZE = 100;

const RANGES = [
  { value: '1h', label: 'Last hour', ms: 3_600_000 },
  { value: '24h', label: 'Last 24 hours', ms: 86_400_000 },
  { value: '7d', label: 'Last 7 days', ms: 7 * 86_400_000 },
  { value: '30d', label: 'Last 30 days', ms: 30 * 86_400_000 },
  { value: '90d', label: 'Last 90 days', ms: 90 * 86_400_000 },
  { value: 'all', label: 'All time', ms: 0 },
] as const;
type Range = (typeof RANGES)[number]['value'];

const fromOf = (range: Range): string | undefined => {
  const ms = RANGES.find((r) => r.value === range)?.ms;
  return ms ? new Date(Date.now() - ms).toISOString() : undefined;
};

const listParam = (v: string | null) => (v ? v.split(',').filter(Boolean) : []);

/** Explorer state lives in the URL so filtered views can be shared and linked to. */
function useAuditParams() {
  const [params, setParams] = useSearchParams();
  const range = (RANGES.some((r) => r.value === params.get('range')) ? params.get('range') : 'all') as Range;
  const state = {
    q: params.get('q') ?? '',
    actor: params.get('actor') ?? '',
    action: listParam(params.get('action')),
    entityType: listParam(params.get('entity')),
    entityId: params.get('entityId') ?? '',
    via: listParam(params.get('via')),
    range,
  };
  const update = (patch: Partial<Record<'q' | 'actor' | 'action' | 'entity' | 'entityId' | 'via' | 'range', string | string[] | null>>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          const s = Array.isArray(v) ? v.join(',') : (v ?? '');
          if (s && !(k === 'range' && s === 'all')) next.set(k, s);
          else next.delete(k);
        }
        return next;
      },
      { replace: true },
    );
  return { state, update, clear: () => setParams(new URLSearchParams(), { replace: true }) };
}

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

function QuickStat({ label, value, icon, tone, active, onClick }: { label: string; value: number; icon: ReactNode; tone?: 'rose' | 'violet' | 'sky'; active?: boolean; onClick?: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      className={clsx(
        'focus-ring flex min-w-0 items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors [&_svg]:size-4',
        active ? 'border-accent-500/50 bg-accent-500/10' : 'border-zinc-800/80 bg-zinc-900/40',
        onClick ? 'cursor-pointer hover:border-zinc-700 hover:bg-zinc-900/70' : 'cursor-default',
      )}
    >
      <span className={clsx('shrink-0', tone === 'rose' && value ? 'text-rose-400' : tone === 'violet' ? 'text-violet-300' : tone === 'sky' ? 'text-sky-300' : 'text-zinc-500')}>{icon}</span>
      <span className="min-w-0">
        <span className={clsx('tabular block text-[15px] font-semibold', tone === 'rose' && value ? 'text-rose-300' : 'text-zinc-100')}>{formatNumber(value)}</span>
        <span className="block truncate text-[11px] text-zinc-500">{label}</span>
      </span>
    </button>
  );
}

function Actor({ e }: { e: AuditEvent }) {
  const sub = [e.via && e.via !== 'session' ? viaLabel(e.via) : null, e.ip].filter(Boolean).join(' · ');
  if (!e.userId)
    return (
      <div className="min-w-0">
        <span className="block truncate text-xs text-zinc-400">{systemActor(e)}</span>
        {(sub || e.via) && <div className="truncate text-[11px] text-zinc-500">{sub || viaLabel(e.via!)}</div>}
      </div>
    );
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Avatar name={e.userName ?? '?'} size="sm" />
      <div className="min-w-0">
        <div className="truncate text-[13px] text-zinc-200">{e.userName ?? 'Deleted member'}</div>
        <div className="truncate text-[11px] text-zinc-500">{sub || e.userEmail}</div>
      </div>
    </div>
  );
}

function Target({ e, onNavigate }: { e: AuditEvent; onNavigate: () => void }) {
  const link = entityLink(e);
  const name = entityName(e);
  const body = (
    <>
      <span className="text-zinc-500">{entityLabel(e.entityType)}</span>
      {name ? (
        <span className="ml-1.5 text-zinc-100">{name}</span>
      ) : e.entityId ? (
        <span className="ml-1.5 font-mono text-[11px] text-zinc-400">{e.entityType === 'alert' ? `#${e.entityId}` : e.entityId.slice(0, 8)}</span>
      ) : null}
    </>
  );
  return link ? (
    <Link to={link} className="hover:underline" onClick={(ev) => (ev.stopPropagation(), onNavigate())}>
      {body}
    </Link>
  ) : (
    <span>{body}</span>
  );
}

export default function Audit() {
  useDocumentTitle('Audit log');
  const canRead = useHasPermission('audit.read');
  const { state, update, clear } = useAuditParams();
  const [search, setSearch] = useState(state.q);
  const q = useDebounced(search.trim(), 300);
  const [selected, setSelected] = useState<AuditEvent | null>(null);

  const lastQ = useRef(q);
  useEffect(() => {
    if (q === lastQ.current) return;
    lastQ.current = q;
    update({ q: q || null });
  }, [q, update]);

  const filters: AuditFilters = {
    actor: state.actor || undefined,
    action: state.action,
    entityType: state.entityType,
    entityId: state.entityId || undefined,
    via: state.via,
    q: state.q || undefined,
  };

  const facets = useQuery({ queryKey: ['audit', 'facets', state.range], queryFn: () => auditApi.facets({ from: fromOf(state.range) }), enabled: canRead, staleTime: 30_000 });
  const audit = useInfiniteQuery({
    queryKey: ['audit', 'events', filters, state.range],
    queryFn: ({ pageParam }) => auditApi.events({ ...filters, from: fromOf(state.range) }, { before: pageParam, limit: PAGE_SIZE }),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: canRead,
  });

  const options = useMemo(() => {
    const f = facets.data;
    const withCurrent = (opts: MultiOption[], current: string[], label: (v: string) => string) => [
      ...opts,
      ...current.filter((v) => !opts.some((o) => o.value === v)).map((v) => ({ value: v, label: label(v) })),
    ];
    return {
      actors: withCurrent(
        [{ value: 'system', label: 'System', hint: 'Automatic changes' }, ...(f?.actors ?? []).map((a) => ({ value: a.id, label: a.name, hint: `${a.email ?? ''} · ${formatNumber(a.count)}` }))],
        state.actor ? [state.actor] : [],
        () => 'Selected member',
      ),
      actions: withCurrent((f?.actions ?? []).map((a) => ({ value: a.value, label: actionLabel(a.value), hint: formatNumber(a.count) })), state.action, actionLabel),
      entities: withCurrent((f?.entityTypes ?? []).map((a) => ({ value: a.value, label: entityLabel(a.value), hint: formatNumber(a.count) })), state.entityType, entityLabel),
      via: withCurrent((f?.via ?? []).map((a) => ({ value: a.value, label: viaLabel(a.value === 'system' ? null : a.value), hint: formatNumber(a.count) })), state.via, (v) => viaLabel(v)),
    };
  }, [facets.data, state.actor, state.action, state.entityType, state.via]);

  const counts = useMemo(() => {
    const f = facets.data;
    const action = (a: string) => f?.actions.find((x) => x.value === a)?.count ?? 0;
    return {
      total: (f?.actions ?? []).reduce((s, a) => s + a.count, 0),
      failed: action('login_failed'),
      exports: action('export'),
      apiKey: f?.via.find((v) => v.value === 'api_key')?.count ?? 0,
    };
  }, [facets.data]);

  if (!canRead)
    return (
      <>
        <PageHeader title="Audit log" />
        <Card>
          <EmptyState icon={<ShieldAlert />} title="You don’t have access to the audit log" description="Ask an owner for a role with the “View audit log” permission." />
        </Card>
      </>
    );

  const filtered = Boolean(state.actor || state.action.length || state.entityType.length || state.entityId || state.via.length || state.q);
  const only = (key: 'action' | 'via', value: string) => {
    const current = key === 'action' ? state.action : state.via;
    update({ [key]: current.length === 1 && current[0] === value ? null : [value] });
  };

  const entries = audit.data?.pages.flatMap((p) => p.entries) ?? [];
  const rows: ReactNode[] = [];
  let lastDay = '';
  for (const e of entries) {
    const day = new Date(e.createdAt).toDateString();
    if (day !== lastDay) {
      lastDay = day;
      rows.push(
        <tr key={`day-${day}`}>
          <td colSpan={6} className="border-b border-zinc-800/70 bg-zinc-900/60 px-4 py-1.5 text-[11px] font-medium tracking-wide text-zinc-400 uppercase">
            {dayLabel(e.createdAt)}
          </td>
        </tr>,
      );
    }
    rows.push(
      <TR key={e.id} selected={selected?.id === e.id} onClick={() => setSelected(e)}>
        <TD className="w-24 text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(e.createdAt, { year: 'numeric', second: '2-digit' })}>
          {formatTime(e.createdAt)}
          {/* Older rows sit under a date heading; an elapsed-time "yesterday" there could contradict it. */}
          {Date.now() - Date.parse(e.createdAt) < 86_400_000 && (
            <div className="text-[11px] text-zinc-600">
              <RelativeTime value={e.createdAt} />
            </div>
          )}
        </TD>
        <TD className="max-w-56 min-w-40">
          <Actor e={e} />
        </TD>
        <TD className="whitespace-nowrap">
          <Badge tone={actionTone(e.action)}>{actionLabel(e.action)}</Badge>
        </TD>
        <TD className="max-w-64 min-w-44 text-[13px]">
          <div className="truncate">
            <Target e={e} onNavigate={() => setSelected(null)} />
          </div>
        </TD>
        <TD className="w-full max-w-0 min-w-64">
          <MetaSummary action={e.action} meta={e.meta} />
        </TD>
        <TD className="w-8 pr-3 text-right text-zinc-600">
          <ChevronRight className="inline size-4" />
        </TD>
      </TR>,
    );
  }

  const exportTo = (format: 'csv' | 'json') => {
    const a = document.createElement('a');
    a.href = auditExportUrl({ ...filters, from: fromOf(state.range) }, format);
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <>
      <PageHeader
        title="Audit log"
        description="Every change, sign-in and export: who did it, how and from where."
        actions={
          <>
            <ButtonLink to="/settings?tab=audit" variant="ghost" icon={<Radio />}>
              Streaming and retention
            </ButtonLink>
            <Menu
              trigger={({ toggle }) => (
                <Button icon={<Download />} onClick={toggle} disabled={!entries.length}>
                  Export
                </Button>
              )}
              header={<div className="px-2 pt-1 pb-1.5 text-[11px] text-zinc-500">{filtered || state.range !== 'all' ? 'Matching the current filters' : 'Everything kept'} · up to 50,000 events</div>}
              width="w-60"
              items={[
                { label: 'CSV for spreadsheets', icon: <FileSpreadsheet />, onClick: () => exportTo('csv') },
                { label: 'JSON for SIEM import', icon: <FileJson />, onClick: () => exportTo('json') },
              ]}
            />
          </>
        }
      />

      <div className="mb-4 grid grid-cols-2 gap-2 md:grid-cols-4">
        <QuickStat label={RANGES.find((r) => r.value === state.range)!.label === 'All time' ? 'Events kept' : `Events, ${RANGES.find((r) => r.value === state.range)!.label.toLowerCase()}`} value={counts.total} icon={<ScrollText />} />
        <QuickStat label="Failed sign-ins" value={counts.failed} icon={<ShieldX />} tone="rose" active={state.action.length === 1 && state.action[0] === 'login_failed'} onClick={() => only('action', 'login_failed')} />
        <QuickStat label="Through API keys" value={counts.apiKey} icon={<KeyRound />} tone="sky" active={state.via.length === 1 && state.via[0] === 'api_key'} onClick={() => only('via', 'api_key')} />
        <QuickStat label="Exports" value={counts.exports} icon={<Download />} tone="violet" active={state.action.length === 1 && state.action[0] === 'export'} onClick={() => only('action', 'export')} />
      </div>

      <Card className="mb-4 flex flex-col gap-2.5 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput value={search} onChange={setSearch} placeholder="Search names, emails, IPs, IDs and details…" className="min-w-64 flex-1 sm:w-auto" />
          <Select aria-label="Time range" value={state.range} onChange={(e) => update({ range: e.target.value })} options={RANGES.map((r) => ({ value: r.value, label: r.label }))} className="w-40" />
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4">
          <MultiSelect single value={state.actor ? [state.actor] : []} onChange={(v) => update({ actor: v[0] ?? null })} options={options.actors} placeholder="Any actor" emptyText="No actors in this range" />
          <MultiSelect value={state.action} onChange={(v) => update({ action: v })} options={options.actions} placeholder="Any action" emptyText="No actions in this range" />
          <MultiSelect value={state.entityType} onChange={(v) => update({ entity: v })} options={options.entities} placeholder="Any target type" emptyText="No targets in this range" />
          <MultiSelect value={state.via} onChange={(v) => update({ via: v })} options={options.via} placeholder="Any channel" emptyText="Nothing in this range" />
        </div>
        {(filtered || state.entityId) && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {state.entityId && (
              <span className="inline-flex items-center gap-1.5 rounded-md bg-zinc-800/80 py-0.5 pr-1 pl-2 text-zinc-300">
                History of <span className="font-mono text-[11px] text-zinc-100">{state.entityId.length > 12 ? `${state.entityId.slice(0, 8)}…` : state.entityId}</span>
                <button type="button" aria-label="Show every target" className="cursor-pointer rounded p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-100" onClick={() => update({ entityId: null })}>
                  <X className="size-3" />
                </button>
              </span>
            )}
            <button
              type="button"
              className="cursor-pointer text-zinc-500 hover:text-zinc-200"
              onClick={() => {
                setSearch('');
                clear();
              }}
            >
              Clear all filters
            </button>
          </div>
        )}
      </Card>

      {audit.isLoading ? (
        <LoadingState />
      ) : audit.error ? (
        <ErrorState error={audit.error} onRetry={() => void audit.refetch()} />
      ) : !entries.length ? (
        <Card>
          <EmptyState
            icon={<ScrollText />}
            title={filtered || state.range !== 'all' ? 'No events match' : 'No activity yet'}
            description={filtered || state.range !== 'all' ? 'Try a longer time range or fewer filters.' : 'Changes made in the app, through the API, by SCIM or by YAML imports show up here, along with every sign-in.'}
            action={
              filtered || state.range !== 'all' ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setSearch('');
                    clear();
                  }}
                >
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <>
          <Card className="overflow-hidden">
            <Table>
              <THead>
                <TH>Time</TH>
                <TH>Actor</TH>
                <TH>Action</TH>
                <TH>Target</TH>
                <TH>Details</TH>
                <TH className="w-8" />
              </THead>
              <tbody>{rows}</tbody>
            </Table>
          </Card>
          <div className="mt-4 flex items-center justify-between text-xs text-zinc-500">
            <span>
              Showing {pluralize(entries.length, 'event')}
              {!audit.hasNextPage && ' · that’s everything'}
            </span>
            {audit.hasNextPage && (
              <Button variant="secondary" loading={audit.isFetchingNextPage} onClick={() => void audit.fetchNextPage()}>
                Load older events
              </Button>
            )}
          </div>
        </>
      )}

      <EventDrawer
        event={selected}
        onClose={() => setSelected(null)}
        onFilterActor={(actor) => {
          setSelected(null);
          update({ actor });
        }}
        onFilterEntity={(entityType, entityId) => {
          setSelected(null);
          update({ entity: [entityType], entityId });
        }}
      />
    </>
  );
}
