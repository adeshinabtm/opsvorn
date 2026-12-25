import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { Drain, DrainWithToken } from '@shared/drains';
import type { ChangeEvent } from '@shared/insights';
import type { MetricQueryRequest, MetricSeries } from '@shared/metrics';
import { formatTagValue } from '@shared/metrics-query';
import { formatSearchTerm } from '@shared/search';
import { Activity, CircleAlert, Clock, EllipsisVertical, ExternalLink, Gauge, GitCommitVertical, Plus, RotateCcw, ScrollText, Settings2, Trash2, Waypoints } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../../../components/data';
import { Select, Toggle } from '../../../../components/form';
import { Menu, type MenuItem } from '../../../../components/overlay';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../../../components/timerange';
import { TimeseriesChart, type TimeseriesMarker } from '../../../../components/timeseries';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../../../components/ui';
import { useCan } from '../../../../lib/auth';
import { formatCompact, formatLatency, formatPct, pluralize, countOf } from '../../../../lib/format';
import { useAction } from '../../../../lib/hooks';
import { EVENT_KIND_COLORS, EVENT_KIND_ICONS, eventKindLabel, eventMarkers, eventsApi, thinMarkerLabels } from '../../../events/api';
import { useMetricQuery, useMetricTagValues } from '../../../metrics/api';
import { commonUnit, useChartScale } from '../../../metrics/parts';
import { StepNumber } from '../../parts';
import { drainApi, useDrains } from './api';
import { CreateDrainModal, DrainDrawer, RevealModal, useDeleteDrain, useRotateDrain } from './DrainDialogs';
import { Callout, drainHealth, DrainStatusBadge } from './parts';
import type { DrainChart, DrainChartQuery, DrainPlatformSpec, TagFilter } from './spec';

// Drains flush derived metrics in 10-second buckets.
const MIN_STEP_MS = 10_000;
/** Plot width a half-width chart has on a wide screen, for thinning marker labels. */
const CHART_WIDTH_PX = 560;

/** One platform's drains page: its drains, then request metrics and deploys for the chosen service and range. */
export function DrainsPage({ spec }: { spec: DrainPlatformSpec }) {
  const drains = useDrains(spec.platform);
  const isAdmin = useCan('admin');
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<{ result: DrainWithToken; rotated: boolean } | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const open = drains.data?.find((d) => d.id === openId) ?? null;
  const onRotated = (result: DrainWithToken) => {
    setOpenId(null);
    setRevealed({ result, rotated: true });
  };

  const dialogs = (
    <>
      {creating && (
        <CreateDrainModal
          spec={spec}
          onClose={() => setCreating(false)}
          onCreated={(result) => {
            setCreating(false);
            setRevealed({ result, rotated: false });
          }}
        />
      )}
      {revealed && <RevealModal spec={spec} result={revealed.result} rotated={revealed.rotated} onClose={() => setRevealed(null)} />}
      {open && <DrainDrawer key={open.id} spec={spec} drain={open} onClose={() => setOpenId(null)} onRotated={onRotated} />}
    </>
  );

  if (drains.isLoading) return <LoadingState />;
  if (drains.error && !drains.data) return <ErrorState error={drains.error} onRetry={() => void drains.refetch()} />;
  const list = drains.data ?? [];
  return (
    <div className="flex flex-col gap-5">
      {list.length ? (
        <>
          <DrainList spec={spec} drains={list} canEdit={isAdmin} onOpen={setOpenId} onCreate={() => setCreating(true)} onRotated={onRotated} />
          <DrainOverview spec={spec} drains={list} />
        </>
      ) : (
        <DrainsEmpty spec={spec} canCreate={isAdmin} onCreate={() => setCreating(true)} />
      )}
      {dialogs}
    </div>
  );
}

// ---------------------------------------------------------------- empty

