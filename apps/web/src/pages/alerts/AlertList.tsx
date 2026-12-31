import { clsx } from 'clsx';
import { BellOff, BellRing, Check, CheckCheck, ChevronLeft, ChevronRight, Moon, Plus, Siren } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { alertSourceLabel } from '@shared/alertsource';
import { api } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDuration, pluralize } from '../../lib/format';
import { useAction, useAlertCounts, useAlerts, useAlertStats, useDebounced, useDocumentTitle, useServices } from '../../lib/hooks';
import type { AlertListItem } from '../../lib/types';
import { BulkBar, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Stat, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, SearchInput, Select } from '../../components/form';
import { AlertStatusBadge, SEVERITIES, SEVERITY_META, SeverityBadge } from '../../components/status';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { CreateAlertModal } from './CreateAlertModal';

type Tab = 'open' | 'triggered' | 'acknowledged' | 'resolved' | 'all';
const PAGE = 50;

function AlertRow({
  a,
  selectable,
  selected,
  onToggle,
  onAck,
  onResolve,
  busy,
}: {
  a: AlertListItem;
  selectable: boolean;
  selected: boolean;
  onToggle: () => void;
  onAck: () => void;
  onResolve: () => void;
  busy: boolean;
}) {
  const navigate = useNavigate();
  const snoozed = a.snoozedUntil && Date.parse(a.snoozedUntil) > Date.now();
  return (
    <TR onClick={() => navigate(`/alerts/${a.id}`)} selected={selected}>
      {selectable && (
        <TD onClick={(e) => e.stopPropagation()} className="w-8">
          <Checkbox ariaLabel={`Select alert ${a.id}`} checked={selected} onChange={onToggle} disabled={a.status === 'resolved'} />
        </TD>
      )}
      <TD className="hidden w-28 sm:table-cell">
        <AlertStatusBadge status={a.status} />
      </TD>
      <TD className="w-full max-w-0 sm:min-w-64">
        <div className="mb-1.5 flex items-center gap-1.5 text-xs whitespace-nowrap text-zinc-500 sm:hidden">
          <AlertStatusBadge status={a.status} />
          <SeverityBadge severity={a.severity} />
          <RelativeTime value={a.createdAt} className="ml-auto" />
        </div>
        <div className="flex items-start gap-2 sm:items-center">
          <span className="tabular shrink-0 text-xs leading-5 text-zinc-500">#{a.id}</span>
          <Link to={`/alerts/${a.id}`} onClick={(e) => e.stopPropagation()} className="line-clamp-2 min-w-0 font-medium text-zinc-100 hover:underline sm:line-clamp-1 sm:break-all">
            {a.summary}
          </Link>
          {a.dedupCount > 0 && (
            <Badge tone="neutral" title="Events merged into this alert, including the original">
              ×{a.dedupCount + 1}
            </Badge>
          )}
          {snoozed && <Badge tone="sky" title="Paging is snoozed"><Moon className="size-3" /><span className="sr-only sm:not-sr-only">Snoozed</span></Badge>}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-zinc-500">
          <span>{a.serviceName ?? 'Unknown service'}</span>
          {a.monitorName && (
            <>
              <span className="text-zinc-700">·</span>
              <span className="truncate">{a.monitorName}</span>
            </>
          )}
          <span className="text-zinc-700">·</span>
          <span>{alertSourceLabel(a.source)}</span>
          {a.status === 'acknowledged' && a.acknowledgedByName && (
            <>
              <span className="text-zinc-700">·</span>
              <span className="text-amber-300/80">ack by {a.acknowledgedByName}</span>
            </>
          )}
          {a.status === 'resolved' && a.resolvedByName && (
            <>
              <span className="text-zinc-700">·</span>
              <span>resolved by {a.resolvedByName}</span>
            </>
          )}
        </div>
      </TD>
      <TD className="hidden sm:table-cell">
        <SeverityBadge severity={a.severity} />
      </TD>
      <TD className="hidden text-xs whitespace-nowrap text-zinc-400 md:table-cell">
        <RelativeTime value={a.createdAt} />
      </TD>
      <TD className="hidden text-xs whitespace-nowrap text-zinc-500 lg:table-cell">
        {a.status === 'resolved' && a.resolvedAt
          ? `lasted ${formatDuration((new Date(a.resolvedAt).getTime() - new Date(a.createdAt).getTime()) / 1000)}`
          : a.escalationStep > 0 || a.escalationLoops > 0
            ? `step ${a.escalationStep + 1}${a.escalationLoops ? ` · loop ${a.escalationLoops}` : ''}`
            : ''}
      </TD>
      {selectable && (
        <TD onClick={(e) => e.stopPropagation()} className="w-20 text-right">
          {a.status !== 'resolved' && (
            <div className="flex justify-end gap-1">
              {a.status === 'triggered' && (
                <IconButton label="Acknowledge" size="sm" onClick={onAck} disabled={busy}>
                  <Check />
                </IconButton>
              )}
              <IconButton label="Resolve" size="sm" onClick={onResolve} disabled={busy}>
                <CheckCheck />
              </IconButton>
            </div>
          )}
        </TD>
      )}
    </TR>
  );
}

