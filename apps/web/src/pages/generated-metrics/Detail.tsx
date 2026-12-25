// /generated-metrics/:id: the metric's chart, usage (events, series, folded groups), definition and
// backfill, with links to the metrics explorer, monitors and dashboards.
import { AlertTriangle, BellPlus, History, LayoutDashboard, LineChart, MoreHorizontal, Pause, Pencil, Play, Sigma, Trash2, XCircle } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import {
  GENMETRIC_OTHER,
  GENMETRIC_SOURCE_LABELS,
  genMetricKind,
  genMetricMeasureLabel,
  genMetricQuery,
  genMetricTagKey,
  type GenMetricListItem,
  type GenMetricUsageHour,
} from '@shared/genmetrics';
import { DescriptionList, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { Menu } from '../../components/overlay';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Button, ButtonLink, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, formatDateTime, formatNumber, pluralize, countOf } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { commonUnit, useChartScale } from '../metrics/parts';
import { useMetricQuery } from '../metrics/api';
import { genMetricKeys, genMetricsApi, useBackfillAction, useCancelBackfillAction, useGenMetric } from './api';
import {
  AddToDashboardModal,
  BACKFILL_CHOICES,
  BACKFILL_LABELS,
  BACKFILL_NOTE,
  BackfillSummary,
  explorerHref,
  GroupByChips,
  KindBadge,
  monitorHref,
  Notice,
  SourceBadge,
  sourceHref,
  StatusBadge,
} from './parts';

const HOUR = 3_600_000;

export default function GenMetricDetail() {
  const { id } = useParams();
  const q = useGenMetric(id);
  useDocumentTitle(q.data?.metric.name ?? 'Generated metric');
  if (q.isLoading) return <LoadingState />;
  if (q.error || !q.data) return <ErrorState error={q.error ?? new Error('Not found')} onRetry={() => void q.refetch()} />;
  return <DetailBody metric={q.data.metric} usage={q.data.usage} />;
}

