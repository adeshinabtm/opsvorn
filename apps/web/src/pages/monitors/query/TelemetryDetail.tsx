// Monitor detail panels for telemetry monitors (metric, log, APM, error tracking, composite): the
// evaluated series with thresholds and state changes, the current group states, a composite's
// sub-monitors and the evaluation history.
import { clsx } from 'clsx';
import { Activity, Combine, Compass, History, Layers } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { formatDurationSeconds } from '@shared/metrics-query';
import {
  compositeTruth,
  describeMonitorCondition,
  describeQueryCondition,
  ERROR_TRIGGER_LABELS,
  evaluateComposite,
  formatMonitorValue,
  isQueryMonitorType,
  monitorGroupBy,
  MONITOR_WAIT_NOTICE_MS,
  NO_DATA_LABELS,
  queryExploreLink,
  tryParseComposite,
  type CompositeMonitorConfig,
  type Detection,
  type ErrorTrackingMonitorConfig,
  type GroupStatus,
  type MonitorGroupRow,
  type QueryEvaluationDetails,
  type QueryMonitorConfig,
} from '@shared/monitorquery';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../../components/data';
import { SearchInput, SegmentedControl } from '../../../components/form';
import { Drawer } from '../../../components/overlay';
import { MonitorTypeBadge, STATUS_META, StatusPill, statusLabel, uptimeColor } from '../../../components/status';
import { Badge, Button, ButtonLink } from '../../../components/ui';
import { formatDateTime, formatPct } from '../../../lib/format';
import { useMonitorEvents, useMonitorName, useMonitorResults, useMonitors } from '../../../lib/hooks';
import type { CheckResult, MonitorDetail } from '../../../lib/types';
import { RowBadge } from '../../metrics/QueryEditor';
import { PREVIEW_RANGES, useMonitorGroups, useMonitorPreview, type PreviewRange } from './api';
import { MonitorChart, type ChartMarker } from './MonitorChart';
import { GROUP_STATUS_META, GroupStatusBadge, TruthChip } from './parts';
import { GroupsTable, PreviewError, PreviewWarnings } from './PreviewPanel';

const THRESHOLD: Detection = { mode: 'threshold' };
const GROUP_ORDER: GroupStatus[] = ['alert', 'warn', 'no_data', 'ok'];
const MARKER_COLORS: Record<string, string> = { down: '#f43f5e', degraded: '#f59e0b', up: '#34d399', pending: '#94a3b8', maintenance: '#38bdf8', paused: '#64748b' };

/** The detection settings of a monitor (threshold for error tracking and composites). */
export function monitorDetection(m: Pick<MonitorDetail, 'type' | 'config'>): Detection {
  return isQueryMonitorType(m.type) ? ((m.config as unknown as QueryMonitorConfig).detection ?? THRESHOLD) : THRESHOLD;
}

/** "2 alert · 1 warn · 5 OK", worst first, zero counts left out. */
export function countsText(counts: Partial<Record<GroupStatus, number>> | undefined, noun?: string): string {
  const parts = GROUP_ORDER.filter((s) => (counts?.[s] ?? 0) > 0).map((s) => `${counts![s]} ${GROUP_STATUS_META[s].label.toLowerCase()}`);
  return parts.length ? parts.join(' · ') : `No ${noun ?? 'groups'}`;
}

function useLatestEvaluation(id: string): QueryEvaluationDetails | null {
  const latest = useMonitorResults(id, { limit: 1 });
  return latest.data?.[0]?.details?.query ?? null;
}

/** "avg of system.cpu.user over the last 5m > 90%": the alert condition in words. */
export function conditionText(m: Pick<MonitorDetail, 'type' | 'config'>, unit?: string | null, nameOf?: (monitorId: string) => string | undefined): string | null {
  try {
    return isQueryMonitorType(m.type) ? describeQueryCondition(m.config as unknown as QueryMonitorConfig, unit) : describeMonitorCondition(m.type, m.config, nameOf);
  } catch {
    return null;
  }
}

