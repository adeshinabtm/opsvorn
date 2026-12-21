import { clsx } from 'clsx';
import { Activity, AlertTriangle, CheckCircle2, CircleDashed, Columns3, MoreHorizontal, Pause, Pencil, Play, Settings2, Table2, Trash2, XCircle } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { DBM_MONITOR_LABELS, type DbmMonitor, type DbmMonitorResult, type DbmMonitorState } from '@shared/dbm';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Menu } from '../../components/overlay';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesMarker, type TimeseriesSeries, type TimeseriesThreshold } from '../../components/timeseries';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle } from '../../lib/hooks';
import { ChartCard } from '../apm/charts';
import { dbmApi, useDbmInstance, useDbmMonitor, useDbmMonitorResults } from './api';
import { MonitorForm } from './MonitorForm';
import { Banner, useMonitorRun, type BannerTone } from './parts';
import {
  Ago,
  caption,
  DBM_RANGE,
  DbmNav,
  formatInterval,
  formatMinutes,
  formatMonitorValue,
  instancePath,
  MONITOR_STATE,
  monitorExpectation,
  MonitorStateBadge,
  useDbmLink,
} from './util';

const VALUE_LABEL: Record<DbmMonitor['kind'], string> = {
  freshness: 'Age of the newest row',
  volume: 'Rows',
  schema: 'Columns',
  null_rate: 'Rows without a value',
};

export default function MonitorDetail() {
  const { id } = useParams<{ id: string }>();
  const monitor = useDbmMonitor(id);
  const link = useDbmLink();
  useDocumentTitle(monitor.data ? `${monitor.data.name} · Data monitors` : 'Data monitor · Database Monitoring');
  const back = { to: link('/databases/monitors'), label: 'Data monitors' };
  if (monitor.isLoading) return <LoadingState />;
  if (monitor.error || !monitor.data) {
    const missing = monitor.error instanceof ApiError && monitor.error.status === 404;
    return (
      <>
        <PageHeader title="Data monitor" back={back} />
        <Card>
          {missing ? (
            <EmptyState
              icon={<Table2 />}
              title="Monitor not found"
              description="It may have been deleted, or its instance was removed."
              action={
                <ButtonLink to={back.to} size="sm">
                  All data monitors
                </ButtonLink>
              }
            />
          ) : (
            <ErrorState error={monitor.error} onRetry={() => void monitor.refetch()} />
          )}
        </Card>
      </>
    );
  }
  return <Body m={monitor.data} back={back} />;
}

/** Long enough to hold a few dozen checks at the monitor's interval. */
function defaultRange(intervalSec: number): string {
  if (intervalSec >= 3600) return '7d';
  if (intervalSec >= 900) return '1d';
  return DBM_RANGE;
}