function DetailBody({ metric: m, usage }: { metric: GenMetricListItem; usage: GenMetricUsageHour[] }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const canEdit = useCan('responder');
  const [dashOpen, setDashOpen] = useState(false);
  const busy = m.backfill.state === 'pending' || m.backfill.state === 'running';

  const toggle = useAction(() => genMetricsApi.update(m.id, { enabled: !m.enabled }), {
    invalidate: [genMetricKeys.all],
    success: m.enabled ? `Disabled ${m.name}` : `Enabled ${m.name}`,
  });
  const remove = useAction(() => genMetricsApi.remove(m.id), {
    // Not the whole prefix: refetching this (now deleted) metric's detail would 404 before we leave the page.
    invalidate: [genMetricKeys.list, ['metrics']],
    success: `Deleted ${m.name}`,
    onSuccess: () => {
      navigate('/generated-metrics');
      qc.removeQueries({ queryKey: genMetricKeys.detail(m.id) });
    },
  });
  const cancel = useCancelBackfillAction(m.id);

  const onDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete ${m.name}?`,
      message: 'Counting stops now. Points already written stay in the metric store until their retention ends; dashboards and monitors using the metric will stop receiving data.',
      confirmLabel: 'Delete metric',
      danger: true,
      typeToConfirm: m.name,
    });
    if (ok) remove.mutate();
  };

  return (
    <>
      <PageHeader
        back={{ to: '/generated-metrics', label: 'Generated metrics' }}
        icon={<Sigma />}
        title={<span className="font-mono">{m.name}</span>}
        description={m.description || `${genMetricMeasureLabel(m)}, generated from ${m.source === 'rum' ? 'RUM events' : m.source}.`}
        meta={
          <>
            <StatusBadge status={m.status} />
            <SourceBadge source={m.source} />
            <KindBadge def={m} />
            {m.unit && <span className="font-mono">{m.unit}</span>}
            {m.owner && <span>Owner {m.owner}</span>}
            <span>
              v{m.version} · updated <RelativeTime value={m.updatedAt} />
            </span>
          </>
        }
        actions={
          <>
            <ButtonLink to={explorerHref(m)} icon={<LineChart />}>
              Open in explorer
            </ButtonLink>
            {canEdit && (
              <ButtonLink to={monitorHref(m)} icon={<BellPlus />}>
                Create monitor
              </ButtonLink>
            )}
            {canEdit && (
              <Button icon={<LayoutDashboard />} onClick={() => setDashOpen(true)}>
                Add to dashboard
              </Button>
            )}
            {canEdit && (
              <ButtonLink to={`/generated-metrics/${m.id}/edit`} variant="primary" icon={<Pencil />}>
                Edit
              </ButtonLink>
            )}
            {canEdit && (
              <Menu
                trigger={({ toggle: open }) => (
                  <IconButton label="More actions" variant="secondary" onClick={open}>
                    <MoreHorizontal />
                  </IconButton>
                )}
                items={[
                  { label: m.enabled ? 'Disable' : 'Enable', icon: m.enabled ? <Pause /> : <Play />, onClick: () => toggle.mutate() },
                  busy ? { label: 'Cancel backfill', icon: <XCircle />, onClick: () => cancel.mutate() } : { label: 'Backfill…', icon: <History />, onClick: () => document.getElementById('genmetric-backfill')?.scrollIntoView({ behavior: 'smooth' }) },
                  'divider',
                  { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void onDelete() },
                ]}
              />
            )}
          </>
        }
      />

      {!m.enabled && (
        <Notice tone="neutral" icon={<Pause />} className="mb-4">
          This metric is disabled: matching events are not counted and no points are written. {canEdit && 'Enable it from the menu to resume counting from now.'}
        </Notice>
      )}
      {m.status === 'over_limit' && (
        <Notice tone="amber" icon={<AlertTriangle />} className="mb-4">
          Over its cardinality limit of {formatNumber(m.cardinalityLimit)} series per hour{m.overLimitAt && <> (last at {formatDateTime(m.overLimitAt)})</>}: new combinations of{' '}
          {m.groupBy.map(genMetricTagKey).join(', ')} are folded into the <code>{GENMETRIC_OTHER}</code> series. Remove a high-cardinality field or raise the limit.
        </Notice>
      )}

      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Series this hour"
          value={formatNumber(m.series)}
          sub={`Limit ${formatNumber(m.cardinalityLimit)} per hour`}
          tone={m.status === 'over_limit' ? 'amber' : 'neutral'}
        />
        <Stat label="Events counted · 24h" value={formatCompact(m.eventsPerDay)} sub="Before sampling and exclusion filters" />
        <Stat label="Counting since" value={<RelativeTime value={m.liveFrom} />} sub={formatDateTime(m.liveFrom)} />
        <Stat
          label="Backfill"
          value={busy ? `${Math.round(m.backfill.progress * 100)}%` : m.backfill.state === 'none' ? '—' : BACKFILL_LABELS[m.backfill.state]}
          sub={m.backfill.from && m.backfill.to ? `${formatDateTime(m.backfill.from)} → ${formatDateTime(m.backfill.to)}` : 'Stored history not recomputed'}
          tone={m.backfill.state === 'failed' ? 'rose' : busy ? 'sky' : 'neutral'}
        />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-5 xl:col-span-2">
          <MetricChart metric={m} />
          <UsageChart metric={m} usage={usage} />
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <SectionCard title="Definition" icon={<Sigma />}>
            <DescriptionList
              items={[
                ['Source', GENMETRIC_SOURCE_LABELS[m.source] + (m.source === 'rum' ? ` · ${m.measure.rumEvent ?? 'view'} events${m.measure.includeSynthetic ? ', synthetic included' : ''}` : '')],
                [
                  'Filter',
                  m.query.trim() ? (
                    <Link to={sourceHref(m)} className="font-mono text-xs [overflow-wrap:anywhere] text-accent-300 hover:underline">
                      {m.query}
                    </Link>
                  ) : (
                    <span className="text-zinc-500">All {m.source === 'rum' ? 'events' : m.source}</span>
                  ),
                ],
                ['Measure', genMetricMeasureLabel(m) + (m.measure.type === 'distribution' ? (m.measure.percentiles === false ? ' (no percentiles)' : ' with p50–p99') : '')],
                ['Group by', <GroupByChips key="g" groupBy={m.groupBy} max={10} />],
                ['Cardinality limit', `${formatNumber(m.cardinalityLimit)} series per hour`],
                ['Metric type', `${genMetricKind(m.measure)}${m.unit ? ` · ${m.unit}` : ''}`],
                ['Query', <code key="q" className="font-mono text-[11px] [overflow-wrap:anywhere] text-zinc-300">{genMetricQuery(m)}</code>],
                ['Created', <span key="c">{formatDateTime(m.createdAt)}</span>],
              ]}
            />
          </SectionCard>
          <BackfillCard metric={m} canEdit={canEdit} busy={busy} />
        </div>
      </div>
      {dashOpen && <AddToDashboardModal metric={m} open onClose={() => setDashOpen(false)} />}
    </>
  );
}

const DIST_AGGS = ['p50', 'p95', 'p99', 'avg', 'max'] as const;
const PLAIN_AGGS = ['avg', 'max', 'min', 'sum'] as const;

function MetricChart({ metric: m }: { metric: GenMetricListItem }) {
  const range = useTimeRange('1d');
  const dist = m.measure.type === 'distribution';
  const aggs: readonly string[] = dist ? (m.measure.percentiles === false ? PLAIN_AGGS : DIST_AGGS) : ['sum'];
  const [agg, setAgg] = useState<string>(aggs.includes('p95') ? 'p95' : aggs[0]!);
  const [split, setSplit] = useState(m.groupBy.length > 0);
  const query = genMetricQuery(m, { aggregator: agg, groupBy: split });
  const res = useMetricQuery({ query, from: range.from, to: range.to, step: range.step(), maxSeries: 20 });
  const raw = useMemo(() => (res.data?.series ?? []).map((s) => ({ key: s.id, label: s.label, points: s.points, unit: s.unit })), [res.data]);
  const { series, format, caption } = useChartScale(raw, commonUnit(res.data?.series ?? []), !dist);
  return (
    <SectionCard
      title="Metric"
      icon={<LineChart />}
      actions={
        <>
          {aggs.length > 1 && <SegmentedControl size="sm" value={agg} onChange={setAgg} options={aggs.map((a) => ({ value: a, label: a }))} />}
          {m.groupBy.length > 0 && (
            <SegmentedControl<'split' | 'total'>
              size="sm"
              value={split ? 'split' : 'total'}
              onChange={(v) => setSplit(v === 'split')}
              options={[
                { value: 'split', label: 'By tags' },
                { value: 'total', label: 'Total' },
              ]}
            />
          )}
          <TimeRangePicker value={range} />
        </>
      }
    >
      {res.error ? (
        <ErrorState error={res.error} onRetry={() => void res.refetch()} />
      ) : (
        <>
          <code className="mb-3 block font-mono text-[11px] [overflow-wrap:anywhere] text-zinc-500">{query}</code>
          <TimeseriesChart
            series={series}
            type={dist ? 'line' : 'bars'}
            stacked={!dist}
            height={240}
            from={range.from}
            to={range.to}
            format={format}
            loading={res.isLoading}
            onZoom={range.setAbsolute}
            emptyLabel={m.enabled ? 'No points yet: matching events are counted as they arrive' : 'No points in this range'}
          />
          {caption && <div className="mt-1 text-right text-[11px] text-zinc-500">{caption}</div>}
        </>
      )}
    </SectionCard>
  );
}

function UsageChart({ metric: m, usage }: { metric: GenMetricListItem; usage: GenMetricUsageHour[] }) {
  const now = Date.now();
  const from = Math.floor((now - 7 * 24 * HOUR) / HOUR) * HOUR;
  const to = Math.ceil(now / HOUR) * HOUR;
  const { events, series, folded, totals } = useMemo(() => {
    const at = (h: GenMetricUsageHour) => new Date(h.hour).getTime();
    let ev = 0;
    let fo = 0;
    let peak = 0;
    for (const h of usage) {
      ev += h.events;
      fo += h.folded;
      peak = Math.max(peak, h.series);
    }
    return {
      events: [{ key: 'events', label: 'Events', color: '#818cf8', points: usage.map((h): [number, number | null] => [at(h), h.events]) }],
      series: [
        { key: 'series', label: 'Series', color: '#34d399', points: usage.map((h): [number, number | null] => [at(h), h.series]) },
        ...(fo ? [{ key: 'folded', label: `Folded into ${GENMETRIC_OTHER}`, color: '#fbbf24', points: usage.map((h): [number, number | null] => [at(h), h.folded]) }] : []),
      ],
      folded: fo,
      totals: { events: ev, peak },
    };
  }, [usage]);
  return (
    <SectionCard
      title="Usage"
      icon={<History />}
      description={`Last 7 days · ${countOf(totals.events, 'event')} counted · peak ${pluralize(totals.peak, 'series', 'series')} per hour${folded ? ` · ${countOf(folded, 'folded event')}` : ''}`}
    >
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div>
          <div className="mb-1 text-[11px] font-medium text-zinc-500">Events counted per hour</div>
          <TimeseriesChart series={events} type="bars" height={150} from={from} to={to} legend="none" emptyLabel="No events counted yet" />
        </div>
        <div>
          <div className="mb-1 text-[11px] font-medium text-zinc-500">Series per hour</div>
          <TimeseriesChart
            series={series}
            type="line"
            height={150}
            from={from}
            to={to}
            legend={folded ? 'always' : 'none'}
            thresholds={[{ value: m.cardinalityLimit, label: 'limit', color: '#f59e0b', extendDomain: false }]}
            emptyLabel="No series written yet"
          />
        </div>
      </div>
    </SectionCard>
  );
}

function BackfillCard({ metric: m, canEdit, busy }: { metric: GenMetricListItem; canEdit: boolean; busy: boolean }) {
  const [hours, setHours] = useState('24');
  const start = useBackfillAction(m.id);
  const cancel = useCancelBackfillAction(m.id);
  const resume = m.backfill.state === 'failed' || m.backfill.state === 'cancelled';
  const what = m.source === 'rum' ? 'RUM events' : m.source;
  const onStart = async () => {
    const choice = BACKFILL_CHOICES.find((c) => c.value === hours)?.label.toLowerCase() ?? `last ${pluralize(Number(hours), 'hour')}`;
    const ok = await confirmDialog({
      title: resume ? `Resume the backfill of ${m.name}?` : `Backfill the ${choice}?`,
      message: resume
        ? `Opsvorn continues reading stored ${what} where the backfill stopped. ${BACKFILL_NOTE}`
        : `Opsvorn computes ${m.name} from stored ${what} over the ${choice} before it started counting live${m.backfill.state === 'done' ? ', extending the history it already backfilled' : ''}. ${BACKFILL_NOTE}`,
      confirmLabel: resume ? 'Resume backfill' : 'Start backfill',
    });
    if (ok) start.mutate(Number(hours));
  };
  return (
    <SectionCard title="Backfill" icon={<History />} description="Compute the metric from stored data for the time before it existed." className="scroll-mt-4">
      <div id="genmetric-backfill" className="flex flex-col gap-3">
        <BackfillSummary backfill={m.backfill} />
        {canEdit &&
          (busy ? (
            <Button variant="secondary" size="sm" icon={<XCircle />} loading={cancel.isPending} onClick={() => cancel.mutate()} className="self-start">
              Cancel backfill
            </Button>
          ) : !m.enabled ? (
            <p className="text-xs text-zinc-500">Enable the metric to backfill it.</p>
          ) : (
            <div className="flex items-center gap-2">
              {!resume && <Select className="w-44" inputSize="sm" value={hours} onChange={(e) => setHours(e.target.value)} options={BACKFILL_CHOICES.filter((c) => c.value !== '0')} />}
              <Button size="sm" icon={<History />} loading={start.isPending} onClick={() => void onStart()}>
                {resume ? 'Resume backfill' : 'Start backfill'}
              </Button>
            </div>
          ))}
        <p className="text-[11px] leading-relaxed text-zinc-500">{BACKFILL_NOTE}</p>
      </div>
    </SectionCard>
  );
}
