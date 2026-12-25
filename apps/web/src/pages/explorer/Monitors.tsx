// SQL monitors: a query evaluated on an interval whose numeric column is compared with a threshold,
// one alert per group (e.g. per customer tier), paging the service's escalation policy.
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { BellRing, CircleAlert, Eye, Pencil, Play, Plus, Siren, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { CodeBlock, DescriptionList, EmptyState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Drawer, Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { http } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatInterval, formatMs, formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle, useServices } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import {
  explorerErrorText,
  KEY,
  MIN_INTERVAL_SECONDS,
  MONITOR_OPS,
  previewMonitor,
  SEVERITIES,
  useSqlMonitors,
  type MonitorGroupState,
  type MonitorInput,
  type MonitorOp,
  type MonitorPreview,
  type Severity,
  type SqlMonitor,
} from './api';
import { minutesText, paramsFor, rangeOptions, SqlField, useOwnerName, useRouteDraft, useSqlCheck } from './forms';
import { ExplorerHeader, StatusBadge, useParam } from './shared';

export interface MonitorDraft {
  sql: string;
  params: Record<string, string>;
  name: string;
  queryId: string | null;
}

type StatusFilter = 'all' | 'alert' | 'ok' | 'other';
type EvaluateOut = { status: string; error: string | null; paged: number; resolved: number; state: SqlMonitor['state'] | null };

const SEVERITY_TONES: Record<Severity, 'rose' | 'orange' | 'amber' | 'sky'> = { critical: 'rose', high: 'orange', warning: 'amber', info: 'sky' };
const RANGE_CHOICES = [5, 15, 30, 60, 180, 360, 720, 1440, 4320, 10080];
const INTERVAL_CHOICES = [30, 60, 120, 300, 600, 900, 1800, 3600, 21600, 43200, 86400];
const intervalText = (s: number) => (s < 60 ? pluralize(s, 'second') : minutesText(s / 60));

export default function Monitors() {
  useDocumentTitle('SQL monitors');
  const { id: openId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const canWrite = useCan('responder');
  const monitors = useSqlMonitors();
  const services = useServices();
  const ownerName = useOwnerName();
  const draft = useRouteDraft<MonitorDraft>('monitorDraft');
  const [form, setForm] = useState<{ monitor: SqlMonitor | null; draft: MonitorDraft | null } | null>(draft ? { monitor: null, draft } : null);
  const [search, setSearch] = useParam('search');
  const [statusParam, setStatus] = useParam('status', 'all');
  const status = (['all', 'alert', 'ok', 'other'].includes(statusParam) ? statusParam : 'all') as StatusFilter;

  const serviceName = useMemo(() => new Map((services.data ?? []).map((s) => [s.id, s.name])), [services.data]);
  const all = monitors.data ?? [];
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const rank = (m: SqlMonitor) => (m.status === 'alert' ? 0 : m.status === 'error' ? 1 : 2);
    return all
      .filter((m) => status === 'all' || (status === 'other' ? m.status !== 'alert' && m.status !== 'ok' : m.status === status))
      .filter((m) => !needle || `${m.name}\n${m.description}\n${serviceName.get(m.serviceId) ?? ''}\n${m.sql}`.toLowerCase().includes(needle))
      .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }, [all, status, search, serviceName]);
  const selected = openId ? (all.find((m) => m.id === openId) ?? null) : null;
  const openMonitor = (m: SqlMonitor) => navigate(`/explorer/monitors/${m.id}${location.search}`);
  const closeMonitor = () => navigate(`/explorer/monitors${location.search}`);

  const toggle = useAction((m: SqlMonitor) => http.patch<SqlMonitor>(`/explorer/monitors/${m.id}`, { enabled: !m.enabled }), {
    invalidate: [[KEY, 'monitors']],
    success: (m) => (m.enabled ? `${m.name} enabled` : `${m.name} disabled; its alerts were resolved`),
  });
  const evaluate = useAction((m: SqlMonitor) => http.post<EvaluateOut>(`/explorer/monitors/${m.id}/evaluate`), {
    invalidate: [[KEY, 'monitors']],
    silent: true,
    onSuccess: (out, m) => {
      if (out.error) return toast.error(`${m.name}: ${out.error}`);
      const breaching = out.state?.breaching ?? 0;
      const changes = [out.paged && `paged ${out.paged}`, out.resolved && `resolved ${out.resolved}`].filter(Boolean).join(', ');
      toast.success(`${m.name}: ${breaching ? `${pluralize(breaching, 'group')} breaching` : 'all groups OK'}${changes ? ` (${changes})` : ''}`);
    },
    onError: (err) => toast.error(explorerErrorText(err)),
  });
  const remove = useAction((m: SqlMonitor) => http.del(`/explorer/monitors/${m.id}`), {
    invalidate: [[KEY, 'monitors']],
    success: (_, m) => `Deleted ${m.name}`,
    onSuccess: (_, m) => {
      if (openId === m.id) closeMonitor();
    },
  });
  const askRemove = async (m: SqlMonitor) => {
    if (await confirmDialog({ title: `Delete ${m.name}?`, message: 'Its open alerts are resolved and it stops paging.', confirmLabel: 'Delete', danger: true })) remove.mutate(m);
  };
  const actions = { evaluate, toggle, edit: (m: SqlMonitor) => setForm({ monitor: m, draft: null }), remove: askRemove };

  return (
    <div>
      <ExplorerHeader
        tab="monitors"
        actions={
          canWrite && (
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setForm({ monitor: null, draft: null })}>
              New SQL monitor
            </Button>
          )
        }
      />
      {all.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <SearchInput value={search} onChange={(v) => setSearch(v)} placeholder="Search monitors…" className="w-full sm:w-80" />
          <SegmentedControl<StatusFilter>
            size="sm"
            value={status}
            onChange={(v) => setStatus(v)}
            options={[
              { value: 'all', label: 'All', count: all.length },
              { value: 'alert', label: 'Alerting', count: all.filter((m) => m.status === 'alert').length },
              { value: 'ok', label: 'OK', count: all.filter((m) => m.status === 'ok').length },
              { value: 'other', label: 'Other', count: all.filter((m) => m.status !== 'ok' && m.status !== 'alert').length },
            ]}
          />
        </div>
      )}
      <Card>
        {monitors.isLoading ? (
          <LoadingState />
        ) : !rows.length ? (
          <EmptyState
            icon={<Siren />}
            title={all.length ? 'No monitors match' : 'No SQL monitors yet'}
            description={
              all.length
                ? 'Try another search or filter.'
                : 'Page on anything a query can compute: 5xx rate per customer tier, failed payments by region, LLM spend per team, backlog of unacknowledged incidents. Each group alerts on its own.'
            }
            action={
              canWrite &&
              !all.length && (
                <Button variant="primary" icon={<Plus />} onClick={() => setForm({ monitor: null, draft: null })}>
                  New SQL monitor
                </Button>
              )
            }
          />
        ) : (
          <Table>
            <THead>
              <TH>Status</TH>
              <TH>Monitor</TH>
              <TH>Condition</TH>
              <TH>Schedule</TH>
              <TH>Pages</TH>
              <TH>Groups</TH>
              <TH>On</TH>
              <TH className="w-px" />
            </THead>
            <tbody>
              {rows.map((m) => (
                <TR key={m.id} onClick={() => openMonitor(m)} selected={m.id === openId}>
                  <TD>
                    <StatusBadge status={m.status} title={m.lastError ?? undefined} />
                  </TD>
                  <TD className="max-w-[18rem]">
                    <div className="truncate font-medium text-zinc-100">{m.name}</div>
                    <div className="truncate text-xs text-zinc-500">{m.description || ownerName(m.ownerId)}</div>
                  </TD>
                  <TD className="max-w-[18rem]">
                    <Condition monitor={m} />
                  </TD>
                  <TD className="whitespace-nowrap text-xs">
                    <div className="text-zinc-300">Every {formatInterval(m.intervalSeconds)}</div>
                    <div className="text-zinc-500">Last {minutesText(m.rangeMinutes)}</div>
                  </TD>
                  <TD className="whitespace-nowrap">
                    <div className="text-zinc-200">{serviceName.get(m.serviceId) ?? 'Unknown service'}</div>
                    <Badge tone={SEVERITY_TONES[m.severity]} className="mt-0.5">
                      {m.severity}
                    </Badge>
                  </TD>
                  <TD className="whitespace-nowrap text-xs">
                    <GroupsSummary monitor={m} />
                  </TD>
                  <TD>
                    <div onClick={(e) => e.stopPropagation()}>
                      <Toggle size="sm" checked={m.enabled} disabled={!canWrite || !m.canEdit || toggle.isPending} onChange={() => toggle.mutate(m)} label={<span className="sr-only">Enabled</span>} />
                    </div>
                  </TD>
                  <TD>
                    <div className="flex items-center justify-end gap-0.5" onClick={(e) => e.stopPropagation()}>
                      {canWrite && m.enabled && (
                        <IconButton label="Evaluate now" size="sm" disabled={evaluate.isPending} onClick={() => evaluate.mutate(m)}>
                          <Play className={clsx(evaluate.isPending && evaluate.variables?.id === m.id && 'animate-pulse')} />
                        </IconButton>
                      )}
                      {canWrite && m.canEdit && (
                        <IconButton label="Edit" size="sm" onClick={() => actions.edit(m)}>
                          <Pencil />
                        </IconButton>
                      )}
                      {canWrite && m.canEdit && (
                        <IconButton label="Delete" size="sm" className="hover:text-rose-300" onClick={() => void askRemove(m)}>
                          <Trash2 />
                        </IconButton>
                      )}
                    </div>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      <MonitorDrawer
        open={Boolean(openId)}
        loading={monitors.isLoading}
        monitor={selected}
        onClose={closeMonitor}
        serviceName={serviceName.get(selected?.serviceId ?? '')}
        ownerName={ownerName}
        canWrite={canWrite}
        actions={actions}
      />
      <MonitorForm open={Boolean(form)} onClose={() => setForm(null)} monitor={form?.monitor ?? null} draft={form?.draft ?? null} />
    </div>
  );
}

function Condition({ monitor: m }: { monitor: SqlMonitor }) {
  return (
    <div className="min-w-0">
      <code className="font-mono text-xs text-zinc-200">
        {m.valueColumn} {m.op} {formatNumber(m.threshold)}
      </code>
      <div className="truncate text-xs text-zinc-500">{m.groupColumns.length ? `per ${m.groupColumns.join(', ')}` : 'whole result'}</div>
    </div>
  );
}

function GroupsSummary({ monitor: m }: { monitor: SqlMonitor }) {
  const groups = Object.keys(m.state.groups ?? {}).length;
  const breaching = m.state.breaching ?? 0;
  if (!m.lastRunAt) return <span className="text-zinc-500">Not evaluated yet</span>;
  return (
    <div>
      <div className={breaching ? 'text-rose-300' : 'text-zinc-300'}>{breaching ? `${breaching} of ${pluralize(groups, 'group')} breaching` : pluralize(groups, 'group')}</div>
      <div className="text-zinc-500">
        <RelativeTime value={m.lastRunAt} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ detail

interface MonitorActions {
  evaluate: { mutate: (m: SqlMonitor) => void; isPending: boolean };
  toggle: { mutate: (m: SqlMonitor) => void; isPending: boolean };
  edit: (m: SqlMonitor) => void;
  remove: (m: SqlMonitor) => Promise<void>;
}

function MonitorDrawer({
  open,
  loading,
  monitor: m,
  onClose,
  serviceName,
  ownerName,
  canWrite,
  actions,
}: {
  open: boolean;
  loading: boolean;
  monitor: SqlMonitor | null;
  onClose: () => void;
  serviceName: string | undefined;
  ownerName: (id: string | null) => string;
  canWrite: boolean;
  actions: MonitorActions;
}) {
  const groups = useMemo(
    () =>
      Object.entries(m?.state.groups ?? {}).sort(
        ([ka, a], [kb, b]) => Number(b.alerting) - Number(a.alerting) || (b.value ?? -Infinity) - (a.value ?? -Infinity) || ka.localeCompare(kb),
      ),
    [m?.state.groups],
  );
  return (
    <Drawer
      open={open}
      onClose={onClose}
      size="xl"
      title={m ? m.name : loading ? 'Loading…' : 'Monitor not found'}
      description={m?.description || undefined}
      footer={
        m && (
          <div className="flex w-full flex-wrap items-center gap-2">
            {canWrite && m.enabled && (
              <Button size="sm" icon={<Play />} loading={actions.evaluate.isPending} onClick={() => actions.evaluate.mutate(m)}>
                Evaluate now
              </Button>
            )}
            <ButtonLink size="sm" variant="secondary" to={m.queryId ? `/explorer?q=${m.queryId}` : `/explorer?sql=${encodeURIComponent(m.sql)}`} icon={<Eye />}>
              Open in editor
            </ButtonLink>
            {canWrite && m.canEdit && (
              <Button size="sm" icon={<Pencil />} onClick={() => actions.edit(m)}>
                Edit
              </Button>
            )}
            {canWrite && m.canEdit && (
              <Button size="sm" variant="ghost" className="ml-auto hover:text-rose-300" icon={<Trash2 />} onClick={() => void actions.remove(m)}>
                Delete
              </Button>
            )}
          </div>
        )
      }
    >
      {!m ? (
        loading ? (
          <LoadingState />
        ) : (
          <EmptyState compact icon={<Siren />} title="Monitor not found" description="It may have been deleted." />
        )
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={m.status} />
            <Badge tone={SEVERITY_TONES[m.severity]}>{m.severity}</Badge>
            {!m.enabled && <Badge>Disabled</Badge>}
          </div>
          {m.lastError && (
            <div className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/5 px-3 py-2.5 text-xs text-rose-200">
              <CircleAlert className="mt-px size-4 shrink-0 text-rose-400" />
              <p className="min-w-0 break-words">{m.lastError}</p>
            </div>
          )}
          <DescriptionList
            items={[
              [
                'Alerts when',
                <span>
                  <code className="font-mono text-xs">
                    {m.valueColumn} {m.op} {formatNumber(m.threshold)}
                  </code>{' '}
                  {m.groupColumns.length ? (
                    <span className="text-zinc-400">for each {m.groupColumns.join(' × ')}</span>
                  ) : (
                    <span className="text-zinc-400">in any row</span>
                  )}
                </span>,
              ],
              ['Time range', `Last ${minutesText(m.rangeMinutes)} at each evaluation`],
              ['Evaluates', `Every ${intervalText(m.intervalSeconds)}`],
              [
                'Pages',
                <span>
                  <Link to={`/services/${m.serviceId}`} className="hover:underline">
                    {serviceName ?? 'Unknown service'}
                  </Link>{' '}
                  <span className="text-zinc-400">({m.severity})</span>
                </span>,
              ],
              ['Last evaluated', m.lastRunAt ? <RelativeTime value={m.lastRunAt} /> : 'Not yet'],
              m.enabled && ['Next evaluation', m.nextRunAt ? <RelativeTime value={m.nextRunAt} /> : '—'],
              m.state.elapsedMs !== undefined && ['Query time', formatMs(m.state.elapsedMs)],
              ['Owner', `${ownerName(m.ownerId)} (the query runs with the owner's access)`],
              m.queryId && ['Saved query', <Link to={`/explorer?q=${m.queryId}`} className="hover:underline">Open</Link>],
              ['Created', formatDateTime(m.createdAt)],
            ]}
          />
          <div>
            <h3 className="mb-2 text-sm font-semibold text-zinc-100">
              Groups{' '}
              {groups.length > 0 && (
                <span className="font-normal text-zinc-500">
                  ({m.state.breaching ?? 0} of {groups.length} breaching)
                </span>
              )}
            </h3>
            {groups.length ? (
              <GroupsTable groups={groups} />
            ) : (
              <p className="text-xs text-zinc-500">{m.lastRunAt ? 'The last evaluation returned no rows.' : 'Groups appear after the first evaluation.'}</p>
            )}
            {(m.state.suppressed ?? 0) > 0 && (
              <p className="mt-2 text-xs text-zinc-500">
                {pluralize(m.state.suppressed ?? 0, 'group')} still breaching after a person resolved the alert; they page again once they recover and breach anew.
              </p>
            )}
          </div>
          <CodeBlock label="Query" code={m.sql} />
          {Object.keys(m.params).length > 0 && (
            <p className="font-mono text-xs text-zinc-400">
              {Object.entries(m.params)
                .map(([k, v]) => `{{${k}}} = ${v}`)
                .join('   ')}
            </p>
          )}
        </div>
      )}
    </Drawer>
  );
}

function GroupsTable({ groups, preview }: { groups: Array<[string, MonitorGroupState]>; preview?: boolean }) {
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800">
      <table className="w-full border-collapse text-left text-xs">
        <thead className="border-b border-zinc-800 bg-zinc-900/60 text-[11px] tracking-wide text-zinc-500 uppercase">
          <tr>
            <th className="px-3 py-1.5 font-medium">Group</th>
            <th className="px-3 py-1.5 text-right font-medium">Value</th>
            <th className="px-3 py-1.5 font-medium">State</th>
            <th className="px-3 py-1.5 font-medium" />
          </tr>
        </thead>
        <tbody>
          {groups.slice(0, 200).map(([key, g]) => (
            <tr key={key} className="border-b border-zinc-800/50 last:border-b-0">
              <td className="px-3 py-1.5">
                <Labels labels={g.labels} />
              </td>
              <td className={clsx('tabular px-3 py-1.5 text-right font-mono', g.alerting ? 'text-rose-300' : 'text-zinc-200')}>{g.value === null ? 'NULL' : formatNumber(g.value)}</td>
              <td className="px-3 py-1.5 whitespace-nowrap">
                {preview ? (
                  g.alerting ? (
                    <span className="text-rose-300">Would alert</span>
                  ) : (
                    <span className="text-zinc-400">OK</span>
                  )
                ) : g.alerting ? (
                  <span className="text-rose-300">
                    Alerting since <RelativeTime value={g.since} />
                  </span>
                ) : (
                  <span className="text-zinc-400">
                    OK since <RelativeTime value={g.since} />
                  </span>
                )}
              </td>
              <td className="px-3 py-1.5 text-right">
                {g.alertId !== undefined && (
                  <Link to={`/alerts/${g.alertId}`} className="inline-flex items-center gap-1 text-accent-300 hover:underline">
                    <BellRing className="size-3" /> Alert #{g.alertId}
                  </Link>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {groups.length > 200 && <p className="border-t border-zinc-800 px-3 py-1.5 text-[11px] text-zinc-500">Showing 200 of {pluralize(groups.length, 'group')}.</p>}
    </div>
  );
}

function Labels({ labels }: { labels: Record<string, string> }) {
  const entries = Object.entries(labels);
  if (!entries.length) return <span className="text-zinc-500">All rows</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {entries.map(([k, v]) => (
        <span key={k} className="rounded bg-zinc-800/80 px-1.5 py-px font-mono text-[11px]">
          <span className="text-zinc-500">{k}=</span>
          <span className="text-zinc-200">{v === '' ? '∅' : v}</span>
        </span>
      ))}
    </span>
  );
}

// ------------------------------------------------------------------ form

const EXAMPLE = `-- one row per group, with a numeric column to compare with the threshold
SELECT service,
       round(100.0 * count_if(http_status >= 500) / count(*), 2) AS error_pct
FROM spans
WHERE is_entry
GROUP BY service
HAVING count(*) >= 20`;

function MonitorForm({ open, onClose, monitor, draft }: { open: boolean; onClose: () => void; monitor: SqlMonitor | null; draft: MonitorDraft | null }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const services = useServices();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [sql, setSql] = useState('');
  const [params, setParams] = useState<Record<string, string>>({});
  const [queryId, setQueryId] = useState<string | null>(null);
  const [valueColumn, setValueColumn] = useState('');
  const [groupColumns, setGroupColumns] = useState<string[]>([]);
  const [columnsTouched, setColumnsTouched] = useState(false);
  const [op, setOp] = useState<MonitorOp>('>');
  const [threshold, setThreshold] = useState('');
  const [rangeMinutes, setRangeMinutes] = useState(15);
  const [intervalSeconds, setIntervalSeconds] = useState(60);
  const [serviceId, setServiceId] = useState('');
  const [severity, setSeverity] = useState<Severity>('critical');
  const [enabled, setEnabled] = useState(true);
  const [preview, setPreview] = useState<{ data: MonitorPreview | null; error: string | null; loading: boolean } | null>(null);
  const previewBox = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setPreview(null);
    setName(monitor?.name ?? draft?.name ?? '');
    setDescription(monitor?.description ?? '');
    setSql(monitor?.sql ?? draft?.sql ?? '');
    setParams(monitor?.params ?? draft?.params ?? {});
    setQueryId(monitor?.queryId ?? draft?.queryId ?? null);
    setValueColumn(monitor?.valueColumn ?? '');
    setGroupColumns(monitor?.groupColumns ?? []);
    setColumnsTouched(Boolean(monitor));
    setOp(monitor?.op ?? '>');
    setThreshold(monitor ? String(monitor.threshold) : '');
    setRangeMinutes(monitor?.rangeMinutes ?? 15);
    setIntervalSeconds(monitor?.intervalSeconds ?? 60);
    setServiceId(monitor?.serviceId ?? '');
    setSeverity(monitor?.severity ?? 'critical');
    setEnabled(monitor?.enabled ?? true);
  }, [open, monitor, draft]);

  useEffect(() => {
    if (open && !serviceId && services.data?.length === 1) setServiceId(services.data[0]!.id);
  }, [open, serviceId, services.data]);

  const used = paramsFor(sql, params);
  const check = useSqlCheck(sql, used, open, rangeMinutes);
  const columns = (check.result?.ok ? check.result.columns : check.last?.ok ? check.last.columns : undefined) ?? [];
  const numeric = columns.filter((c) => c.type === 'number');

  // pick the value and group columns from the query until the user chooses them
  useEffect(() => {
    if (columnsTouched || !check.result?.ok || !check.result.columns) return;
    const cols = check.result.columns;
    const value = [...cols].reverse().find((c) => c.type === 'number');
    setValueColumn(value?.name ?? '');
    setGroupColumns(cols.filter((c) => c.name !== value?.name && (c.type === 'text' || c.type === 'uuid' || c.type === 'bool')).map((c) => c.name).slice(0, 10));
  }, [check.result, columnsTouched]);

  const thresholdNum = threshold.trim() === '' ? null : Number(threshold);
  const thresholdOk = thresholdNum !== null && Number.isFinite(thresholdNum);
  const ready = Boolean(name.trim() && sql.trim() && valueColumn && thresholdOk && serviceId && check.result?.ok !== false);

  // the outcome renders below the fold of the form
  useEffect(() => {
    if (preview && !preview.loading) previewBox.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [preview]);

  const runPreview = async () => {
    if (!valueColumn || !thresholdOk) return;
    setPreview({ data: null, error: null, loading: true });
    try {
      const data = await previewMonitor({ sql, params: used, valueColumn, groupColumns, op, threshold: thresholdNum!, rangeMinutes });
      setPreview({ data, error: null, loading: false });
    } catch (err) {
      setPreview({ data: null, error: explorerErrorText(err), loading: false });
    }
  };

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    const body: MonitorInput = {
      name: name.trim(),
      description,
      sql,
      params: used,
      queryId,
      valueColumn,
      groupColumns,
      op,
      threshold: thresholdNum!,
      rangeMinutes,
      intervalSeconds,
      serviceId,
      severity,
      enabled,
    };
    try {
      const saved = monitor ? await http.patch<SqlMonitor>(`/explorer/monitors/${monitor.id}`, body) : await http.post<SqlMonitor>('/explorer/monitors', body);
      toast.success(monitor ? `Saved ${saved.name}` : `Created ${saved.name}; it is evaluated within a minute`);
      void qc.invalidateQueries({ queryKey: [KEY, 'monitors'] });
      onClose();
      if (!monitor) navigate(`/explorer/monitors/${saved.id}`);
    } catch (err) {
      setError(explorerErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  const groupOptions = columns.filter((c) => c.name !== valueColumn).map((c) => ({ value: c.name, label: c.name, hint: c.type }));

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      icon={<Siren />}
      title={monitor ? `Edit ${monitor.name}` : 'New SQL monitor'}
      description="Evaluates the query on an interval and opens one alert per group whose value crosses the threshold; alerts resolve when the group recovers."
      footer={
        <>
          {error && <p className="mr-auto max-w-[55%] text-xs break-words text-rose-300">{error}</p>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!ready} onClick={() => void submit()}>
            {monitor ? 'Save' : 'Create monitor'}
          </Button>
        </>
      }
    >
      <div className="max-h-[68vh] space-y-4 overflow-y-auto pr-1">
        <FormGrid>
          <Field label="Name" required>
            <Input value={name} placeholder="Checkout 5xx rate by customer tier" onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Description" hint="Shown on the alert">
            <Input value={description} placeholder="What to check when it fires" onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </FormGrid>
        <Field
          label="Query"
          required
          aside={
            !sql.trim() && (
              <button type="button" className="text-xs text-zinc-500 hover:text-zinc-200" onClick={() => setSql(EXAMPLE)}>
                Use an example
              </button>
            )
          }
        >
          <SqlField sql={sql} onSql={setSql} params={used} onParams={setParams} check={check} rows={8} />
        </Field>
        <FormGrid cols={3}>
          <Field label="Value column" required hint={columns.length && !numeric.length ? 'The query returns no numeric column' : undefined}>
            <Select
              value={valueColumn}
              placeholder={columns.length ? 'Choose a numeric column' : check.checking ? 'Waiting for the query check' : 'Write a valid query first'}
              onChange={(e) => {
                setColumnsTouched(true);
                setValueColumn(e.target.value);
                setGroupColumns((g) => g.filter((c) => c !== e.target.value));
              }}
              options={numeric.map((c) => ({ value: c.name, label: c.name }))}
            />
          </Field>
          <Field label="Alert when the value is" required>
            <div className="flex gap-2">
              <Select className="w-20" value={op} onChange={(e) => setOp(e.target.value as MonitorOp)} options={MONITOR_OPS.map((o) => ({ value: o, label: o }))} />
              <Input type="number" step="any" className="min-w-0 flex-1" value={threshold} placeholder="threshold" onChange={(e) => setThreshold(e.target.value)} />
            </div>
          </Field>
          <Field label="Group by" hint="One alert per combination">
            <MultiSelect
              value={groupColumns}
              onChange={(v) => {
                setColumnsTouched(true);
                setGroupColumns(v.slice(0, 10));
              }}
              placeholder="Whole result"
              emptyText="No other columns"
              options={groupOptions}
            />
          </Field>
        </FormGrid>
        <FormGrid cols={3}>
          <Field label="Time range" hint="Window the query reads at each evaluation">
            <Select value={String(rangeMinutes)} onChange={(e) => setRangeMinutes(Number(e.target.value))} options={rangeOptions(rangeMinutes, RANGE_CHOICES)} />
          </Field>
          <Field label="Evaluate every" hint={`At least every ${MIN_INTERVAL_SECONDS} seconds`}>
            <Select
              value={String(intervalSeconds)}
              onChange={(e) => setIntervalSeconds(Number(e.target.value))}
              options={(INTERVAL_CHOICES.includes(intervalSeconds) ? INTERVAL_CHOICES : [...INTERVAL_CHOICES, intervalSeconds].sort((a, b) => a - b)).map((s) => ({
                value: String(s),
                label: intervalText(s),
              }))}
            />
          </Field>
          <Field label="Severity">
            <Select value={severity} onChange={(e) => setSeverity(e.target.value as Severity)} options={SEVERITIES.map((s) => ({ value: s, label: s[0]!.toUpperCase() + s.slice(1) }))} />
          </Field>
        </FormGrid>
        <FormGrid>
          <Field label="Service to page" required hint="Alerts follow the service's escalation policy">
            <Select
              value={serviceId}
              placeholder={services.data?.length === 0 ? 'Create a service first' : 'Choose a service'}
              onChange={(e) => setServiceId(e.target.value)}
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
          <div className="flex items-end pb-1">
            <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
          </div>
        </FormGrid>

        <div ref={previewBox} className="rounded-lg border border-zinc-800 bg-zinc-950/40">
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            <div className="text-xs text-zinc-400">Preview runs the query now without paging anyone.</div>
            <Button size="sm" icon={<Play />} disabled={!valueColumn || !thresholdOk || check.result?.ok === false} loading={preview?.loading} onClick={() => void runPreview()}>
              Preview
            </Button>
          </div>
          {preview?.error && <p className="border-t border-zinc-800 px-3 py-2 text-xs break-words text-rose-300">{preview.error}</p>}
          {preview?.data && (
            <div className="border-t border-zinc-800 p-3">
              <p className={clsx('mb-2 text-xs', preview.data.breaching ? 'text-rose-300' : 'text-emerald-300')}>
                {preview.data.groups.length
                  ? preview.data.breaching
                    ? `${preview.data.breaching} of ${pluralize(preview.data.groups.length, 'group')} would alert`
                    : `No alert: ${pluralize(preview.data.groups.length, 'group')} within the threshold`
                  : 'The query returned no rows, so nothing would alert'}
                <span className="text-zinc-500"> · {formatMs(preview.data.stats.elapsedMs)}</span>
              </p>
              {preview.data.groups.length > 0 && (
                <GroupsTable preview groups={preview.data.groups.map((g) => [g.key, { value: g.value, alerting: g.breach, since: '', labels: g.labels }] as [string, MonitorGroupState])} />
              )}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
