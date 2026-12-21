import clsx from 'clsx';
import { ChevronLeft, ChevronRight, Flame, ListChecks, Lock, Plus, ShieldCheck, Siren, Timer, Users, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import { formatDurationMs, INCIDENT_SEVERITIES, SEVERITY_META, type IncidentListItem, type IncidentSeverity } from '@shared/incidents';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Stat, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, Select } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useDebounced, useDocumentTitle, useServices, useStatusPages, useUsers } from '../../lib/hooks';
import { useIncidentAnalytics, useIncidentCounts, useIncidentList, type IncidentQuery, type IncidentSort } from './api';
import { incidentHref, IncidentsNav, LiveDuration, SeverityChip, StateBadge, TagList, UserChip } from './common';
import { DeclareModal } from './DeclareModal';

type Tab = 'open' | 'active' | 'stable' | 'resolved' | 'all';
const PAGE = 50;
const TAB_STATES: Record<Tab, string | undefined> = { open: 'active,stable', active: 'active', stable: 'stable', resolved: 'resolved', all: undefined };
const SORTS: Array<{ value: IncidentSort; label: string }> = [
  { value: 'default', label: 'Open first' },
  { value: 'newest', label: 'Newest' },
  { value: 'oldest', label: 'Oldest' },
  { value: 'severity', label: 'Most severe' },
  { value: 'updated', label: 'Recently updated' },
];

const NINETY_DAYS = 90 * 86_400_000;

function FilterChip({ children, onClear }: { children: ReactNode; onClear: () => void }) {
  return (
    <Badge tone="accent" className="gap-1.5">
      {children}
      <button type="button" className="cursor-pointer text-accent-200 hover:text-zinc-50" onClick={onClear} aria-label="Clear filter">
        <X className="size-3" />
      </button>
    </Badge>
  );
}

function IncidentRow({ i, serviceNames }: { i: IncidentListItem; serviceNames: Map<string, string> }) {
  const navigate = useNavigate();
  const services = i.serviceIds.map((id) => serviceNames.get(id)).filter(Boolean) as string[];
  return (
    <TR onClick={() => navigate(incidentHref(i))}>
      <TD className="w-16">
        <SeverityChip severity={i.severity} />
      </TD>
      <TD className="w-full max-w-0 sm:min-w-64">
        <div className="flex items-start gap-2 sm:items-center">
          <span className="tabular shrink-0 pt-px font-mono text-[11.5px] text-zinc-500 sm:pt-0">{i.key}</span>
          {/* Two lines on phones, one truncated line from sm up. */}
          <Link to={incidentHref(i)} onClick={(e) => e.stopPropagation()} className="line-clamp-2 font-medium text-zinc-100 hover:underline sm:block sm:truncate">
            {i.title}
          </Link>
          {i.private && <Lock className="mt-0.5 size-3.5 shrink-0 text-zinc-500 sm:mt-0" aria-label="Private incident" />}
          {i.customerImpact && (
            <Badge tone="rose" title="Customers are affected">
              <span className="sm:hidden">Impact</span>
              <span className="hidden sm:inline">Customer impact</span>
            </Badge>
          )}
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs whitespace-nowrap text-zinc-500">
          {/* Phones have no State column. */}
          <span className="flex shrink-0 sm:hidden">
            <StateBadge state={i.state} />
          </span>
          {services.length ? <span className="truncate">{services.join(', ')}</span> : <span className="shrink-0">No services</span>}
          {i.statusPageId && (
            <>
              <span className="text-zinc-700">·</span>
              <span className="shrink-0 text-sky-300/80">On status page</span>
            </>
          )}
          {i.tags.length > 0 && (
            <span className="hidden min-w-0 items-center gap-1.5 sm:inline-flex">
              <span className="text-zinc-700">·</span>
              <TagList tags={i.tags} max={3} wrap={false} />
            </span>
          )}
        </div>
      </TD>
      <TD className="hidden w-24 sm:table-cell">
        <StateBadge state={i.state} />
      </TD>
      <TD className="hidden w-40 text-xs md:table-cell">
        <UserChip user={i.commander} fallback="No commander" />
      </TD>
      <TD className="hidden w-32 text-xs whitespace-nowrap sm:table-cell">
        <div className="flex items-center gap-1 text-zinc-300">
          <Timer className="size-3 text-zinc-500" />
          <LiveDuration from={i.declaredAt} to={i.resolvedAt} />
        </div>
        <div className="mt-0.5 text-zinc-500">
          <RelativeTime value={i.declaredAt} />
        </div>
      </TD>
      <TD className="hidden w-24 text-xs lg:table-cell">
        <div className="flex items-center gap-3 text-zinc-400">
          <span className={clsx('inline-flex items-center gap-1', !i.alertCount && 'text-zinc-600')} title={pluralize(i.alertCount, 'linked alert')}>
            <Siren className="size-3.5" />
            {i.alertCount}
          </span>
          <span className={clsx('inline-flex items-center gap-1', !i.openTasks && 'text-zinc-600')} title={pluralize(i.openTasks, 'open task')}>
            <ListChecks className="size-3.5" />
            {i.openTasks}
          </span>
        </div>
      </TD>
    </TR>
  );
}