function Body({ m, back }: { m: DbmMonitor; back: { to: string; label: string } }) {
  const link = useDbmLink();
  const range = useTimeRange(defaultRange(m.intervalSec));
  const results = useDbmMonitorResults(m.id, range);
  const instance = useDbmInstance(m.instanceId);
  const [editing, setEditing] = useState(false);
  const list = useMemo(() => results.data ?? [], [results.data]);
  const failing = list.filter((r) => r.state === 'alert').length;
  const serviceId = m.serviceId ?? instance.data?.serviceId ?? null;
  const serviceName = m.serviceId ? m.serviceName : instance.data?.serviceName;
  const expected = monitorExpectation(m);

  return (
    <>
      <PageHeader
        icon={<Table2 />}
        back={back}
        title={
          <span className="flex flex-wrap items-center gap-2">
            {m.name}
            {m.enabled ? <MonitorStateBadge state={m.state} /> : <Badge tone="neutral">Paused</Badge>}
          </span>
        }
        meta={
          <span className="text-xs text-zinc-500">
            {caption(
              DBM_MONITOR_LABELS[m.kind],
              <Link to={link(instancePath(m.instanceId))} className="text-zinc-400 hover:text-zinc-200">
                {m.instanceName ?? 'Instance'}
              </Link>,
              <span className="font-mono text-zinc-400">
                {m.database ? `${m.database}/` : ''}
                {m.schema}.{m.table}
                {m.column && m.kind !== 'volume' ? `.${m.column}` : ''}
              </span>,
              `every ${formatInterval(m.intervalSec)}`,
              <>
                checked <Ago ts={m.lastCheckedAt} fallback="never" />
              </>,
            )}
          </span>
        }
        actions={
          <>
            <Actions m={m} onEdit={() => setEditing(true)} />
            <TimeRangePicker value={range} />
          </>
        }
      />
      <DbmNav />
      <div className="space-y-5">
        <StateBanner m={m} />

        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          <Stat
            label={m.kind === 'schema' ? 'Columns' : m.kind === 'freshness' ? 'Newest row age' : m.kind === 'null_rate' ? 'NULL rate' : 'Rows'}
            value={m.kind === 'schema' ? formatNumber(m.lastValue ?? m.columns.length) : formatMonitorValue(m, m.lastValue)}
            tone={m.state === 'alert' ? 'rose' : 'neutral'}
            sub={expected ?? (m.kind === 'volume' && m.config.windowMinutes ? `in the last ${formatMinutes(m.config.windowMinutes)}` : undefined)}
          />
          <Stat
            label="Checks in range"
            value={formatNumber(list.length)}
            tone={failing ? 'rose' : 'neutral'}
            sub={failing ? `${failing} alerting` : list.length ? 'none alerting' : undefined}
          />
          <Stat
            label={m.kind === 'schema' ? 'Last column change' : 'In this state since'}
            value={m.lastChangeAt ? <Ago ts={m.lastChangeAt} /> : '—'}
            sub={m.lastChangeAt ? formatDateTime(m.lastChangeAt) : m.kind === 'schema' ? 'no changes seen' : undefined}
          />
          <Stat
            label="Pages"
            value={serviceName ?? 'Nobody'}
            tone={!serviceName && !m.channelIds.length ? 'amber' : 'neutral'}
            sub={`${m.severity} severity${m.serviceId ? '' : serviceName ? " · the instance's service" : ''}`}
          />
        </div>

        <ValueChart m={m} results={list} range={range} loading={results.isLoading} />

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
          <ResultsCard m={m} results={list} className="xl:col-span-2" />
          <div className="min-w-0 space-y-4">
            <SettingsCard m={m} service={serviceId && serviceName ? { id: serviceId, name: serviceName } : null} />
            {m.columns.length > 0 && <ColumnsCard m={m} />}
          </div>
        </div>
      </div>
      <MonitorForm open={editing} monitor={m} onClose={() => setEditing(false)} />
    </>
  );
}

