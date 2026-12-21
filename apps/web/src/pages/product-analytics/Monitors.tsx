import { clsx } from 'clsx';
import { ArrowLeft, BellRing, Ellipsis, Funnel, Pause, Pencil, Play, Plus, RefreshCw, Siren, Trash2, ChartLine } from 'lucide-react';
import { useNavigate, useParams } from 'react-router';
import { DescriptionList, EmptyState, ErrorState, LoadingState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Menu } from '../../components/overlay';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatNumber, relativeTime } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { analyticsApi, useAnalyticsMonitor, useAnalyticsMonitors, type AnalyticsMonitor, type MonitorCondition, type MonitorQuery, type MonitorState } from './api';
import { PaHeader, analysisHref, eventLabel, filterText, paHref, windowLabel } from './common';

export const STATE_BADGE: Record<MonitorState | 'paused', { tone: 'emerald' | 'rose' | 'slate' | 'neutral'; label: string }> = {
  ok: { tone: 'emerald', label: 'OK' },
  alert: { tone: 'rose', label: 'Alert' },
  no_data: { tone: 'slate', label: 'No data' },
  paused: { tone: 'neutral', label: 'Paused' },
};

export function MonitorStateBadge({ m }: { m: Pick<AnalyticsMonitor, 'state' | 'enabled'> }) {
  const b = STATE_BADGE[m.enabled ? m.state : 'paused'];
  return <Badge tone={b.tone}>{b.label}</Badge>;
}

/** Value with the unit of the monitor's metric (funnel conversion is a percentage). */
export function monitorValue(kind: 'insight' | 'funnel', v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return kind === 'funnel' ? `${Number(v.toFixed(1))}%` : formatNumber(Number(v.toFixed(2)));
}

export function queryText(q: MonitorQuery): string {
  if (q.kind === 'funnel') return `Conversion ${q.steps.map((s) => s.label || eventLabel(s.event)).join(' → ')}`;
  const math = q.series.math ?? 'total';
  const what =
    math === 'total'
      ? 'Count of'
      : math === 'uniques'
        ? 'Unique users doing'
        : math === 'per_user'
          ? 'Events per user of'
          : `${math === 'avg' ? 'Average' : math === 'sum' ? 'Sum' : math.toUpperCase()} ${q.series.property ?? ''} of`;
  const where = q.series.filters?.length ? ` where ${q.series.filters.map(filterText).join(' and ')}` : '';
  return `${what} ${eventLabel(q.series.event)}${where}`;
}

export function conditionText(kind: 'insight' | 'funnel', c: MonitorCondition): string {
  if (c.type === 'threshold') return `${c.op === 'below' ? 'below' : 'above'} ${monitorValue(kind, c.value)}`;
  return `${c.op === 'drop' ? 'drops' : 'rises'} ${c.pct}% vs ${c.compareTo === '1d' ? 'a day' : 'a week'} earlier`;
}