/** The condition in words, as shown under the status. */
export function TelemetryCondition({ m, className }: { m: MonitorDetail; className?: string }) {
  const unit = useLatestEvaluation(m.id)?.unit;
  const text = conditionText(m, unit, useMonitorName(m.type === 'composite'));
  if (!text) return null;
  return (
    <div className={clsx('flex min-w-0 items-baseline gap-2 text-xs', className)} data-testid="monitor-condition">
      <span className="shrink-0 text-zinc-500">Alerts when</span>
      <span className="min-w-0 font-mono text-[12px] break-words text-zinc-200">{text}</span>
    </div>
  );
}

/** Headline numbers: the current value and group counts, and how often evaluations were OK. */
export function TelemetryStats({ m }: { m: MonitorDetail }) {
  const latest = useLatestEvaluation(m.id);
  const groups = useMonitorGroups(m.id);
  const monitors = useMonitors();
  const detection = monitorDetection(m);
  const counts = latest?.counts;
  const total = latest?.total ?? 0;
  const ok = (key: '24h' | '7d' | '30d') => (
    <Stat label={`OK · ${key}`} value={<span className={uptimeColor(m.uptime[key])}>{formatPct(m.uptime[key])}</span>} sub="of evaluations not alerting" />
  );
  if (m.type === 'composite') {
    const c = m.config as unknown as CompositeMonitorConfig;
    const byId = new Map((monitors.data ?? []).map((x) => [x.id, x]));
    const refs = c.monitors ?? [];
    const triggered = refs.filter((r) => {
      const x = byId.get(r.monitorId);
      return x ? compositeTruth(x.status, c.includeWarn) : false;
    }).length;
    const fired = latest?.level === 'alert';
    return (
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Stat label="Condition" value={latest ? <span className={fired ? 'text-rose-300' : 'text-emerald-300'}>{fired ? 'Met' : 'Not met'}</span> : '—'} sub={describeMonitorCondition(m.type, c, (id) => byId.get(id)?.name)} />
        <Stat label="Monitors triggered" value={`${triggered} of ${refs.length}`} sub={c.includeWarn ? 'Warn counts as triggered' : 'Alert counts as triggered'} />
        {ok('24h')}
        {ok('7d')}
        {ok('30d')}
      </div>
    );
  }
  if (m.type === 'error_tracking') {
    const issues = groups.data ?? [];
    return (
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Stat label="Issues alerting" value={<span className={counts?.alert ? 'text-rose-300' : undefined}>{counts?.alert ?? 0}</span>} sub={`of ${total} matching`} />
        <Stat
          label="Occurrences"
          value={issues.reduce((sum, g) => sum + (g.value ?? 0), 0).toLocaleString()}
          sub={`in the last ${formatDurationSeconds((m.config as unknown as ErrorTrackingMonitorConfig).window ?? 0)}`}
        />
        {ok('24h')}
        {ok('7d')}
        {ok('30d')}
      </div>
    );
  }
  const noun = monitorGroupBy(m.config as unknown as QueryMonitorConfig).length ? 'groups' : null;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      <Stat
        label={noun ? 'Worst value' : 'Value'}
        value={
          latest ? (
            <span className={latest.level === 'alert' ? 'text-rose-300' : latest.level === 'warn' ? 'text-amber-300' : undefined}>
              {formatMonitorValue(latest.value, detection, latest.unit)}
            </span>
          ) : (
            '—'
          )
        }
        sub={latest?.groups[0] && noun ? latest.groups[0].label : 'At the last evaluation'}
      />
      <Stat label="Alerting" value={<span className={counts?.alert ? 'text-rose-300' : undefined}>{counts?.alert ?? 0}</span>} sub={noun ? `of ${total} ${noun}` : undefined} />
      <Stat
        label="Warning"
        value={<span className={counts?.warn ? 'text-amber-300' : undefined}>{counts?.warn ?? 0}</span>}
        sub={counts?.no_data ? `${counts.no_data} with no data` : undefined}
      />
      {ok('24h')}
      {ok('7d')}
    </div>
  );
}