function DrainsEmpty({ spec, canCreate, onCreate }: { spec: DrainPlatformSpec; canCreate: boolean; onCreate: () => void }) {
  const steps = ['Create a drain URL in Opsvorn', `Add it to ${spec.label}`, 'Logs, request metrics and deploys show up here'];
  return (
    <Card className="overflow-hidden">
      <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-5 p-6">
          <div>
            <h3 className="text-sm font-semibold text-zinc-100">Connect {spec.label}</h3>
            <p className="mt-1 max-w-prose text-xs leading-relaxed text-zinc-500">{spec.createDescription}</p>
          </div>
          <ol className="flex flex-col gap-3">
            {steps.map((s, i) => (
              <li key={s} className="flex items-center gap-3 text-xs text-zinc-300">
                <StepNumber n={i + 1} />
                {s}
              </li>
            ))}
          </ol>
          {canCreate ? (
            <Button variant="primary" icon={<Plus />} className="w-fit" onClick={onCreate}>
              Create drain URL
            </Button>
          ) : (
            <Callout>Creating a drain needs the admin role. Ask an admin to connect {spec.label}.</Callout>
          )}
        </div>
        <div className="border-t border-zinc-800/80 bg-zinc-950/30 p-6 lg:border-t-0 lg:border-l">
          <h4 className="mb-4 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">What a drain collects</h4>
          <ul className="flex flex-col gap-4">
            {spec.collects.map((c) => (
              <li key={c.title} className="flex gap-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400 [&_svg]:size-4">{c.icon}</span>
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-zinc-100">{c.title}</div>
                  <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{c.description}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- drain list

function DrainList({
  spec,
  drains,
  canEdit,
  onOpen,
  onCreate,
  onRotated,
}: {
  spec: DrainPlatformSpec;
  drains: Drain[];
  canEdit: boolean;
  onOpen: (id: string) => void;
  onCreate: () => void;
  onRotated: (r: DrainWithToken) => void;
}) {
  const remove = useDeleteDrain(spec);
  const rotate = useRotateDrain(spec, onRotated);
  const setEnabled = useAction(({ drain, enabled }: { drain: Drain; enabled: boolean }) => drainApi.update(drain.id, { enabled }), {
    invalidate: [['drains', spec.platform]],
    success: (d) => (d.enabled ? `${d.name} resumed` : `${d.name} paused: deliveries are discarded`),
  });
  const menu = (d: Drain): MenuItem[] =>
    canEdit
      ? [
          { label: 'Open', icon: <Settings2 />, onClick: () => onOpen(d.id) },
          { label: 'Rotate URL', icon: <RotateCcw />, onClick: () => void rotate.run(d) },
          'divider',
          { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void remove(d) },
        ]
      : [{ label: 'Open', icon: <Settings2 />, onClick: () => onOpen(d.id) }];
  return (
    <SectionCard
      title="Drains"
      icon={<Waypoints />}
      description={`Each drain has its own URL; ${spec.label} sends deliveries to it.`}
      actions={
        canEdit && (
          <Button size="sm" icon={<Plus />} onClick={onCreate}>
            Add drain
          </Button>
        )
      }
      bodyClassName="p-0"
    >
      <Table>
        <THead>
          <TH>Name</TH>
          <TH>Status</TH>
          <TH className="hidden lg:table-cell">URL</TH>
          <TH className="hidden text-right sm:table-cell">Received</TH>
          <TH>Last delivery</TH>
          <TH className="w-0">
            <span className="sr-only">Actions</span>
          </TH>
        </THead>
        <tbody>
          {drains.map((d) => (
            <TR key={d.id} onClick={() => onOpen(d.id)}>
              <TD className="max-w-72">
                <div className="truncate font-medium text-zinc-100">{d.name}</div>
                <div className="truncate text-[11px] text-zinc-500">
                  {d.config.service ?? 'Service from the platform'}
                  {d.config.env && ` · ${d.config.env}`}
                </div>
              </TD>
              <TD>
                <DrainStatusBadge drain={d} />
                {drainHealth(d) === 'error' && d.lastError && (
                  <div className="mt-1 max-w-56 truncate text-[11px] text-rose-300" title={d.lastError}>
                    {d.lastError}
                  </div>
                )}
              </TD>
              <TD className="hidden font-mono text-[11px] text-zinc-500 lg:table-cell">{d.urlHint}</TD>
              <TD className="tabular hidden text-right text-xs whitespace-nowrap text-zinc-300 sm:table-cell">
                <span title={`${pluralize(d.stats.logs, 'log')} · ${d.stats.metrics} metric points · ${d.stats.changes} change events`}>
                  {countOf(d.stats.logs, 'log')}
                  <span className="text-zinc-600"> · </span>
                  {countOf(d.stats.metrics, 'point')}
                </span>
              </TD>
              <TD className="text-xs text-zinc-400">
                <RelativeTime value={d.lastReceivedAt} fallback="Never" />
              </TD>
              <TD onClick={(e) => e.stopPropagation()}>
                <div className="flex items-center justify-end gap-2">
                  {canEdit && (
                    <span title={d.enabled ? 'Accepting deliveries' : 'Paused'}>
                      <Toggle
                        size="sm"
                        checked={d.enabled}
                        disabled={setEnabled.isPending}
                        onChange={(enabled) => setEnabled.mutate({ drain: d, enabled })}
                        label={<span className="sr-only">Accept deliveries for {d.name}</span>}
                      />
                    </span>
                  )}
                  <Menu
                    trigger={({ toggle }) => (
                      <IconButton label={`Actions for ${d.name}`} size="sm" onClick={toggle}>
                        <EllipsisVertical />
                      </IconButton>
                    )}
                    items={menu(d)}
                  />
                </div>
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- overview

function useServiceParam(): [string, (v: string) => void] {
  const [params, setParams] = useSearchParams();
  const set = useCallback(
    (v: string) =>
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (v) p.set('service', v);
          else p.delete('service');
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
  return [params.get('service') ?? '', set];
}

function tagFilter(service: string): TagFilter {
  return (...extra) => {
    const terms = [service ? `service:${formatTagValue(service)}` : '', ...extra].filter(Boolean);
    return terms.length ? `{${terms.join(',')}}` : '{*}';
  };
}

/** Time range query parameters for links into the other explorers. */
function rangeParams(range: TimeRangeState): Record<string, string> {
  return range.preset ? { t: range.preset } : { from: String(Math.round(range.from)), to: String(Math.round(range.to)) };
}

function useDrainChanges(spec: DrainPlatformSpec, range: TimeRangeState, service: string) {
  const from = Math.floor(range.from / 60_000) * 60_000;
  const to = Math.ceil(range.to / 60_000) * 60_000;
  return useQuery({
    queryKey: ['change-events', 'drains', spec.platform, from, to, service || null],
    queryFn: async () => (await eventsApi.list({ from, to, q: formatSearchTerm('source', spec.platform), service: service || null, limit: 200 })).events,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

function DrainOverview({ spec, drains }: { spec: DrainPlatformSpec; drains: Drain[] }) {
  const range = useTimeRange('4h');
  const [service, setService] = useServiceParam();
  const f = useMemo(() => tagFilter(service), [service]);
  const tagValues = useMetricTagValues(spec.serviceMetric, 'service', '');
  const services = useMemo(() => {
    const s = new Set((tagValues.data?.values ?? []).map((v) => v.value));
    for (const d of drains) if (d.config.service) s.add(d.config.service);
    if (service) s.add(service);
    return [...s].sort();
  }, [tagValues.data, drains, service]);
  const changes = useDrainChanges(spec, range, service);
  const markers = useMemo(() => thinMarkerLabels(eventMarkers(changes.data, { withService: !service }), range.from, range.to, CHART_WIDTH_PX), [changes.data, service, range.from, range.to]);

  const scope = [formatSearchTerm('source', spec.platform), service ? formatSearchTerm('service', service) : ''].filter(Boolean).join(' ');
  const logsHref = `/logs?${new URLSearchParams({ q: scope, ...rangeParams(range) })}`;
  const eventsHref = `/events?${new URLSearchParams({ q: formatSearchTerm('source', spec.platform), ...(service ? { service } : {}), ...rangeParams(range) })}`;

  return (
    <section className="flex flex-col gap-4" aria-label={`${spec.label} overview`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto text-sm font-semibold text-zinc-100">Overview</h3>
        <Select
          inputSize="sm"
          aria-label="Service"
          className="w-44"
          value={service}
          onChange={(e) => setService(e.target.value)}
          placeholder="All services"
          options={services.map((s) => ({ value: s, label: s }))}
        />
        <TimeRangePicker value={range} />
        <ButtonLink size="sm" to={logsHref} icon={<ScrollText />}>
          View logs
        </ButtonLink>
      </div>
      <HeadlineStats spec={spec} f={f} range={range} drains={drains} />
      <div className="grid gap-4 xl:grid-cols-2">
        {spec.charts.map((c) => (
          <DrainChartCard key={c.id} chart={c} f={f} range={range} markers={markers} />
        ))}
      </div>
      <RecentChanges spec={spec} events={changes.data} loading={changes.isLoading} eventsHref={eventsHref} />
    </section>
  );
}

function HeadlineStats({ spec, f, range, drains }: { spec: DrainPlatformSpec; f: TagFilter; range: TimeRangeState; drains: Drain[] }) {
  const step = Math.max(range.step(), MIN_STEP_MS);
  const request = useMemo<MetricQueryRequest>(
    () => ({
      queries: { r: spec.headline.requests(f), e: spec.headline.errors(f), l: spec.headline.latency(f) },
      from: range.from,
      to: range.to,
      step,
    }),
    [spec, f, range.from, range.to, step],
  );
  const result = useMetricQuery(request);
  const withData = (q: string) => (result.data?.series ?? []).filter((s) => s.query === q && !s.band && s.stats.count > 0);
  const total = (q: string) => {
    const s = withData(q);
    return s.length ? s.reduce((a, x) => a + (x.stats.sum ?? 0), 0) : null;
  };
  const requests = total('r');
  const errors = requests === null ? null : (total('e') ?? 0);
  // Like a query value widget: the percentile series averaged over the range.
  const latency = withData('l')[0]?.stats.avg ?? null;
  const rate = requests ? ((errors ?? 0) / requests) * 100 : null;
  const minutes = Math.max(1, (range.to - range.from) / 60_000);

  const last = drains.reduce<string | null>((a, d) => (d.lastReceivedAt && (!a || d.lastReceivedAt > a) ? d.lastReceivedAt : a), null);
  const receiving = drains.filter((d) => drainHealth(d) === 'active').length;
  const failing = drains.filter((d) => drainHealth(d) === 'error').length;
  const none = result.isLoading ? '…' : '—';
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat
        label="Requests"
        icon={<Activity />}
        value={requests === null ? none : formatCompact(requests)}
        sub={requests === null ? 'No request logs in this range' : `${formatCompact(requests / minutes)} per minute`}
      />
      <Stat label={spec.headline.latencyLabel} icon={<Gauge />} value={latency === null ? none : formatLatency(latency)} sub="Averaged over the range" />
      <Stat
        label="Error rate"
        icon={<CircleAlert />}
        tone={rate !== null && rate >= 1 ? 'rose' : rate !== null && rate > 0 ? 'amber' : 'neutral'}
        value={rate === null ? none : formatPct(rate)}
        sub={errors === null ? '5xx responses' : `${formatCompact(errors)} 5xx ${errors === 1 ? 'response' : 'responses'}`}
      />
      <Stat
        label="Last delivery"
        icon={<Clock />}
        tone={failing ? 'rose' : 'neutral'}
        value={last ? <RelativeTime value={last} /> : 'Never'}
        sub={`${receiving} of ${pluralize(drains.length, 'drain')} receiving${failing ? ` · ${failing} failing` : ''}`}
      />
    </div>
  );
}

// ---------------------------------------------------------------- charts

/** Opens a chart's queries and formulas in the metrics explorer with the same range and display. */
function explorerHref(chart: DrainChart, queries: DrainChartQuery[], range: TimeRangeState): string {
  const p = new URLSearchParams();
  const formulas = chart.formulas ?? [];
  const named = queries.length > 1 || formulas.length > 0;
  for (const q of queries) p.append('q', named ? `${q.name}=${q.query}` : q.query);
  for (const fm of formulas) p.append('f', fm.expression);
  if (formulas.some((fm) => fm.alias)) for (const fm of formulas) p.append('fa', fm.alias ?? '');
  if (chart.hidden?.length) p.set('hide', chart.hidden.join(','));
  if (chart.type && chart.type !== 'line') p.set('viz', chart.type);
  if (chart.stacked) p.set('stack', '1');
  for (const [k, v] of Object.entries(rangeParams(range))) p.set(k, v);
  return `/metrics?${p}`;
}

function seriesLabel(s: MetricSeries, queries: DrainChartQuery[]): string {
  const q = queries.find((x) => x.name === s.query);
  const group = Object.values(s.group).filter(Boolean).join(' · ');
  if (q?.label) return group ? `${q.label} ${group}` : q.label;
  return group || s.label;
}

function seriesColor(s: MetricSeries, queries: DrainChartQuery[], chart: DrainChart): string | undefined {
  const values = Object.values(s.group);
  if (values.length === 1 && chart.colors?.[values[0]!]) return chart.colors[values[0]!];
  return values.length ? undefined : queries.find((q) => q.name === s.query)?.color;
}

function DrainChartCard({ chart, f, range, markers }: { chart: DrainChart; f: TagFilter; range: TimeRangeState; markers: TimeseriesMarker[] }) {
  const queries = useMemo(() => chart.queries(f), [chart, f]);
  return (
    <Card className="min-w-0">
      <div className="flex items-center justify-between gap-2 px-4 pt-3">
        <h4 className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-zinc-100" title={chart.hint}>
          <span className="text-zinc-500 [&_svg]:size-4">{chart.icon}</span>
          <span className="truncate">{chart.title}</span>
        </h4>
        <Link
          to={explorerHref(chart, queries, range)}
          className="focus-ring inline-flex shrink-0 items-center gap-1 rounded px-1 text-[11px] text-zinc-500 transition-colors hover:text-zinc-200"
          title="Open in the metrics explorer"
        >
          Explore
          <ExternalLink className="size-3" />
        </Link>
      </div>
      <div className="px-2 pt-1 pb-2">
        <DrainMetricChart chart={chart} queries={queries} range={range} markers={markers} />
      </div>
    </Card>
  );
}

function DrainMetricChart({ chart, queries, range, markers }: { chart: DrainChart; queries: DrainChartQuery[]; range: TimeRangeState; markers: TimeseriesMarker[] }) {
  const step = Math.max(range.step(), MIN_STEP_MS);
  const request = useMemo<MetricQueryRequest>(
    () => ({
      queries: Object.fromEntries(queries.map((q) => [q.name, q.query])),
      formulas: chart.formulas,
      hidden: chart.hidden,
      from: range.from,
      to: range.to,
      step,
    }),
    [queries, chart.formulas, chart.hidden, range.from, range.to, step],
  );
  const result = useMetricQuery(request);
  // A query with no matching data comes back as one all-null series: treat it as no data.
  const raw = useMemo(() => (result.data?.series ?? []).filter((s) => !s.band && s.points.some((p) => p[1] !== null)), [result.data]);
  const unit = chart.unit ?? commonUnit(raw);
  const labelled = useMemo(
    () => raw.map((s) => ({ key: s.id, label: seriesLabel(s, queries), points: s.points, color: seriesColor(s, queries, chart) })),
    [raw, queries, chart],
  );
  const stacked = chart.stacked ?? false;
  const { series, format } = useChartScale(labelled, unit, stacked);
  if (result.error && !result.data) return <ErrorState error={result.error} onRetry={() => void result.refetch()} />;
  return (
    <TimeseriesChart
      series={series}
      type={chart.type ?? 'line'}
      stacked={stacked}
      height={190}
      from={range.from}
      to={range.to}
      format={format}
      onZoom={range.setAbsolute}
      loading={result.isLoading}
      emptyLabel="No data in this time range"
      markers={markers}
      syncId="drains"
    />
  );
}

// ---------------------------------------------------------------- changes

function RecentChanges({ spec, events, loading, eventsHref }: { spec: DrainPlatformSpec; events: ChangeEvent[] | undefined; loading: boolean; eventsHref: string }) {
  const recent = useMemo(() => [...(events ?? [])].sort((a, b) => b.ts - a.ts).slice(0, 8), [events]);
  const more = (events?.length ?? 0) - recent.length;
  return (
    <SectionCard
      title="Recent changes"
      icon={<GitCommitVertical />}
      description={`Deploys and releases reported by ${spec.label}, also drawn as markers on the charts.`}
      actions={
        <Link to={eventsHref} className="focus-ring inline-flex items-center gap-1 rounded px-1 text-xs text-zinc-400 transition-colors hover:text-zinc-100">
          {more > 0 ? `All ${events!.length} in Events` : 'Open in Events'}
          <ExternalLink className="size-3" />
        </Link>
      }
      bodyClassName="p-0"
    >
      {loading ? (
        <LoadingState className="py-8" />
      ) : recent.length ? (
        <ul className="divide-y divide-zinc-800/70">
          {recent.map((e) => (
            <ChangeRow key={e.id} event={e} href={`${eventsHref}&${new URLSearchParams({ event: e.id })}`} />
          ))}
        </ul>
      ) : (
        <EmptyState compact icon={<GitCommitVertical />} title="No changes in this range" description={spec.changesHint} />
      )}
    </SectionCard>
  );
}

function ChangeRow({ event: e, href }: { event: ChangeEvent; href: string }) {
  const Icon = EVENT_KIND_ICONS[e.kind] ?? EVENT_KIND_ICONS.custom;
  const color = EVENT_KIND_COLORS[e.kind] ?? EVENT_KIND_COLORS.custom;
  const meta = [eventKindLabel(e.kind), e.service, e.env, e.author].filter(Boolean).join(' · ');
  return (
    <li>
      <Link to={href} className="flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/30">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full" style={{ background: `${color}1f`, color }}>
          <Icon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] text-zinc-200">{e.title}</div>
          <div className="truncate text-[11px] text-zinc-500">{meta}</div>
        </div>
        {e.version && (
          <Badge className="hidden max-w-40 truncate font-mono sm:inline-flex" title={e.version}>
            {e.version}
          </Badge>
        )}
        {e.alertType === 'error' && <Badge tone="rose">Failed</Badge>}
        <RelativeTime value={new Date(e.ts).toISOString()} className="shrink-0 text-xs text-zinc-500" />
      </Link>
    </li>
  );
}
