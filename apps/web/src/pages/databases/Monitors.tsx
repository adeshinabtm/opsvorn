import { clsx } from 'clsx';
import { Pencil, Play, Plus, Table2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { DBM_MONITOR_LABELS, type DbmMonitor, type DbmMonitorState } from '@shared/dbm';
import { EmptyState, PageHeader, QueryState, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { useDbmInstances, useDbmMonitors } from './api';
import { MonitorForm } from './MonitorForm';
import { sortMonitors, useMonitorRun } from './parts';
import {
  Ago,
  caption,
  DbmNav,
  formatInterval,
  formatMonitorValue,
  InstancePicker,
  MONITOR_STATE,
  monitorPath,
  monitorExpectation,
  MonitorStateBadge,
  NoInstances,
  useDbmLink,
  useDbmParam,
} from './util';

const STATES: DbmMonitorState[] = ['alert', 'error', 'changed', 'learning', 'no_data', 'ok'];

export default function Monitors() {
  useDocumentTitle('Data monitors · Database Monitoring');
  const instances = useDbmInstances();
  const responder = useCan('responder');
  const [instance, setInstance] = useDbmParam('instance');
  const [stateParam, setState] = useDbmParam('state', 'all');
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const monitors = useDbmMonitors({ instanceId: instance || undefined });
  const creating = params.get('new') === '1';
  const editId = params.get('edit');
  const editing = editId ? (monitors.data?.find((m) => m.id === editId) ?? null) : null;
  const state = (STATES as string[]).includes(stateParam) ? (stateParam as DbmMonitorState) : 'all';

  const setForm = (key: 'new' | 'edit', value: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('new');
        next.delete('edit');
        if (value) next.set(key, value);
        return next;
      },
      { replace: true },
    );

  const counts = useMemo(() => {
    const c = Object.fromEntries(STATES.map((s) => [s, 0])) as Record<DbmMonitorState, number>;
    for (const m of monitors.data ?? []) c[m.state]++;
    return c;
  }, [monitors.data]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sortMonitors(monitors.data ?? []).filter(
      (m) =>
        (state === 'all' || m.state === state) &&
        (!q || [m.name, m.table, m.schema, m.column, m.instanceName, m.serviceName, DBM_MONITOR_LABELS[m.kind]].some((v) => v?.toLowerCase().includes(q))),
    );
  }, [monitors.data, search, state]);

  const none = instances.data && !instances.data.length;
  return (
    <>
      <PageHeader
        icon={<Table2 />}
        title="Data monitors"
        description="Watch the data itself: alert when a table stops receiving rows, its row count leaves its normal range, its columns change or a column fills with NULLs."
        actions={
          responder &&
          !none && (
            <Button variant="primary" icon={<Plus />} onClick={() => setForm('new', '1')}>
              New monitor
            </Button>
          )
        }
      />
      <DbmNav />
      {none ? (
        <Card>
          <NoInstances />
        </Card>
      ) : (
        <QueryState query={monitors}>
          {(list) =>
            list.length || instance ? (
              <>
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  <SegmentedControl<DbmMonitorState | 'all'>
                    value={state}
                    onChange={(v) => setState(v)}
                    options={[
                      { value: 'all', label: 'All', count: list.length },
                      ...STATES.filter((s) => counts[s] > 0 || s === state).map((s) => ({ value: s, label: MONITOR_STATE[s].label, count: counts[s] })),
                    ]}
                  />
                  <InstancePicker instances={instances.data ?? []} value={instance} onChange={setInstance} />
                  <SearchInput value={search} onChange={setSearch} placeholder="Filter by name, table or column…" className="sm:w-72" />
                  <span className="ml-auto text-xs text-zinc-500">
                    {shown.length === list.length ? `${list.length} monitor${list.length === 1 ? '' : 's'}` : `${shown.length} of ${list.length}`}
                  </span>
                </div>
                <Card className="overflow-hidden">
                  {shown.length ? (
                    <MonitorTable monitors={shown} onEdit={(id) => setForm('edit', id)} />
                  ) : (
                    <EmptyState compact title="No matching monitors" description="Try another state, instance or filter." />
                  )}
                </Card>
              </>
            ) : (
              <Card>
                <EmptyState
                  icon={<Table2 />}
                  title="Watch your tables, not just your queries"
                  description="Query metrics cannot tell you that a table stopped getting rows, a nightly load came in half empty, a column was dropped or a field quietly went NULL. Data monitors can, and they page the owning service like any other alert."
                  action={
                    responder && (
                      <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setForm('new', '1')}>
                        New monitor
                      </Button>
                    )
                  }
                />
              </Card>
            )
          }
        </QueryState>
      )}
      <MonitorForm open={creating || !!editing} monitor={editing} defaultInstanceId={instance || undefined} onClose={() => setForm('new', null)} />
    </>
  );
}