/** The evaluated series over a range with thresholds, the evaluation window and state changes. */
export function TelemetryChartCard({ m }: { m: MonitorDetail }) {
  const [range, setRange] = useState<PreviewRange>('1d');
  const rangeMs = PREVIEW_RANGES.find((r) => r.value === range)!.ms;
  const config = m.config as unknown as QueryMonitorConfig;
  const preview = useMonitorPreview({ type: m.type, config: m.config ?? {}, rangeMs, monitorId: m.id });
  const events = useMonitorEvents(m.id);
  const data = preview.data;
  const markers = useMemo<ChartMarker[]>(
    () =>
      (events.data ?? []).map((e) => ({
        at: new Date(e.createdAt).getTime(),
        label: statusLabel(e.toStatus, m.type),
        color: MARKER_COLORS[e.toStatus] ?? '#94a3b8',
      })),
    [events.data, m.type],
  );
  const explore = data && isQueryMonitorType(m.type) ? queryExploreLink(m.type, config, { from: data.from, to: data.to }) : null;
  return (
    <SectionCard
      title="Evaluation"
      icon={<Activity />}
      description="What the monitor evaluates, with its thresholds and state changes"
      actions={
        <div className="flex items-center gap-2">
          {explore && (
            <ButtonLink to={explore} size="xs" variant="ghost" icon={<Compass />}>
              Explore
            </ButtonLink>
          )}
          <SegmentedControl size="sm" value={range} onChange={setRange} options={PREVIEW_RANGES.map((r) => ({ value: r.value, label: r.label }))} />
        </div>
      }
    >
      <div data-testid="monitor-chart">
        {preview.error && !data ? (
          <PreviewError error={preview.error} height={260} />
        ) : (
          <MonitorChart preview={data} detection={config.detection ?? THRESHOLD} showThresholds height={260} loading={preview.isFetching && !data} markers={markers} />
        )}
        <PreviewWarnings warnings={data?.warnings ?? []} className="mt-3" />
      </div>
    </SectionCard>
  );
}

function GroupCell({ g, type }: { g: Pick<MonitorGroupRow, 'label' | 'group' | 'key'>; type: string }) {
  if (type === 'error_tracking') {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <span className="truncate text-[13px] text-zinc-200" title={g.label}>
          {g.label}
        </span>
        <span className="flex flex-wrap gap-1">
          {g.group.service && <Badge tone="violet">{g.group.service}</Badge>}
          {g.group.env && <Badge>{g.group.env}</Badge>}
        </span>
      </div>
    );
  }
  return (
    <span className="block truncate font-mono text-xs text-zinc-200" title={g.label}>
      {g.key === '*' ? <span className="font-sans text-zinc-400">Whole query (no grouping)</span> : g.label || '(all)'}
    </span>
  );
}