export default function Monitors() {
  useDocumentTitle('Monitors · Product analytics');
  const monitors = useAnalyticsMonitors();
  const canWrite = useCan('responder');
  const navigate = useNavigate();
  const toggle = useAction((m: AnalyticsMonitor) => analyticsApi.updateMonitor(m.id, { enabled: !m.enabled }), {
    invalidate: [['analytics', 'monitors'], ['analytics', 'monitor']],
    success: (m) => (m.enabled ? 'Monitor resumed' : 'Monitor paused'),
  });
  const list = monitors.data?.monitors ?? [];
  const alerting = list.filter((m) => m.enabled && m.state === 'alert').length;
  return (
    <div>
      <PaHeader
        tab="monitors"
        actions={
          canWrite && (
            <ButtonLink size="sm" variant="primary" icon={<Plus />} to={paHref('monitors/new')}>
              New monitor
            </ButtonLink>
          )
        }
      />
      {monitors.error ? (
        <ErrorState error={monitors.error} onRetry={() => void monitors.refetch()} />
      ) : !monitors.data ? (
        <LoadingState />
      ) : !list.length ? (
        <EmptyState
          icon={<BellRing className="size-6" />}
          title="No product monitors yet"
          description="Watch a product metric — checkout conversion, sign-ups per hour, revenue — and notify a channel or page the on-call team when it breaks a threshold or changes sharply."
          action={
            canWrite && (
              <ButtonLink variant="primary" icon={<Plus />} to={paHref('monitors/new')}>
                New monitor
              </ButtonLink>
            )
          }
        />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Monitors" value={formatNumber(list.length)} icon={<BellRing />} />
            <Stat label="Alerting" value={formatNumber(alerting)} tone={alerting ? 'rose' : 'emerald'} icon={<Siren />} />
            <Stat label="Paging on-call" value={formatNumber(list.filter((m) => m.action === 'page').length)} />
            <Stat label="Paused" value={formatNumber(list.filter((m) => !m.enabled).length)} />
          </div>
          <Card>
            <Table>
              <THead>
                <TH>State</TH>
                <TH>Monitor</TH>
                <TH>Alert when</TH>
                <TH className="text-right">Last value</TH>
                <TH>Action</TH>
                <TH>Checked</TH>
                <TH />
              </THead>
              <tbody>
                {list.map((m) => (
                  <TR key={m.id} onClick={() => navigate(paHref(`monitors/${m.id}`))} className={clsx(!m.enabled && 'opacity-60')}>
                    <TD>
                      <MonitorStateBadge m={m} />
                    </TD>
                    <TD>
                      <div className="flex items-center gap-1.5 font-medium text-zinc-100">
                        {m.kind === 'funnel' ? <Funnel className="size-3.5 text-zinc-500" /> : <ChartLine className="size-3.5 text-zinc-500" />}
                        {m.name}
                      </div>
                      <div className="max-w-sm truncate text-xs text-zinc-500">{queryText(m.query)}</div>
                    </TD>
                    <TD className="text-xs text-zinc-300">
                      {conditionText(m.kind, m.condition)} <span className="text-zinc-500">over {windowLabel(m.windowMinutes)}</span>
                    </TD>
                    <TD className={clsx('tabular text-right', m.state === 'alert' ? 'text-rose-300' : 'text-zinc-200')}>{monitorValue(m.kind, m.lastValue)}</TD>
                    <TD>
                      {m.action === 'page' ? (
                        <Badge tone="orange" icon={<Siren />}>
                          page · {m.severity}
                        </Badge>
                      ) : (
                        <Badge tone="sky" icon={<BellRing />}>
                          notify · {m.channelIds.length}
                        </Badge>
                      )}
                    </TD>
                    <TD className="whitespace-nowrap text-zinc-500">{m.lastEvaluatedAt ? relativeTime(m.lastEvaluatedAt) : 'never'}</TD>
                    <TD className="text-right" onClick={(e) => e.stopPropagation()}>
                      {canWrite && (
                        <IconButton label={m.enabled ? 'Pause monitor' : 'Resume monitor'} size="sm" onClick={() => toggle.mutate(m)}>
                          {m.enabled ? <Pause /> : <Play />}
                        </IconButton>
                      )}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </Card>
        </div>
      )}
    </div>
  );
}

export function MonitorDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const canWrite = useCan('responder');
  const monitor = useAnalyticsMonitor(id);
  const channels = useChannels();
  const services = useServices();
  const m = monitor.data;
  useDocumentTitle(m ? `${m.name} · Monitors` : 'Monitor · Product analytics');
  const evaluate = useAction(() => analyticsApi.evaluateMonitor(id), {
    invalidate: [['analytics', 'monitor', id], ['analytics', 'monitors']],
    success: (r) => r.evaluation?.message ?? 'Evaluated',
  });
  const toggle = useAction((enabled: boolean) => analyticsApi.updateMonitor(id, { enabled }), {
    invalidate: [['analytics', 'monitor', id], ['analytics', 'monitors']],
    success: (r) => (r.enabled ? 'Monitor resumed' : 'Monitor paused'),
  });
  const remove = useAction(() => analyticsApi.deleteMonitor(id), {
    invalidate: [['analytics', 'monitors']],
    success: 'Monitor deleted',
    onSuccess: () => navigate(paHref('monitors')),
  });

  return (
    <div>
      <PaHeader tab="monitors" />
      <div className="mb-3">
        <ButtonLink to={paHref('monitors')} size="xs" variant="ghost" icon={<ArrowLeft />}>
          All monitors
        </ButtonLink>
      </div>
      {monitor.error ? (
        <ErrorState error={monitor.error} />
      ) : !m ? (
        <LoadingState />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-start gap-4 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <MonitorStateBadge m={m} />
                <h2 className="truncate text-lg font-semibold text-zinc-50">{m.name}</h2>
              </div>
              <p className="mt-1 text-[13px] text-zinc-400">
                Alert when {queryText(m.query).replace(/^./, (c) => c.toLowerCase())} is {conditionText(m.kind, m.condition)}, measured over {windowLabel(m.windowMinutes)}.
              </p>
              {m.lastError && <p className="mt-1 text-xs text-rose-300">Last error: {m.lastError}</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <ButtonLink
                size="sm"
                variant="ghost"
                icon={m.kind === 'funnel' ? <Funnel /> : <ChartLine />}
                to={
                  m.query.kind === 'funnel'
                    ? analysisHref('funnels', { steps: m.query.steps, windowMinutes: m.query.windowMinutes ?? 1440, order: m.query.order ?? 'ordered', filters: m.query.filters ?? [], segmentId: m.query.segmentId ?? null, range: '7d' })
                    : analysisHref('insights', { series: [m.query.series], filters: m.query.filters ?? [], segmentId: m.query.segmentId ?? null, range: '7d' })
                }
              >
                Open analysis
              </ButtonLink>
              {canWrite && (
                <>
                  <Button size="sm" variant="secondary" icon={<RefreshCw />} loading={evaluate.isPending} onClick={() => evaluate.mutate(undefined)}>
                    Evaluate now
                  </Button>
                  <ButtonLink size="sm" variant="secondary" icon={<Pencil />} to={paHref(`monitors/${m.id}/edit`)}>
                    Edit
                  </ButtonLink>
                  <Menu
                    align="right"
                    trigger={({ toggle: t }) => (
                      <IconButton label="More actions" onClick={t}>
                        <Ellipsis />
                      </IconButton>
                    )}
                    items={[
                      { label: m.enabled ? 'Pause' : 'Resume', icon: m.enabled ? <Pause /> : <Play />, onClick: () => toggle.mutate(!m.enabled) },
                      'divider',
                      {
                        label: 'Delete',
                        icon: <Trash2 />,
                        danger: true,
                        onClick: async () => {
                          if (await confirmDialog({ title: `Delete “${m.name}”?`, message: 'Open alerts from this monitor stay until resolved.', confirmLabel: 'Delete', danger: true }))
                            remove.mutate(undefined);
                        },
                      },
                    ]}
                  />
                </>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Last value" value={monitorValue(m.kind, m.lastValue)} tone={m.state === 'alert' ? 'rose' : undefined} sub={m.lastSample !== null ? `${formatNumber(m.lastSample)} in sample` : undefined} />
            <Stat label="Baseline" value={monitorValue(m.kind, m.lastBaseline)} sub={m.condition.type === 'change' ? `${m.condition.compareTo === '1d' ? 'a day' : 'a week'} earlier` : 'not used'} />
            <Stat label="Last checked" value={m.lastEvaluatedAt ? relativeTime(m.lastEvaluatedAt) : 'never'} sub={`every ${windowLabel(m.intervalMinutes)}`} />
            <Stat label="Last triggered" value={m.lastTriggeredAt ? relativeTime(m.lastTriggeredAt) : 'never'} tone={m.state === 'alert' ? 'rose' : undefined} />
          </div>

          <SectionCard title="History" description="Every evaluation in the last 7 days; gaps had too few events to judge">
            <HistoryChart m={m} />
          </SectionCard>

          <div className="grid gap-4 lg:grid-cols-2">
            <SectionCard title="Settings">
              <DescriptionList
                items={[
                  ['Metric', queryText(m.query)],
                  ['Filters', m.query.filters?.length ? m.query.filters.map(filterText).join(', ') : 'None'],
                  ['Window', `${windowLabel(m.windowMinutes)}, ending ${m.lagMinutes ? `${m.lagMinutes} min ago (late events)` : 'now'}`],
                  ['Minimum sample', m.minSample ? `${formatNumber(m.minSample)} ${m.kind === 'funnel' ? 'people' : 'events'}` : 'None'],
                  ['Checked every', windowLabel(m.intervalMinutes)],
                ]}
              />
            </SectionCard>
            <SectionCard title="When it alerts">
              <DescriptionList
                items={[
                  ['Action', m.action === 'page' ? 'Page on-call (opens an alert on the service)' : 'Notify channels'],
                  ...(m.action === 'page'
                    ? ([
                        ['Service', services.data?.find((s) => s.id === m.serviceId)?.name ?? m.serviceId ?? '—'],
                        ['Severity', m.severity],
                      ] as Array<[string, string]>)
                    : ([
                        [
                          'Channels',
                          m.channelIds.length ? m.channelIds.map((cid) => channels.data?.find((c) => c.id === cid)?.name ?? cid).join(', ') : 'None — the alert is only recorded',
                        ],
                      ] as Array<[string, string]>)),
                  ['Created', formatDateTime(m.createdAt)],
                ]}
              />
            </SectionCard>
          </div>

          <SectionCard title="Recent evaluations" bodyClassName="p-0">
            {m.history.length ? (
              <Table>
                <THead>
                  <TH>Time</TH>
                  <TH>State</TH>
                  <TH className="text-right">Value</TH>
                  <TH className="text-right">Baseline</TH>
                  <TH className="text-right">Sample</TH>
                </THead>
                <tbody>
                  {[...m.history]
                    .reverse()
                    .slice(0, 25)
                    .map((h) => (
                      <TR key={h.ts}>
                        <TD className="text-zinc-300">{formatDateTime(h.ts)}</TD>
                        <TD>
                          <Badge tone={STATE_BADGE[h.state].tone}>{STATE_BADGE[h.state].label}</Badge>
                        </TD>
                        <TD className="tabular text-right text-zinc-200">{monitorValue(m.kind, h.value)}</TD>
                        <TD className="tabular text-right text-zinc-400">{monitorValue(m.kind, h.baseline)}</TD>
                        <TD className="tabular text-right text-zinc-400">{formatNumber(h.sample)}</TD>
                      </TR>
                    ))}
                </tbody>
              </Table>
            ) : (
              <EmptyState compact title="Not evaluated yet" description="Monitors are checked about once a minute, on their interval." />
            )}
          </SectionCard>
        </div>
      )}
    </div>
  );
}

function HistoryChart({ m }: { m: AnalyticsMonitor & { history: Array<{ ts: string; value: number | null; baseline: number | null; sample: number; state: MonitorState }> } }) {
  // Evaluations below the minimum sample are gaps: one order out of one checkout is not 100% conversion.
  const pts = m.history.map((h) => ({ at: Date.parse(h.ts), ...h, value: h.sample < m.minSample ? null : h.value }));
  const alerts = pts.filter((p, i) => p.state === 'alert' && pts[i - 1]?.state !== 'alert');
  const now = Date.now();
  // Zoom in on young monitors (at least the last 3 hours) instead of squeezing them against the right edge.
  const from = Math.max(now - 7 * 86_400_000, Math.min(now - 3 * 3_600_000, pts[0]?.at ?? now));
  return (
    <TimeseriesChart
      height={220}
      format={(v) => monitorValue(m.kind, v)}
      emptyLabel="No evaluations yet"
      from={from}
      to={now}
      thresholds={m.condition.type === 'threshold' ? [{ value: m.condition.value, label: `${m.condition.op} ${monitorValue(m.kind, m.condition.value)}`, color: '#f43f5e', extendDomain: true }] : []}
      markers={alerts.map((a) => ({ at: a.at, label: 'alert', color: '#f43f5e' }))}
      series={[
        { key: 'value', label: m.kind === 'funnel' ? 'Conversion' : 'Value', points: pts.map((p) => [p.at, p.value]) },
        ...(m.condition.type === 'change' ? [{ key: 'baseline', label: 'Baseline', points: pts.map((p) => [p.at, p.baseline] as [number, number | null]), color: '#71717a' }] : []),
      ]}
    />
  );
}