function MonitorTable({ monitors, onEdit }: { monitors: DbmMonitor[]; onEdit: (id: string) => void }) {
  const navigate = useNavigate();
  const link = useDbmLink();
  return (
    <Table>
      <THead>
        <TH className="w-28">State</TH>
        <TH>Monitor</TH>
        <TH>Last result</TH>
        <TH className="text-right">Value</TH>
        <TH className="text-right">Checked</TH>
        <TH className="w-0" />
      </THead>
      <tbody>
        {monitors.map((m) => {
          const expected = monitorExpectation(m);
          return (
            <TR key={m.id} onClick={() => navigate(link(monitorPath(m.id)))}>
              <TD>
                <MonitorStateBadge state={m.enabled ? m.state : 'no_data'} />
              </TD>
              <TD className="w-[45%] max-w-0">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium text-zinc-100">{m.name}</span>
                  {!m.enabled && <Badge tone="neutral">Paused</Badge>}
                </div>
                <div className="truncate text-xs text-zinc-500">
                  {caption(
                    DBM_MONITOR_LABELS[m.kind],
                    m.instanceName,
                    <span className="font-mono">
                      {m.database ? `${m.database}/` : ''}
                      {m.schema}.{m.table}
                      {m.column && m.kind !== 'volume' ? `.${m.column}` : ''}
                    </span>,
                    m.severity !== 'warning' && `${m.severity} severity`,
                  )}
                </div>
              </TD>
              <TD className="w-[55%] max-w-0">
                <div className={clsx('truncate text-xs', m.state === 'alert' ? 'text-rose-200' : m.state === 'error' ? 'text-amber-200' : 'text-zinc-400')} title={m.lastMessage ?? undefined}>
                  {m.lastMessage ?? 'Not checked yet'}
                </div>
              </TD>
              <TD className="text-right whitespace-nowrap">
                <div className="tabular text-zinc-200">{formatMonitorValue(m, m.lastValue)}</div>
                {expected && <div className="text-[11px] text-zinc-500">{expected}</div>}
              </TD>
              <TD className="text-right text-xs whitespace-nowrap text-zinc-500">
                <Ago ts={m.lastCheckedAt} fallback="never" />
                <div className="text-[11px] text-zinc-600">every {formatInterval(m.intervalSec)}</div>
              </TD>
              <TD onClick={(e) => e.stopPropagation()}>
                <RowActions monitor={m} onEdit={() => onEdit(m.id)} />
              </TD>
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}

function RowActions({ monitor, onEdit }: { monitor: DbmMonitor; onEdit: () => void }) {
  const responder = useCan('responder');
  const run = useMonitorRun(monitor);
  if (!responder) return null;
  return (
    <div className="flex items-center justify-end gap-0.5">
      {monitor.enabled && (
        <IconButton size="sm" label="Run now" disabled={run.isPending} onClick={() => run.mutate()}>
          <Play className={clsx(run.isPending && 'animate-pulse')} />
        </IconButton>
      )}
      <IconButton size="sm" label="Edit" onClick={onEdit}>
        <Pencil />
      </IconButton>
    </div>
  );
}