export default function AlertList() {
  useDocumentTitle('Alerts');
  const canAct = useCan('responder');
  const [params, setParams] = useSearchParams();
  const tab = (params.get('status') as Tab) || 'open';
  const severity = params.get('severity') ?? '';
  const serviceId = params.get('serviceId') ?? '';
  const monitorId = params.get('monitorId') ?? '';
  const [search, setSearch] = useState(params.get('q') ?? '');
  const q = useDebounced(search.trim(), 300);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [createOpen, setCreateOpen] = useState(false);

  const setParam = (key: string, value: string) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value) next.set(key, value);
      else next.delete(key);
      return next;
    }, { replace: true });
  };

  useEffect(() => {
    setOffset(0);
    setSelected(new Set());
  }, [tab, severity, serviceId, monitorId, q]);

  useEffect(() => {
    setParams((prev) => {
      if ((prev.get('q') ?? '') === q) return prev;
      const next = new URLSearchParams(prev);
      if (q) next.set('q', q);
      else next.delete('q');
      return next;
    }, { replace: true });
  }, [q, setParams]);

  const alerts = useAlerts({
    status: tab,
    q: q || undefined,
    severity: severity || undefined,
    serviceId: serviceId || undefined,
    monitorId: monitorId || undefined,
    limit: PAGE,
    offset,
  });
  const filtersActive = Boolean(q || severity || serviceId || monitorId);
  const counts = useAlertCounts(filtersActive ? { q: q || undefined, severity: severity || undefined, serviceId: serviceId || undefined, monitorId: monitorId || undefined } : undefined);
  const stats = useAlertStats(30);
  const services = useServices();

  const items = useMemo(() => alerts.data?.items ?? [], [alerts.data]);
  const total = alerts.data?.total ?? 0;
  const actionable = items.filter((a) => a.status !== 'resolved');
  const selectedIds = [...selected].filter((id) => items.some((a) => a.id === id && a.status !== 'resolved'));
  const allSelected = actionable.length > 0 && actionable.every((a) => selected.has(a.id));
  const invalidate = ['alerts', 'alert', 'alert-counts', 'alert-stats', 'overview', 'services', 'service'];
  const bulk = useAction(({ ids, action }: { ids: number[]; action: 'ack' | 'resolve' }) => api.bulkAlerts(ids, action), {
    invalidate,
    success: (r, v) => `${v.action === 'ack' ? 'Acknowledged' : 'Resolved'} ${pluralize(r.changed, 'alert')}`,
    onSuccess: () => setSelected(new Set()),
  });
  const single = useAction(({ id, action }: { id: number; action: 'ack' | 'resolve' }) => (action === 'ack' ? api.ackAlert(id) : api.resolveAlert(id)), {
    invalidate,
    success: (_r, v) => `Alert #${v.id} ${v.action === 'ack' ? 'acknowledged' : 'resolved'}`,
  });

  const toggle = (id: number) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const open = counts.data?.open;
  const triggered = counts.data?.triggered;
  const tabs: Array<{ value: Tab; label: string; count?: number | null }> = [
    { value: 'open', label: 'Open', count: open },
    { value: 'triggered', label: 'Triggered', count: triggered },
    { value: 'acknowledged', label: 'Acknowledged', count: open !== undefined && triggered !== undefined ? open - triggered : undefined },
    { value: 'resolved', label: 'Resolved' },
    { value: 'all', label: 'All' },
  ];

  const monitorFilterName = monitorId ? (items.find((a) => a.monitorId === monitorId)?.monitorName ?? 'monitor') : null;

  return (
    <>
      <PageHeader
        title="Alerts"
        description="Everything that paged, or would have paged, your team."
        actions={
          canAct && (
            <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)} disabled={!services.data?.length}>
              Create alert
            </Button>
          )
        }
      />
      <CreateAlertModal open={createOpen} onClose={() => setCreateOpen(false)} />

      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Triggered" value={triggered ?? '—'} tone={triggered ? 'rose' : 'neutral'} icon={<Siren />} sub="waiting for a responder" />
        <Stat
          label="Acknowledged"
          value={open !== undefined && triggered !== undefined ? open - triggered : '—'}
          tone={open && triggered !== undefined && open - triggered > 0 ? 'amber' : 'neutral'}
          icon={<BellRing />}
          sub="being worked on"
        />
        <Stat label="MTTA · 30d" value={stats.data?.mttaSeconds != null ? formatDuration(stats.data.mttaSeconds) : '—'} sub={stats.data ? pluralize(stats.data.total, 'alert') : undefined} />
        <Stat
          label="MTTR · 30d"
          value={stats.data?.mttrSeconds != null ? formatDuration(stats.data.mttrSeconds) : '—'}
          sub={stats.data ? `${stats.data.escalated} escalated` : undefined}
        />
      </div>

      <Tabs tabs={tabs} value={tab} onChange={(v) => setParam('status', v === 'open' ? '' : v)} className="mb-3" />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search summary, details or #id…" className="w-full sm:w-72" />
        <Select
          value={severity}
          onChange={(e) => setParam('severity', e.target.value)}
          placeholder="All severities"
          options={SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label }))}
          className="w-36"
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
        {monitorId && (
          <Badge tone="accent" className="gap-1.5">
            Monitor: {monitorFilterName}
            <button type="button" className="cursor-pointer text-accent-200 hover:text-zinc-50" onClick={() => setParam('monitorId', '')} aria-label="Clear monitor filter">
              ×
            </button>
          </Badge>
        )}
        {filtersActive && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setSearch('');
              setParams((prev) => {
                const next = new URLSearchParams();
                const status = prev.get('status');
                if (status && status !== 'open') next.set('status', status);
                return next;
              }, { replace: true });
            }}
          >
            Clear filters
          </Button>
        )}
        <span className="ml-auto text-xs text-zinc-500">{alerts.data && !alerts.error ? pluralize(total, 'alert') : ''}</span>
      </div>

      <Card>
        {alerts.isLoading ? (
          <LoadingState />
        ) : alerts.error && (alerts.isPlaceholderData || !alerts.data) ? (
          <ErrorState error={alerts.error} onRetry={() => void alerts.refetch()} />
        ) : items.length === 0 ? (
          filtersActive ? (
            <EmptyState compact title="No alerts match your filters" description="Try a different search, severity or service." />
          ) : tab === 'open' || tab === 'triggered' || tab === 'acknowledged' ? (
            <EmptyState
              icon={<BellOff />}
              title="All clear"
              description="No open alerts right now. Alerts are created by monitors, integrations and manual pages."
              action={
                canAct && (
                  <Button icon={<Plus />} onClick={() => setCreateOpen(true)} disabled={!services.data?.length}>
                    Create alert
                  </Button>
                )
              }
            />
          ) : (
            <EmptyState icon={<BellOff />} title="No alerts yet" description="When a monitor fails or an integration sends an event, alerts show up here." />
          )
        ) : (
          <div className={clsx('transition-opacity', alerts.isFetching && alerts.isPlaceholderData && 'opacity-60')}>
            <Table>
              <THead>
                {canAct && (
                  <TH className="w-8">
                    <Checkbox
                      ariaLabel="Select all"
                      checked={allSelected}
                      indeterminate={!allSelected && actionable.some((a) => selected.has(a.id))}
                      onChange={(v) => setSelected(v ? new Set(actionable.map((a) => a.id)) : new Set())}
                      disabled={!actionable.length}
                    />
                  </TH>
                )}
                <TH className="hidden sm:table-cell">Status</TH>
                <TH>Alert</TH>
                <TH className="hidden sm:table-cell">Severity</TH>
                <TH className="hidden md:table-cell">Created</TH>
                <TH className="hidden lg:table-cell" />
                {canAct && <TH />}
              </THead>
              <tbody>
                {items.map((a) => (
                  <AlertRow
                    key={a.id}
                    a={a}
                    selectable={canAct}
                    selected={selected.has(a.id)}
                    onToggle={() => toggle(a.id)}
                    onAck={() => single.mutate({ id: a.id, action: 'ack' })}
                    onResolve={() => single.mutate({ id: a.id, action: 'resolve' })}
                    busy={single.isPending && single.variables?.id === a.id}
                  />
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
      {canAct && selectedIds.length > 0 && (
        <BulkBar count={selectedIds.length} onClear={() => setSelected(new Set())}>
          <Button size="sm" icon={<Check />} loading={bulk.isPending && bulk.variables?.action === 'ack'} onClick={() => bulk.mutate({ ids: selectedIds, action: 'ack' })}>
            Acknowledge
          </Button>
          <Button
            size="sm"
            variant="success"
            icon={<CheckCheck />}
            loading={bulk.isPending && bulk.variables?.action === 'resolve'}
            onClick={async () => {
              if (
                selectedIds.length < 5 ||
                (await confirmDialog({ title: `Resolve ${pluralize(selectedIds.length, 'alert')}?`, message: 'Escalation stops and responders are notified that the alerts were resolved.', confirmLabel: 'Resolve' }))
              )
                bulk.mutate({ ids: selectedIds, action: 'resolve' });
            }}
          >
            Resolve
          </Button>
        </BulkBar>
      )}

    </>
  );
}