function Actions({ m, onEdit }: { m: DbmMonitor; onEdit: () => void }) {
  const responder = useCan('responder');
  const navigate = useNavigate();
  const run = useMonitorRun(m);
  const toggle = useAction(() => dbmApi.updateMonitor(m.id, { enabled: !m.enabled }), {
    invalidate: [['dbm']],
    success: m.enabled ? 'Monitor paused' : 'Monitor resumed',
  });
  // Only lists: refetching this monitor after it is gone would flash a 404.
  const remove = useAction(() => dbmApi.deleteMonitor(m.id), {
    invalidate: [
      ['dbm', 'monitors'],
      ['dbm', 'overview'],
      ['dbm', 'instances'],
    ],
    success: `${m.name} deleted`,
    onSuccess: () => navigate('/databases/monitors'),
  });
  const confirmDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete ${m.name}?`,
      message: 'Its check history is deleted and an open alert is resolved. The table itself is not touched.',
      confirmLabel: 'Delete monitor',
      danger: true,
    });
    if (ok) remove.mutate();
  };
  if (!responder) return null;
  return (
    <>
      {m.enabled && (
        <Button size="sm" icon={<Play />} loading={run.isPending} onClick={() => run.mutate()}>
          Run now
        </Button>
      )}
      <Button size="sm" icon={<Pencil />} onClick={onEdit}>
        Edit
      </Button>
      <Menu
        trigger={({ toggle: open, open: isOpen }) => (
          <Button size="sm" icon={<MoreHorizontal />} onClick={open} aria-expanded={isOpen} aria-label="More actions" loading={toggle.isPending || remove.isPending} />
        )}
        items={[
          { label: m.enabled ? 'Pause' : 'Resume', icon: m.enabled ? <Pause /> : <Play />, onClick: () => toggle.mutate() },
          'divider',
          { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void confirmDelete() },
        ]}
      />
    </>
  );
}

const BANNER: Record<DbmMonitorState, { tone: BannerTone; icon: ReactNode; title: string }> = {
  alert: { tone: 'rose', icon: <AlertTriangle />, title: 'Alerting' },
  error: { tone: 'amber', icon: <XCircle />, title: 'The check failed' },
  changed: { tone: 'violet', icon: <Columns3 />, title: 'The columns changed' },
  learning: { tone: 'sky', icon: <Activity />, title: 'Learning the normal range' },
  no_data: { tone: 'neutral', icon: <CircleDashed />, title: 'No data' },
  ok: { tone: 'emerald', icon: <CheckCircle2 />, title: 'OK' },
};

function StateBanner({ m }: { m: DbmMonitor }) {
  if (!m.enabled) {
    return (
      <Banner tone="neutral" icon={<Pause />} title="Paused">
        This monitor does not run until it is resumed. Its history is kept.
      </Banner>
    );
  }
  const b = BANNER[m.state];
  const help: Partial<Record<DbmMonitorState, string>> = {
    error: 'Opsvorn retries on every check. Make sure the monitoring role can SELECT from the table and that the table and columns still exist.',
    learning: 'The expected band appears after six checks. Hard minimum and maximum limits apply meanwhile.',
    changed: 'The new columns are the baseline from now on.',
  };
  return (
    <Banner tone={b.tone} icon={b.icon} title={b.title}>
      <span className={clsx(m.state === 'error' && 'font-mono break-words')}>{m.lastMessage ?? 'Not checked yet.'}</span>
      {help[m.state] && <span className="mt-1 block text-zinc-400">{help[m.state]}</span>}
    </Banner>
  );
}

// ------------------------------------------------------------------------------------------ chart

function ValueChart({ m, results, range, loading }: { m: DbmMonitor; results: DbmMonitorResult[]; range: TimeRangeState; loading: boolean }) {
  const series = useMemo<TimeseriesSeries[]>(() => {
    const values = results.map((r): [number, number | null] => [r.ts, r.value]);
    const out: TimeseriesSeries[] = [{ key: 'value', label: VALUE_LABEL[m.kind], points: m.kind === 'schema' ? stepped(values) : values, color: '#818cf8' }];
    if (m.kind === 'volume' && results.some((r) => r.low !== null || r.high !== null)) {
      out.push({ key: 'high', label: 'Expected high', points: results.map((r) => [r.ts, r.state === 'learning' ? null : r.high]), color: '#71717a' });
      out.push({ key: 'low', label: 'Expected low', points: results.map((r) => [r.ts, r.state === 'learning' ? null : r.low]), color: '#52525b' });
    }
    return out;
  }, [m.kind, results]);

  const thresholds = useMemo<TimeseriesThreshold[]>(() => {
    const c = m.config;
    if (m.kind === 'freshness' && c.maxAgeMinutes) return [{ value: c.maxAgeMinutes, label: `limit ${formatMinutes(c.maxAgeMinutes)}`, color: '#fb7185', extendDomain: true }];
    if (m.kind === 'null_rate' && c.maxNullPct !== undefined) return [{ value: c.maxNullPct, label: `limit ${c.maxNullPct}%`, color: '#fb7185', extendDomain: true }];
    if (m.kind === 'volume') {
      const t: TimeseriesThreshold[] = [];
      if (c.minRows != null) t.push({ value: c.minRows, label: `min ${formatNumber(c.minRows)}`, color: '#fb7185' });
      if (c.maxRows != null) t.push({ value: c.maxRows, label: `max ${formatNumber(c.maxRows)}`, color: '#fb7185' });
      return t;
    }
    return [];
  }, [m.kind, m.config]);

  const markers = useMemo(() => transitions(results), [results]);

  return (
    <ChartCard
      title={VALUE_LABEL[m.kind]}
      value={
        m.kind === 'volume'
          ? `Row count${m.config.windowMinutes ? ` in the last ${formatMinutes(m.config.windowMinutes)}` : ''}${m.config.estimate ? ' (planner estimate)' : ''} with the band it is expected in`
          : m.kind === 'freshness'
            ? `How old the newest ${m.column ?? 'row'} was at each check`
            : m.kind === 'null_rate'
              ? `Share of rows where ${m.column ?? 'the column'} is NULL`
              : 'Number of columns at each check; changes are marked'
      }
    >
      <TimeseriesChart
        series={series}
        height={200}
        from={range.from}
        to={range.to}
        onZoom={range.setAbsolute}
        loading={loading}
        thresholds={thresholds}
        markers={markers}
        yMin={0}
        format={(v) => formatMonitorValue(m, v)}
        emptyLabel="No checks in this range"
      />
    </ChartCard>
  );
}

/** A column count holds until the next check: draw steps rather than slopes between checks. */
function stepped(points: Array<[number, number | null]>): Array<[number, number | null]> {
  const out: Array<[number, number | null]> = [];
  for (const p of points) {
    const prev = out[out.length - 1];
    if (prev && prev[1] !== null && p[1] !== null && prev[1] !== p[1]) out.push([p[0] - 1, prev[1]]);
    out.push(p);
  }
  return out;
}

/** Where the monitor started or stopped alerting, and where columns changed. */
function transitions(results: DbmMonitorResult[]): TimeseriesMarker[] {
  const out: TimeseriesMarker[] = [];
  let prev: DbmMonitorState | null = null;
  for (const r of results) {
    if (r.state !== prev && prev !== null) {
      if (r.state === 'alert') out.push({ at: r.ts, label: 'Alert', color: MONITOR_STATE.alert.color });
      else if (prev === 'alert' && r.state === 'ok') out.push({ at: r.ts, label: 'Recovered', color: MONITOR_STATE.ok.color });
      else if (r.state === 'changed') out.push({ at: r.ts, label: 'Columns changed', color: MONITOR_STATE.changed.color });
    }
    prev = r.state;
  }
  return out;
}

// ------------------------------------------------------------------------------------------ results

function ResultsCard({ m, results, className }: { m: DbmMonitor; results: DbmMonitorResult[]; className?: string }) {
  const [view, setView] = useState<'changes' | 'all'>('changes');
  const [limit, setLimit] = useState(25);
  const rows = useMemo(() => {
    const desc = [...results].reverse();
    if (view === 'all') return desc;
    // The first check of every run of the same state (and every new error or column change), newest first.
    return desc.filter((r, i) => {
      const older = desc[i + 1];
      return !older || older.state !== r.state || ((r.state === 'changed' || r.state === 'error') && older.message !== r.message);
    });
  }, [results, view]);
  return (
    <SectionCard
      title="Check history"
      icon={<Activity />}
      description={view === 'changes' ? 'Every time the state changed' : 'Every check in the range'}
      className={clsx('min-w-0', className)}
      bodyClassName=""
      actions={
        <SegmentedControl<'changes' | 'all'>
          size="sm"
          value={view}
          onChange={setView}
          options={[
            { value: 'changes', label: 'State changes' },
            { value: 'all', label: 'All checks', count: results.length },
          ]}
        />
      }
    >
      {rows.length ? (
        <>
          <Table>
            <THead>
              <TH className="w-40">Time</TH>
              <TH className="w-28">State</TH>
              <TH className="text-right">Value</TH>
              <TH>Result</TH>
            </THead>
            <tbody>
              {rows.slice(0, limit).map((r) => (
                <TR key={r.ts}>
                  <TD className="text-xs whitespace-nowrap text-zinc-400">{formatDateTime(r.ts)}</TD>
                  <TD>
                    <MonitorStateBadge state={r.state} />
                  </TD>
                  <TD className="tabular text-right whitespace-nowrap text-zinc-200">{formatMonitorValue(m, r.value)}</TD>
                  <TD className="w-full max-w-0">
                    <div className={clsx('truncate text-xs', r.state === 'alert' ? 'text-rose-200' : r.state === 'error' ? 'text-amber-200' : 'text-zinc-400')} title={r.message ?? undefined}>
                      {r.message ?? '—'}
                    </div>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
          {rows.length > limit && (
            <div className="border-t border-zinc-800/70 px-4 py-2 text-center">
              <Button size="xs" variant="ghost" onClick={() => setLimit((l) => l + 50)}>
                Show {Math.min(50, rows.length - limit)} more
              </Button>
            </div>
          )}
        </>
      ) : (
        <p className="px-4 py-8 text-center text-xs text-zinc-500">No checks in this range.</p>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------------------------------ settings

function ruleText(m: DbmMonitor): ReactNode {
  const c = m.config;
  const window = c.windowColumn && c.windowMinutes ? (
    <>
      {' '}
      with <span className="font-mono">{c.windowColumn}</span> in the last {formatMinutes(c.windowMinutes)}
    </>
  ) : null;
  switch (m.kind) {
    case 'freshness':
      return (
        <>
          The newest <span className="font-mono">{m.column}</span> is older than {formatMinutes(c.maxAgeMinutes ?? 60)}
        </>
      );
    case 'volume':
      return (
        <>
          The number of rows{window} leaves the learned band (±{c.sensitivity ?? 3}σ)
          {c.minRows != null && <>, or drops below {formatNumber(c.minRows)}</>}
          {c.maxRows != null && <>, or exceeds {formatNumber(c.maxRows)}</>}
          {c.estimate && ' · uses the planner estimate'}
        </>
      );
    case 'null_rate':
      return (
        <>
          More than {c.maxNullPct ?? 5}% of rows{window} have no <span className="font-mono">{m.column}</span>
        </>
      );
    case 'schema':
      return c.alertOnChange ? 'A column is added, dropped or retyped (pages)' : 'A column is added, dropped or retyped (notifies only)';
  }
}

function SettingsCard({ m, service }: { m: DbmMonitor; service: { id: string; name: string } | null }) {
  const channels = useChannels();
  const names = m.channelIds.map((id) => channels.data?.find((c) => c.id === id)?.name ?? 'Deleted channel');
  return (
    <SectionCard title="Settings" icon={<Settings2 />} className="min-w-0">
      <DescriptionList
        items={[
          ['Alert when', ruleText(m)],
          ['Checks', `Every ${formatInterval(m.intervalSec)}`],
          ['Severity', <span className="capitalize">{m.severity}</span>],
          [
            'Pages',
            service ? (
              <Link to={`/services/${service.id}`} className="text-accent-300 hover:text-accent-200">
                {service.name}
              </Link>
            ) : (
              <span className="text-zinc-500">No service</span>
            ),
          ],
          [
            'Notifies',
            names.length ? (
              names.join(', ')
            ) : (
              <span className="text-zinc-500">
                No channels ·{' '}
                <Link to="/channels" className="text-accent-300 hover:text-accent-200">
                  Channels
                </Link>
              </span>
            ),
          ],
          ['Created', formatDateTime(m.createdAt)],
          m.updatedAt !== m.createdAt && ['Updated', formatDateTime(m.updatedAt)],
        ]}
      />
    </SectionCard>
  );
}

function ColumnsCard({ m }: { m: DbmMonitor }) {
  return (
    <SectionCard title="Columns" icon={<Columns3 />} description="As of the last check" className="min-w-0" bodyClassName="">
      <Table>
        <THead>
          <TH>Column</TH>
          <TH>Type</TH>
          <TH className="text-right">Nullable</TH>
        </THead>
        <tbody>
          {m.columns.map((c) => (
            <TR key={c.name}>
              <TD className="font-mono text-xs text-zinc-200">{c.name}</TD>
              <TD className="font-mono text-xs text-zinc-400">{c.type}</TD>
              <TD className="text-right text-xs text-zinc-500">{c.nullable ? 'yes' : 'no'}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
}