export default function IncidentList() {
  useDocumentTitle('Incidents');
  const canAct = useCan('responder');
  const [params, setParams] = useSearchParams();
  const legacyId = params.get('id');
  const tab = (params.get('tab') as Tab) || 'open';
  const severity = params.get('severity') ?? '';
  const serviceId = params.get('serviceId') ?? '';
  const commanderId = params.get('commander') ?? '';
  const tag = params.get('tag') ?? '';
  const statusPageId = params.get('statusPageId') ?? '';
  const alertId = params.get('alertId') ?? '';
  const monitorId = params.get('monitorId') ?? '';
  const customerImpact = params.get('impact') === '1';
  const sort = (params.get('sort') as IncidentSort) || 'default';
  const [search, setSearch] = useState(params.get('q') ?? '');
  const q = useDebounced(search.trim(), 300);
  const [offset, setOffset] = useState(0);
  const [declareOpen, setDeclareOpen] = useState(params.get('declare') === '1');

  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  useEffect(() => {
    if (params.get('declare')) setParam('declare', '');
  }, []);

  useEffect(() => setOffset(0), [tab, severity, serviceId, commanderId, tag, statusPageId, alertId, monitorId, customerImpact, sort, q]);

  useEffect(() => {
    if ((params.get('q') ?? '') !== q) setParam('q', q);
  }, [q]);

  const filters: IncidentQuery = {
    severity: severity || undefined,
    serviceId: serviceId || undefined,
    commanderId: commanderId || undefined,
    tag: tag || undefined,
    statusPageId: statusPageId || undefined,
    alertId: alertId ? Number(alertId) : undefined,
    monitorId: monitorId || undefined,
    customerImpact: customerImpact || undefined,
    q: q || undefined,
  };
  const query: IncidentQuery = { ...filters, state: TAB_STATES[tab], sort, limit: PAGE, offset };
  const list = useIncidentList(query, { enabled: !legacyId });
  const counts = useIncidentCounts({ ...filters, state: TAB_STATES[tab] });
  const overall = useIncidentCounts({});
  const since = useMemo(() => new Date(Date.now() - NINETY_DAYS).toISOString(), []);
  const analytics = useIncidentAnalytics({ from: since });
  const services = useServices();
  const users = useUsers();
  const pages = useStatusPages();

  const serviceNames = useMemo(() => new Map((services.data ?? []).map((s) => [s.id, s.name])), [services.data]);
  const items = list.data ?? [];
  const total = counts.data?.total ?? 0;
  const filtersActive = Boolean(q || severity || serviceId || commanderId || tag || statusPageId || alertId || monitorId || customerImpact);
  const byState = counts.data?.byState;
  const nothingAtAll = overall.data?.total === 0;

  // Old links used /incidents?id=<uuid>.
  if (legacyId) return <Navigate to={incidentHref(legacyId)} replace />;

  const tabs: Array<{ value: Tab; label: string; count?: number | null }> = [
    { value: 'open', label: 'Open', count: byState ? byState.active + byState.stable : undefined },
    { value: 'active', label: 'Active', count: byState?.active },
    { value: 'stable', label: 'Stable', count: byState?.stable },
    { value: 'resolved', label: 'Resolved', count: byState?.resolved },
    { value: 'all', label: 'All', count: byState ? byState.active + byState.stable + byState.resolved : undefined },
  ];
  const active = overall.data?.byState.active;
  const stable = overall.data?.byState.stable;
  const mttr = analytics.data?.mttr;
  const statusPageName = statusPageId ? (pages.data?.find((p) => p.id === statusPageId)?.title ?? 'status page') : null;

  return (
    <>
      <PageHeader
        title="Incidents"
        description="Declare, coordinate and learn from incidents, from the first page to the postmortem."
        actions={
          canAct && (
            <Button variant="primary" icon={<Flame />} onClick={() => setDeclareOpen(true)}>
              Declare incident
            </Button>
          )
        }
      />
      <IncidentsNav />
      <DeclareModal open={declareOpen} onClose={() => setDeclareOpen(false)} />

      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Active"
          value={active ?? '—'}
          tone={active ? 'rose' : 'neutral'}
          icon={<Flame />}
          sub={active ? 'impact ongoing' : 'nothing on fire'}
        />
        <Stat label="Stable" value={stable ?? '—'} tone={stable ? 'amber' : 'neutral'} icon={<ShieldCheck />} sub="mitigated, monitoring" />
        <Stat
          label="Declared · 90d"
          value={analytics.data?.total ?? '—'}
          icon={<Users />}
          sub={analytics.data ? `${analytics.data.customerImpact} customer-facing` : undefined}
          to="/incidents/analytics"
        />
        <Stat
          label="MTTR · 90d"
          value={mttr?.median != null ? formatDurationMs(mttr.median) : '—'}
          icon={<Timer />}
          sub={mttr?.p90 != null ? `median · p90 ${formatDurationMs(mttr.p90)}` : 'median time to resolve'}
          to="/incidents/analytics"
        />
      </div>

      <Tabs tabs={tabs} value={tab} onChange={(v) => setParam('tab', v === 'open' ? '' : v)} className="mb-3" />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search title, summary or INC-…" className="w-full sm:w-72" />
        <Select
          value={severity}
          onChange={(e) => setParam('severity', e.target.value)}
          placeholder="All severities"
          options={[
            ...INCIDENT_SEVERITIES.map((s) => ({
              value: s,
              label: `${SEVERITY_META[s].label}${counts.data ? ` (${counts.data.bySeverity[s]})` : ''}`,
            })),
            // A list from a shared link ("SEV-1,SEV-2") has no option of its own.
            ...(severity && !(INCIDENT_SEVERITIES as readonly string[]).includes(severity)
              ? [{ value: severity, label: severity.split(',').map((s) => SEVERITY_META[s as IncidentSeverity]?.label ?? s).join(', ') }]
              : []),
          ]}
          className="w-40"
          aria-label="Severity"
        />
        <Select
          value={serviceId}
          onChange={(e) => setParam('serviceId', e.target.value)}
          placeholder="All services"
          options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
          className="w-44"
          aria-label="Service"
        />
        <Select
          value={commanderId}
          onChange={(e) => setParam('commander', e.target.value)}
          placeholder="Any commander"
          options={[{ value: 'me', label: 'Commanded by me' }, ...(users.data ?? []).map((u) => ({ value: u.id, label: u.name }))]}
          className="w-44"
          aria-label="Commander"
        />
        <Button size="sm" variant={customerImpact ? 'secondary' : 'ghost'} onClick={() => setParam('impact', customerImpact ? '' : '1')} aria-pressed={customerImpact}>
          <span className={clsx('size-1.5 rounded-full', customerImpact ? 'bg-rose-400' : 'bg-zinc-600')} />
          Customer impact
        </Button>
        {tag && <FilterChip onClear={() => setParam('tag', '')}>Tag: {tag}</FilterChip>}
        {statusPageId && <FilterChip onClear={() => setParam('statusPageId', '')}>Status page: {statusPageName}</FilterChip>}
        {alertId && <FilterChip onClear={() => setParam('alertId', '')}>Alert #{alertId}</FilterChip>}
        {monitorId && <FilterChip onClear={() => setParam('monitorId', '')}>Monitor</FilterChip>}
        {filtersActive && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setSearch('');
              const next = new URLSearchParams();
              if (tab !== 'open') next.set('tab', tab);
              if (sort !== 'default') next.set('sort', sort);
              setParams(next, { replace: true });
            }}
          >
            Clear filters
          </Button>
        )}
        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-zinc-500">{counts.data ? pluralize(total, 'incident') : ''}</span>
          <Select value={sort} onChange={(e) => setParam('sort', e.target.value === 'default' ? '' : e.target.value)} options={SORTS} className="w-40" inputSize="sm" aria-label="Sort" />
        </div>
      </div>

      <Card>
        {list.isLoading ? (
          <LoadingState />
        ) : list.error && !list.data ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : items.length === 0 ? (
          filtersActive ? (
            <EmptyState compact title="No incidents match your filters" description="Try a different search, severity, service or commander." />
          ) : nothingAtAll ? (
            <EmptyState
              icon={<Flame />}
              title="No incidents yet"
              description="Declare an incident when something needs a coordinated response. Opsvorn keeps the timeline, pages responders, updates your status page and drafts the postmortem."
              action={
                canAct && (
                  <Button icon={<Plus />} onClick={() => setDeclareOpen(true)}>
                    Declare incident
                  </Button>
                )
              }
            />
          ) : tab === 'open' || tab === 'active' || tab === 'stable' ? (
            <EmptyState icon={<ShieldCheck />} title="All quiet" description="No open incidents right now. Declared incidents stay here until they're resolved." />
          ) : (
            <EmptyState compact title="Nothing here" description="No incidents in this view." />
          )
        ) : (
          <div className={clsx('transition-opacity', list.isFetching && list.isPlaceholderData && 'opacity-60')}>
            <Table>
              <THead>
                <TH>Sev</TH>
                <TH>Incident</TH>
                <TH className="hidden sm:table-cell">State</TH>
                <TH className="hidden md:table-cell">Commander</TH>
                <TH className="hidden sm:table-cell">Duration</TH>
                <TH className="hidden lg:table-cell">Signals</TH>
              </THead>
              <tbody>
                {items.map((i) => (
                  <IncidentRow key={i.id} i={i} serviceNames={serviceNames} />
                ))}
              </tbody>
            </Table>
            {total > PAGE && (
              <div className="flex items-center justify-between border-t border-zinc-800/70 px-4 py-2.5 text-xs text-zinc-500">
                <span className="tabular">
                  {offset + 1}–{Math.min(offset + PAGE, total)} of {total}
                </span>
                <div className="flex gap-1">
                  <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={offset === 0} onClick={() => setOffset((o) => Math.max(0, o - PAGE))}>
                    Previous
                  </Button>
                  <Button size="xs" variant="ghost" disabled={offset + PAGE >= total} onClick={() => setOffset((o) => o + PAGE)}>
                    Next <ChevronRight className="size-3.5" />
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </Card>
    </>
  );
}