/** Current state of every group (or error issue), worst first. */
export function GroupStatesCard({ m }: { m: MonitorDetail }) {
  const groups = useMonitorGroups(m.id);
  const unit = useLatestEvaluation(m.id)?.unit;
  const detection = monitorDetection(m);
  const [filter, setFilter] = useState<'all' | GroupStatus>('all');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(25);
  const rows = groups.data ?? [];
  const issues = m.type === 'error_tracking';
  const counts = useMemo(() => {
    const c: Record<GroupStatus, number> = { alert: 0, warn: 0, no_data: 0, ok: 0 };
    for (const g of rows) c[g.status]++;
    return c;
  }, [rows]);
  const q = search.trim().toLowerCase();
  const shown = rows.filter(
    (g) => (filter === 'all' || g.status === filter) && (!q || g.label.toLowerCase().includes(q) || Object.values(g.group).some((v) => v.toLowerCase().includes(q))),
  );
  const options = [
    { value: 'all' as const, label: `All ${rows.length}` },
    ...GROUP_ORDER.filter((s) => counts[s] > 0).map((s) => ({ value: s, label: `${GROUP_STATUS_META[s].label} ${counts[s]}` })),
  ];
  return (
    <SectionCard
      title={issues ? 'Issues' : 'Groups'}
      icon={<Layers />}
      description={issues ? 'Error issues the monitor is tracking, alerting ones first' : 'The state of each evaluated group, worst first'}
      bodyClassName=""
      actions={
        rows.length > 1 && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {rows.length > 8 && <SearchInput value={search} onChange={setSearch} placeholder={issues ? 'Filter issues…' : 'Filter groups…'} className="sm:w-44" />}
            <SegmentedControl size="sm" value={filter} onChange={setFilter} options={options} />
          </div>
        )
      }
    >
      <div data-testid="monitor-groups">
        {groups.isLoading ? (
          <LoadingState className="py-8" />
        ) : groups.error ? (
          <ErrorState error={groups.error} onRetry={() => void groups.refetch()} />
        ) : !rows.length ? (
          <EmptyState
            compact
            icon={<Layers />}
            title={issues ? 'No matching issues' : 'No groups yet'}
            description={issues ? 'Error issues that match the search show up here.' : 'Groups appear after the first evaluation with data.'}
          />
        ) : !shown.length ? (
          <EmptyState compact icon={<Layers />} title="Nothing matches the filter" />
        ) : (
          <>
            <Table>
              <THead>
                <TH className="w-24">Status</TH>
                <TH>{issues ? 'Issue' : 'Group'}</TH>
                <TH className="text-right">{issues ? 'Occurrences' : 'Value'}</TH>
                <TH className="hidden lg:table-cell">Since</TH>
                <TH className="hidden md:table-cell">Evaluated</TH>
                <TH className="w-px">Alert</TH>
                {!issues && <TH className="w-px" />}
              </THead>
              <tbody>
                {shown.slice(0, limit).map((g) => (
                  <TR key={g.key}>
                    <TD>
                      <GroupStatusBadge status={g.status} />
                    </TD>
                    <TD className="max-w-96">
                      <GroupCell g={g} type={m.type} />
                      {g.reason && g.status !== 'ok' && <div className="mt-0.5 truncate text-[11px] text-zinc-500">{g.reason}</div>}
                    </TD>
                    <TD className={clsx('tabular text-right whitespace-nowrap', GROUP_STATUS_META[g.status].text)}>
                      {issues ? (g.value ?? 0).toLocaleString() : formatMonitorValue(g.value, detection, unit)}
                    </TD>
                    <TD className="hidden text-xs whitespace-nowrap text-zinc-400 lg:table-cell">
                      <RelativeTime value={g.since} />
                    </TD>
                    <TD className="hidden text-xs whitespace-nowrap text-zinc-400 md:table-cell">
                      <RelativeTime value={g.lastEvaluatedAt} fallback="never" />
                    </TD>
                    <TD className="text-xs whitespace-nowrap">
                      {g.alertId ? (
                        <Link to={`/alerts/${g.alertId}`} className="text-accent-300 hover:text-accent-200">
                          #{g.alertId}
                        </Link>
                      ) : (
                        <span className="text-zinc-600">—</span>
                      )}
                    </TD>
                    {!issues && (
                      <TD className="text-right">
                        {g.exploreUrl && (
                          <Link
                            to={g.exploreUrl}
                            className="inline-flex items-center gap-1 text-xs whitespace-nowrap text-zinc-400 hover:text-zinc-100"
                            title="Open this group in the explorer"
                          >
                            <Compass className="size-3.5" />
                            Explore
                          </Link>
                        )}
                      </TD>
                    )}
                  </TR>
                ))}
              </tbody>
            </Table>
            {shown.length > limit && (
              <div className="border-t border-zinc-800/70 p-2 text-center">
                <Button size="sm" variant="ghost" onClick={() => setLimit((l) => l + 100)}>
                  Show more ({shown.length - limit} hidden)
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </SectionCard>
  );
}

/** A composite's expression and the monitors it combines, with their live states. */
export function CompositeCard({ m }: { m: MonitorDetail }) {
  const c = m.config as unknown as CompositeMonitorConfig;
  const all = useMonitors();
  const byId = useMemo(() => new Map((all.data ?? []).map((x) => [x.id, x])), [all.data]);
  const refs = c.monitors ?? [];
  const truth: Record<string, boolean> = {};
  for (const r of refs) {
    const x = byId.get(r.monitorId);
    truth[r.ref] = x ? compositeTruth(x.status, c.includeWarn) : false;
  }
  const parsed = tryParseComposite(c.expression ?? '');
  const result = parsed.ok && all.data ? evaluateComposite(parsed.node, truth) : null;
  return (
    <SectionCard title="Combined monitors" icon={<Combine />} description={c.includeWarn ? 'Alert and warn count as triggered' : 'Only alert (down) counts as triggered'}>
      <div className="flex flex-col gap-4" data-testid="composite-detail">
        <div
          className={clsx(
            'flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3',
            result ? 'border-rose-500/30 bg-rose-500/[0.06]' : 'border-zinc-800 bg-zinc-950/40',
          )}
        >
          <code className="font-mono text-sm text-zinc-100">{c.expression}</code>
          {result !== null && (
            <span className={clsx('text-xs font-medium', result ? 'text-rose-300' : 'text-emerald-300')}>
              {result ? 'True now: the monitor alerts' : 'False now: the monitor is OK'}
            </span>
          )}
        </div>
        <ul className="flex flex-col divide-y divide-zinc-800/70 rounded-lg border border-zinc-800/70">
          {refs.map((r) => {
            const x = byId.get(r.monitorId);
            return (
              <li key={r.ref} className="flex items-center gap-3 px-3 py-2.5">
                <RowBadge name={r.ref} kind="query" />
                {x ? (
                  <>
                    <StatusPill status={x.status} type={x.type} />
                    <Link to={`/monitors/${x.id}`} className="min-w-0 flex-1 truncate text-sm text-zinc-200 hover:text-zinc-50 hover:underline">
                      {x.name}
                    </Link>
                    <MonitorTypeBadge type={x.type} />
                  </>
                ) : (
                  <span className="min-w-0 flex-1 truncate text-sm text-zinc-500 italic">{all.isLoading ? 'Loading…' : 'Deleted monitor (counts as not triggered)'}</span>
                )}
                <TruthChip value={truth[r.ref] ?? false} />
              </li>
            );
          })}
        </ul>
      </div>
    </SectionCard>
  );
}

/** Type-specific rows for the configuration card. */
export function telemetryConfigItems(m: MonitorDetail): Array<[ReactNode, ReactNode] | null | false> {
  if (m.type === 'composite') {
    const c = m.config as unknown as CompositeMonitorConfig;
    return [
      ['Expression', <code className="font-mono text-xs">{c.expression}</code>],
      ['Monitors', `${c.monitors?.length ?? 0}`],
      ['Warn counts', c.includeWarn ? 'Yes, as triggered' : 'No'],
    ];
  }
  if (m.type === 'error_tracking') {
    const c = m.config as unknown as ErrorTrackingMonitorConfig;
    return [
      ['Trigger', ERROR_TRIGGER_LABELS[c.trigger] ?? c.trigger],
      ['Errors', c.query?.trim() ? <code className="font-mono text-xs">{c.query}</code> : 'All errors'],
      c.trigger === 'high_impact' && ['Threshold', `${c.threshold ?? 1}+ occurrences`],
      ['Window', `last ${formatDurationSeconds(c.window)}`],
    ];
  }
  if (!isQueryMonitorType(m.type)) return [];
  const c = m.config as unknown as QueryMonitorConfig;
  const groupBy = monitorGroupBy(c);
  return [
    ['Detection', <span className="capitalize">{c.detection?.mode ?? 'threshold'}</span>],
    ['Window', `${c.aggregation === 'overall' ? 'Overall value' : c.aggregation} over ${formatDurationSeconds(c.window)}${c.evaluationDelaySeconds ? `, delayed ${formatDurationSeconds(c.evaluationDelaySeconds)}` : ''}`],
    ['Alerts', groupBy.length ? (c.multiAlert ? `One per ${groupBy.join(', ')}` : `One for all ${groupBy.join(', ')} groups`) : 'One for the monitor'],
    ['No data', c.noData.action === 'ignore' ? 'Do nothing' : `${NO_DATA_LABELS[c.noData.action]} after ${formatDurationSeconds(c.noData.afterSeconds)}`],
    c.thresholds.warning !== null && c.thresholds.warning !== undefined && ['Warnings', c.notifyOnWarn ? 'Open warning alerts' : 'Degrade without an alert'],
  ];
}

function ResultDrawer({ m, result, onClose }: { m: MonitorDetail; result: CheckResult | null; onClose: () => void }) {
  const q = result?.details?.query;
  const detection = monitorDetection(m);
  const th = q?.thresholds;
  const fmt = (v: number) => formatMonitorValue(v, detection, q?.unit);
  return (
    <Drawer
      open={Boolean(result)}
      onClose={onClose}
      size="lg"
      title={q ? `Evaluation: ${GROUP_STATUS_META[q.level].label}` : 'Evaluation'}
      description={result ? formatDateTime(result.createdAt, { second: '2-digit', year: 'numeric' }) : undefined}
    >
      {result && (
        <div className="flex flex-col gap-5">
          <p className={clsx('text-sm', result.status === 'up' ? 'text-zinc-200' : 'text-rose-200')}>{result.message}</p>
          {q && (
            <>
              <DescriptionList
                className="text-xs"
                items={[
                  ['Result', <GroupStatusBadge status={q.level} />],
                  m.type !== 'composite' && ['Worst value', m.type === 'error_tracking' ? String(q.value ?? 0) : formatMonitorValue(q.value, detection, q.unit)],
                  th &&
                    q.comparator && [
                      'Alert when',
                      `${q.comparator} ${fmt(th.critical)}${th.warning !== null && th.warning !== undefined ? ` (warn ${q.comparator} ${fmt(th.warning)})` : ''}`,
                    ],
                  q.window && [
                    'Window',
                    `${formatDateTime(new Date(q.window.from).toISOString(), { second: '2-digit' })} → ${formatDateTime(new Date(q.window.to).toISOString(), { second: '2-digit' })}`,
                  ],
                  m.type !== 'composite' && ['Groups', countsText(q.counts, m.type === 'error_tracking' ? 'issues' : 'groups')],
                  ['Query time', `${result.latencyMs} ms`],
                  q.waitMs !== undefined && q.waitMs >= MONITOR_WAIT_NOTICE_MS && ['Database wait', `${q.waitMs} ms`],
                ]}
              />
              {q.monitors && q.monitors.length > 0 && (
                <div className="flex flex-col gap-2">
                  <h4 className="text-xs font-medium text-zinc-300">
                    <code className="font-mono">{q.expression}</code> with
                  </h4>
                  <ul className="flex flex-col divide-y divide-zinc-800/70 rounded-lg border border-zinc-800/70">
                    {q.monitors.map((x) => (
                      <li key={x.ref} className="flex items-center gap-3 px-3 py-2">
                        <RowBadge name={x.ref} kind="query" small />
                        <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{x.name}</span>
                        <span className={clsx('text-xs', STATUS_META[x.status as keyof typeof STATUS_META]?.text ?? 'text-zinc-400')}>{x.status}</span>
                        <TruthChip value={x.value} />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {m.type !== 'composite' && q.groups.length > 0 && (
                <GroupsTable
                  groups={q.groups}
                  total={q.total}
                  detection={detection}
                  unit={q.unit}
                  limit={20}
                  groupTitle={m.type === 'error_tracking' ? 'Issue' : 'Group'}
                  valueTitle={m.type === 'error_tracking' ? 'Occurrences' : 'Value'}
                />
              )}
              <PreviewWarnings warnings={q.warnings} />
            </>
          )}
        </div>
      )}
    </Drawer>
  );
}

/** Past evaluations with their result, worst value and group counts; click one for its groups. */
export function EvaluationHistory({ m }: { m: MonitorDetail }) {
  const [status, setStatus] = useState<'all' | 'down' | 'up'>('all');
  const [limit, setLimit] = useState(25);
  const [open, setOpen] = useState<CheckResult | null>(null);
  const results = useMonitorResults(m.id, { limit, status: status === 'all' ? undefined : status });
  const detection = monitorDetection(m);
  const list = results.data ?? [];
  const noun = m.type === 'error_tracking' ? 'issues' : 'groups';
  return (
    <SectionCard
      title="Evaluation history"
      icon={<History />}
      bodyClassName=""
      actions={
        <SegmentedControl
          size="sm"
          value={status}
          onChange={setStatus}
          options={[
            { value: 'all', label: 'All' },
            { value: 'down', label: 'Alerting' },
            { value: 'up', label: 'Not alerting' },
          ]}
        />
      }
    >
      <div data-testid="evaluation-history">
        {results.isLoading ? (
          <LoadingState />
        ) : results.error ? (
          <ErrorState error={results.error} onRetry={() => void results.refetch()} />
        ) : !list.length ? (
          <EmptyState
            compact
            icon={<History />}
            title={status === 'down' ? 'No alerting evaluations' : 'No evaluations yet'}
            description="Each evaluation of the monitor shows up here."
          />
        ) : (
          <>
            <Table>
              <THead>
                <TH>Time</TH>
                <TH>Result</TH>
                {m.type !== 'composite' && <TH className="text-right">{m.type === 'error_tracking' ? 'Top issue' : 'Worst value'}</TH>}
                {m.type !== 'composite' && <TH className="hidden md:table-cell">{noun === 'issues' ? 'Issues' : 'Groups'}</TH>}
                <TH>Message</TH>
              </THead>
              <tbody>
                {list.map((r) => {
                  const q = r.details?.query;
                  return (
                    <TR key={r.id} onClick={() => setOpen(r)}>
                      <TD className="text-xs whitespace-nowrap text-zinc-300">
                        <span title={formatDateTime(r.createdAt, { second: '2-digit', year: 'numeric' })}>{formatDateTime(r.createdAt, { second: '2-digit' })}</span>
                      </TD>
                      <TD>{q ? <GroupStatusBadge status={q.level} /> : <Badge tone={r.status === 'up' ? 'emerald' : 'rose'}>{r.status === 'up' ? 'OK' : 'Alert'}</Badge>}</TD>
                      {m.type !== 'composite' && (
                        <TD className="tabular text-right text-xs whitespace-nowrap text-zinc-200">
                          {q ? (m.type === 'error_tracking' ? (q.value ?? 0).toLocaleString() : formatMonitorValue(q.value, detection, q.unit)) : '—'}
                        </TD>
                      )}
                      {m.type !== 'composite' && <TD className="hidden text-xs whitespace-nowrap text-zinc-400 md:table-cell">{q ? countsText(q.counts, noun) : '—'}</TD>}
                      <TD className={clsx('w-full max-w-0 truncate text-xs', r.status === 'up' ? 'text-zinc-400' : 'text-rose-200')} title={r.message}>
                        {r.message || '—'}
                      </TD>
                    </TR>
                  );
                })}
              </tbody>
            </Table>
            {list.length >= limit && limit < 500 && (
              <div className="border-t border-zinc-800/70 p-2 text-center">
                <Button size="sm" variant="ghost" loading={results.isFetching} onClick={() => setLimit((l) => Math.min(500, l + 50))}>
                  Show more
                </Button>
              </div>
            )}
          </>
        )}
      </div>
      <ResultDrawer m={m} result={open} onClose={() => setOpen(null)} />
    </SectionCard>
  );
}
