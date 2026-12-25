import { ArrowLeft, Crosshair, Download, Flame, GitCompareArrows, Highlighter, Route as RouteIcon, X } from 'lucide-react';
import { type ReactNode, useMemo, useRef, useState } from 'react';
import type { EndpointSummary, FlameGraphResponse, ProfiledService, ProfileSelector, TimelineGroupBy, TimelineResponse, TopFunction, TopFunctionSort } from '@shared/profiling';
import { serviceLabel } from '@shared/apm';
import { CHART_COLORS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesSeries } from '../../components/timeseries';
import { Badge, Button, ButtonLink, buttonClass, Card, CardHeader, Spinner } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { downloadUrls, useEndpoints, useFlameGraph, useProfiledServices, useTimeline, useTopFunctions } from './api';
import { FlameGraph } from './FlameGraph';
import { formatRate, formatRateLong, formatShare, formatValue, frameColor, packageOf, searchMatcher, shortName } from './model';
import { defaultType, FunctionSearch, ProfilingHeader, RuntimeBadge, runtimeLabel, SetupGuide, ShareBar, typeLabel, typeOptions, useSearchParamState, useUrlState, withValue } from './parts';

const GROUPS: Array<{ value: TimelineGroupBy; label: string }> = [
  { value: 'none', label: 'Total' },
  { value: 'version', label: 'Version' },
  { value: 'host', label: 'Host' },
  { value: 'env', label: 'Env' },
];

export default function Explorer() {
  useDocumentTitle('Profiler');
  const range = useTimeRange('1h');
  const { get, set } = useUrlState();
  const services = useProfiledServices(range);
  const list = services.data?.services ?? [];

  const service = get('service') || list[0]?.service || '';
  const svc = list.find((s) => s.service === service);
  const urlType = get('type');
  const type = svc ? (svc.types.some((t) => t.type === urlType) ? urlType : defaultType(svc)) : urlType || 'cpu';
  const env = get('env');
  const version = get('version');
  const host = get('host');
  const endpoint = get('endpoint');
  const upload = get('upload');
  const focus = get('focus');
  const group = (GROUPS.some((g) => g.value === get('group')) ? get('group') : 'version') as TimelineGroupBy;

  const { search, setSearch, debounced } = useSearchParamState();

  const sel = useMemo<ProfileSelector | null>(
    () =>
      service
        ? {
            service,
            type,
            from: range.from,
            to: range.to,
            env: env || undefined,
            version: version || undefined,
            host: host || undefined,
            endpoint: endpoint || undefined,
            uploadId: upload || undefined,
          }
        : null,
    [service, type, range.from, range.to, env, version, host, endpoint, upload],
  );

  const flame = useFlameGraph(sel, { maxNodes: 5000 });
  const timeline = useTimeline(sel, group);
  const flameRef = useRef<HTMLDivElement>(null);

  const setFocus = (name: string | null) => {
    set({ focus: name }, true);
    if (name) flameRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  if (services.isLoading) {
    return (
      <>
        <ProfilingHeader tab="explorer" actions={<TimeRangePicker value={range} />} />
        <LoadingState label="Loading profiled services…" />
      </>
    );
  }
  if (services.error && !services.data) {
    return (
      <>
        <ProfilingHeader tab="explorer" actions={<TimeRangePicker value={range} />} />
        <ErrorState error={services.error} onRetry={() => void services.refetch()} />
      </>
    );
  }
  if (!list.length && !get('service')) {
    return (
      <>
        <ProfilingHeader tab="explorer" actions={<TimeRangePicker value={range} />} />
        <SetupGuide />
      </>
    );
  }

  const versions = svc ? [...svc.versions].reverse().map((v) => v.version) : [];
  const compareLink =
    svc && svc.versions.length >= 2
      ? `/profiling/compare?${new URLSearchParams({ service, type, mode: 'versions', a: svc.versions[svc.versions.length - 2]!.version, b: svc.versions[svc.versions.length - 1]!.version, ...(env ? { env } : {}) }).toString()}`
      : `/profiling/compare?${new URLSearchParams({ service, type, mode: 'time', ...(env ? { env } : {}) }).toString()}`;

  return (
    <>
      <ProfilingHeader
        tab="explorer"
        actions={
          <>
            <ButtonLink to={compareLink} size="sm" icon={<GitCompareArrows />}>
              Compare
            </ButtonLink>
            <TimeRangePicker value={range} />
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Select
          inputSize="sm"
          aria-label="Service"
          className="w-full sm:w-56"
          value={service}
          onChange={(e) => set({ service: e.target.value, type: null, version: null, host: null, endpoint: null, upload: null, focus: null }, true)}
          options={withValue(
            list.map((s) => s.service),
            service,
          ).map((s) => {
            const r = list.find((x) => x.service === s)?.runtime;
            return { value: s, label: r ? `${serviceLabel(s)} · ${runtimeLabel(r)}` : serviceLabel(s) };
          })}
        />
        <Select
          inputSize="sm"
          aria-label="Profile type"
          className="w-full sm:w-48"
          value={type}
          onChange={(e) => set({ type: e.target.value, focus: null }, true)}
          options={svc ? typeOptions(svc) : [{ value: type, label: typeLabel(type) }]}
        />
        <Select
          inputSize="sm"
          aria-label="Environment"
          className="w-[calc(50%-4px)] sm:w-36"
          value={env}
          onChange={(e) => set({ env: e.target.value })}
          placeholder="All envs"
          options={withValue(svc?.envs ?? [], env).map((v) => ({ value: v, label: v }))}
        />
        <Select
          inputSize="sm"
          aria-label="Version"
          className="w-[calc(50%-4px)] sm:w-40"
          value={version}
          onChange={(e) => set({ version: e.target.value })}
          placeholder="All versions"
          options={withValue(versions, version).map((v) => ({ value: v, label: v }))}
        />
        <Select
          inputSize="sm"
          aria-label="Host"
          className="w-full sm:w-44"
          value={host}
          onChange={(e) => set({ host: e.target.value })}
          placeholder="All hosts"
          options={withValue(svc?.hosts ?? [], host).map((v) => ({ value: v, label: v }))}
        />
        {endpoint && (
          <FilterChip label="Endpoint" onClear={() => set({ endpoint: null })}>
            {endpoint}
          </FilterChip>
        )}
        {upload && (
          <FilterChip label="Single profile" onClear={() => set({ upload: null })}>
            {upload.slice(0, 8)}
          </FilterChip>
        )}
        {svc && !endpoint && !upload && (
          <span className="ml-auto hidden lg:inline-flex">
            <RuntimeBadge runtime={svc.runtime} />
          </span>
        )}
      </div>

      <TimelineCard
        timeline={timeline}
        group={group}
        onGroup={(g) => set({ group: g === 'version' ? null : g })}
        range={range}
        type={type}
        svc={svc}
        flame={flame.data}
      />

      <div ref={flameRef} className="scroll-mt-4">
        <Card className="mt-4">
          <CardHeader
            icon={<Flame />}
            title={focus ? 'Callers and callees' : 'Flame graph'}
            description={flame.data ? <FlameSummary data={flame.data} /> : 'Merging profiles…'}
            actions={
              <div className="hidden items-center gap-1.5 sm:flex">
                {flame.isFetching && <Spinner />}
                {sel && (
                  <a href={downloadUrls.merged(sel)} download className={buttonClass('ghost', 'sm')} title="Download the merged profile as gzipped pprof">
                    <Download className="size-3.5" />
                    pprof
                  </a>
                )}
              </div>
            }
          />
          <div className="border-b border-zinc-800/70 px-4 py-2.5">
            <FunctionSearch value={search} onChange={setSearch} />
          </div>
          <div className="p-4">
            <FlameBody flame={flame} sel={sel} focus={focus} search={search} onFocus={setFocus} onWiden={() => range.setPreset('1d')} />
          </div>
        </Card>
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px]">
        <TopFunctionsCard sel={sel} flame={flame.data} search={debounced} focus={focus} onFocus={setFocus} onHighlight={(name) => setSearch(name)} />
        <EndpointsCard sel={sel} endpoint={endpoint} onSelect={(e) => set({ endpoint: e === endpoint ? null : e }, true)} />
      </div>
    </>
  );
}

function FilterChip({ label, children, onClear }: { label: string; children: ReactNode; onClear: () => void }) {
  return (
    <span className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border border-accent-500/30 bg-accent-500/10 pr-1 pl-2 text-xs text-accent-100">
      <span className="text-accent-300/80">{label}</span>
      <span className="truncate font-mono">{children}</span>
      <button type="button" aria-label={`Clear ${label.toLowerCase()} filter`} onClick={onClear} className="focus-ring cursor-pointer rounded p-0.5 text-accent-300 hover:bg-accent-500/20 hover:text-accent-100">
        <X className="size-3.5" />
      </button>
    </span>
  );
}

function FlameSummary({ data }: { data: FlameGraphResponse }) {
  if (!data.profiles) return <>No profiles in this selection</>;
  const nodes = data.tree.parent.length;
  return (
    <>
      {pluralize(data.profiles, 'profile')} · {formatValue(data.total, data.unit)} {data.aggregation === 'avg' ? 'on average' : 'in total'}
      {data.totalNodes > nodes ? ` · ${formatNumber(nodes)} of ${pluralize(data.totalNodes, 'frame')} shown` : ` · ${pluralize(nodes, 'frame')}`}
    </>
  );
}

// ---------------------------------------------------------------- timeline

/**
 * Chart series in a stable order with stable colours, whatever the range: versions by first seen,
 * hosts and envs by name, "other" last (the API orders series by size, which changes with the range).
 */
function timelineSeries(data: TimelineResponse | undefined, group: TimelineGroupBy, svc: ProfiledService | undefined): TimeseriesSeries[] {
  const known =
    group === 'version'
      ? (svc?.versions ?? []).map((v) => v.version)
      : group === 'host' || group === 'env'
        ? [...((group === 'host' ? svc?.hosts : svc?.envs) ?? [])].sort((x, y) => x.localeCompare(y, undefined, { numeric: true }))
        : [];
  const rank = new Map(known.map((k, i) => [k, i]));
  const extra = (data?.series ?? [])
    .map((s) => s.key)
    .filter((k) => k !== 'other' && !rank.has(k))
    .sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
  for (const k of extra) rank.set(k, rank.size);
  const order = (k: string) => (k === 'other' ? Number.MAX_SAFE_INTEGER : rank.get(k)!);
  return [...(data?.series ?? [])]
    .sort((x, y) => order(x.key) - order(y.key))
    .map((s) => ({
      key: s.key,
      label: group === 'none' ? 'Total' : s.key === 'other' ? 'Other' : s.key || '(none)',
      points: s.points,
      color: s.key === 'other' ? '#71717a' : CHART_COLORS[order(s.key) % CHART_COLORS.length],
    }));
}

function TimelineCard({
  timeline,
  group,
  onGroup,
  range,
  type,
  svc,
  flame,
}: {
  timeline: ReturnType<typeof useTimeline>;
  group: TimelineGroupBy;
  onGroup: (g: TimelineGroupBy) => void;
  range: ReturnType<typeof useTimeRange>;
  type: string;
  svc: ProfiledService | undefined;
  flame: FlameGraphResponse | undefined;
}) {
  const data = timeline.data;
  const unit = data?.valueUnit ?? 'count';
  const series = useMemo(() => timelineSeries(data, group, svc), [data, group, svc]);
  // Groups are additive (rates, or snapshots summed across hosts): average the per-bucket totals.
  const overall = useMemo(() => {
    const byT = new Map<number, number>();
    for (const s of data?.series ?? []) for (const [t, v] of s.points) byT.set(t, (byT.get(t) ?? 0) + v);
    if (!byT.size) return null;
    let sum = 0;
    for (const v of byT.values()) sum += v;
    return sum / byT.size;
  }, [data]);
  const markers = useMemo(
    () =>
      (svc?.versions ?? [])
        .slice(1)
        .filter((v) => v.firstSeen > range.from && v.firstSeen < range.to)
        .map((v) => ({ at: v.firstSeen, label: `${v.version} first seen`, color: '#a78bfa' })),
    [svc, range.from, range.to],
  );
  const hosts = svc?.hosts.length ?? 0;
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-zinc-800/70 px-4 py-3">
        <div className="min-w-0">
          <div className="text-xs font-medium text-zinc-500">{typeLabel(type)}</div>
          <div className="mt-0.5 flex items-baseline gap-2">
            <span className="tabular text-xl font-semibold tracking-tight text-zinc-50">{overall === null ? '—' : formatRateLong(overall, unit)}</span>
            <span className="text-xs text-zinc-500">
              {data?.aggregation === 'avg' ? 'average, summed across hosts' : unit === 'cores' ? 'average' : 'average rate'}
              {flame && flame.profiles > 0 && ` · ${pluralize(flame.profiles, 'profile')}`}
              {hosts > 0 && ` · ${pluralize(hosts, 'host')}`}
            </span>
          </div>
        </div>
        <SegmentedControl<TimelineGroupBy> size="sm" value={group} onChange={onGroup} options={GROUPS} />
      </div>
      <div className="px-2 pt-3 pb-1">
        {timeline.error && !data ? (
          <ErrorState error={timeline.error} onRetry={() => void timeline.refetch()} className="py-6" />
        ) : (
          <TimeseriesChart
            series={series}
            type="area"
            stacked
            height={150}
            from={range.from}
            to={range.to}
            format={(v) => formatRate(v, unit)}
            onZoom={(from, to) => range.setAbsolute(from, to)}
            markers={markers}
            loading={timeline.isLoading}
            legend="auto"
            emptyLabel="No profiles in this time range"
          />
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- flame graph / sandwich

function FlameBody({
  flame,
  sel,
  focus,
  search,
  onFocus,
  onWiden,
}: {
  flame: ReturnType<typeof useFlameGraph>;
  sel: ProfileSelector | null;
  focus: string;
  search: string;
  onFocus: (name: string | null) => void;
  onWiden: () => void;
}) {
  const resetKey = sel ? `${sel.service}|${sel.type}` : '';
  if (flame.error && !flame.data) return <ErrorState error={flame.error} onRetry={() => void flame.refetch()} />;
  if (!flame.data) return <LoadingState label="Merging profiles…" />;
  const data = flame.data;
  if (!data.profiles) {
    return (
      <EmptyState
        compact
        icon={<Flame />}
        title={`No ${typeLabel(data.type, data.unit).toLowerCase()} profiles for this selection`}
        description="Profiles arrive about once a minute per process. Try a longer time range or remove a filter."
        action={
          <Button size="sm" onClick={onWiden}>
            Last 24 hours
          </Button>
        }
      />
    );
  }
  if (focus) return <Sandwich sel={sel!} focus={focus} search={search} grandTotal={data.total} top={data.top} onClear={() => onFocus(null)} resetKey={resetKey} />;
  return <FlameGraph tree={data.tree} unit={data.unit} search={search} grandTotal={data.total} resetKey={resetKey} onFocusFunction={onFocus} ariaLabel={`${typeLabel(data.type)} flame graph`} />;
}

function Sandwich({ sel, focus, search, grandTotal, top, onClear, resetKey }: { sel: ProfileSelector; focus: string; search: string; grandTotal: number; top: TopFunction[]; onClear: () => void; resetKey: string }) {
  const callers = useFlameGraph(sel, { focus, focusMode: 'callers', maxNodes: 2000 });
  const callees = useFlameGraph(sel, { focus, focusMode: 'callees', maxNodes: 3000 });
  const unit = callees.data?.unit ?? callers.data?.unit ?? 'count';
  const fnSelf = top.find((t) => t.name === focus)?.self;
  const total = callees.data?.focusTotal ?? null;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2">
        <Crosshair className="size-4 shrink-0 text-accent-300" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-[13px] text-zinc-100" title={focus}>
            {focus}
          </div>
          <div className="tabular mt-0.5 text-xs text-zinc-500">
            {total !== null ? (
              <>
                Total {formatValue(total, unit)} ({formatShare(total, grandTotal)})
                {fnSelf !== undefined && ` · self ${formatValue(fnSelf, unit)} (${formatShare(fnSelf, grandTotal)})`}
              </>
            ) : (
              'Loading…'
            )}
          </div>
        </div>
        <Button size="sm" variant="ghost" icon={<ArrowLeft />} onClick={onClear}>
          Full flame graph
        </Button>
      </div>
      <section aria-label="Callers">
        <h4 className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Callers · who calls it</h4>
        {callers.data ? (
          <FlameGraph tree={callers.data.tree} unit={unit} search={search} inverted grandTotal={grandTotal} maxHeight={300} resetKey={`${resetKey}|${focus}|callers`} ariaLabel={`Callers of ${focus}`} />
        ) : callers.error ? (
          <ErrorState error={callers.error} className="py-6" />
        ) : (
          <LoadingState className="py-8" />
        )}
      </section>
      <section aria-label="Callees">
        <h4 className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Callees · what it calls</h4>
        {callees.data ? (
          <FlameGraph tree={callees.data.tree} unit={unit} search={search} grandTotal={grandTotal} maxHeight={420} resetKey={`${resetKey}|${focus}|callees`} ariaLabel={`Callees of ${focus}`} />
        ) : callees.error ? (
          <ErrorState error={callees.error} className="py-6" />
        ) : (
          <LoadingState className="py-8" />
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- top functions

const PAGE = 25;

function TopFunctionsCard({
  sel,
  flame,
  search,
  focus,
  onFocus,
  onHighlight,
}: {
  sel: ProfileSelector | null;
  flame: FlameGraphResponse | undefined;
  search: string;
  focus: string;
  onFocus: (name: string) => void;
  onHighlight: (name: string) => void;
}) {
  const [sort, setSort] = useState<TopFunctionSort>('self');
  const [limit, setLimit] = useState(PAGE);
  const regex = /^\/.+\/[a-z]*$/.test(search.trim());
  // The flame graph response already carries the top 100 by self time; other views ask the server.
  const useServer = sort !== 'self' || Boolean(search.trim()) || limit > 100;
  const top = useTopFunctions(useServer && sel ? sel : null, { sort, limit: regex ? 1000 : Math.max(limit, 100), search: regex ? undefined : search.trim() || undefined });
  const data = useServer ? top.data : flame;
  const rows = useMemo(() => {
    const fns = (useServer ? top.data?.functions : flame?.top) ?? [];
    const m = regex ? searchMatcher(search) : null;
    return m ? fns.filter((f) => m(f.name) || m(f.file)) : fns;
  }, [useServer, top.data, flame, regex, search]);
  const unit = data?.unit ?? flame?.unit ?? 'count';
  const whole = data?.total ?? 0;
  const maxSelf = rows.reduce((a, r) => Math.max(a, r.self), 0);
  const maxTotal = rows.reduce((a, r) => Math.max(a, r.total), 0);
  const loading = useServer ? top.isLoading : !flame;
  return (
    <Card className="min-w-0">
      <CardHeader
        title="Top functions"
        description={search.trim() ? `Matching “${search.trim()}”` : `By ${sort === 'self' ? 'self' : sort === 'total' ? 'total' : 'name'} · click a function for its callers and callees`}
        actions={
          <SegmentedControl<TopFunctionSort>
            size="sm"
            value={sort}
            onChange={setSort}
            options={[
              { value: 'self', label: 'Self' },
              { value: 'total', label: 'Total' },
            ]}
          />
        }
      />
      {loading ? (
        <LoadingState className="py-10" />
      ) : top.error && useServer && !top.data ? (
        <ErrorState error={top.error} onRetry={() => void top.refetch()} />
      ) : !rows.length ? (
        <p className="px-4 py-10 text-center text-xs text-zinc-500">{search.trim() ? 'No functions match the search.' : 'No samples in this selection.'}</p>
      ) : (
        <>
          <Table>
            <THead>
              <TH>Function</TH>
              <TH className="w-40 text-right">Self</TH>
              <TH className="hidden w-40 text-right sm:table-cell">Total</TH>
              <TH className="w-10">
                <span className="sr-only">Actions</span>
              </TH>
            </THead>
            <tbody>
              {rows.slice(0, limit).map((f) => (
                <TopRow key={`${f.name}\u0000${f.file}`} f={f} unit={unit} whole={whole} maxSelf={maxSelf} maxTotal={maxTotal} selected={f.name === focus} onFocus={onFocus} onHighlight={onHighlight} />
              ))}
            </tbody>
          </Table>
          {rows.length > limit && (
            <div className="border-t border-zinc-800/70 px-4 py-2 text-center">
              <Button size="xs" variant="ghost" onClick={() => setLimit((l) => l + PAGE * 2)}>
                Show more
              </Button>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

function TopRow({
  f,
  unit,
  whole,
  maxSelf,
  maxTotal,
  selected,
  onFocus,
  onHighlight,
}: {
  f: TopFunction;
  unit: string;
  whole: number;
  maxSelf: number;
  maxTotal: number;
  selected: boolean;
  onFocus: (name: string) => void;
  onHighlight: (name: string) => void;
}) {
  return (
    <TR onClick={() => onFocus(f.name)} selected={selected}>
      <TD className="max-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <span className="size-2.5 shrink-0 rounded-sm" style={{ background: frameColor(f.name, f.file) }} aria-hidden />
          <div className="min-w-0">
            <button type="button" className="focus-ring block max-w-full cursor-pointer truncate rounded text-left font-mono text-xs text-zinc-100" title={f.name} onClick={() => onFocus(f.name)}>
              {shortName(f.name)}
            </button>
            <div className="truncate font-mono text-[11px] text-zinc-500" title={f.file}>
              {f.file || packageOf(f.name, f.file)}
            </div>
          </div>
        </div>
      </TD>
      <TD className="text-right">
        <div className="tabular text-xs text-zinc-200">
          {formatValue(f.self, unit)} <span className="text-zinc-500">{formatShare(f.self, whole)}</span>
        </div>
        <ShareBar value={f.self} max={maxSelf} tone="amber" className="mt-1" />
      </TD>
      <TD className="hidden text-right sm:table-cell">
        <div className="tabular text-xs text-zinc-200">
          {formatValue(f.total, unit)} <span className="text-zinc-500">{formatShare(f.total, whole)}</span>
        </div>
        <ShareBar value={f.total} max={maxTotal} className="mt-1" />
      </TD>
      <TD>
        <button
          type="button"
          aria-label={`Highlight ${f.name} in the flame graph`}
          title="Highlight in the flame graph"
          className="focus-ring cursor-pointer rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-amber-300"
          onClick={(e) => {
            e.stopPropagation();
            onHighlight(f.name);
          }}
        >
          <Highlighter className="size-3.5" />
        </button>
      </TD>
    </TR>
  );
}

// ---------------------------------------------------------------- endpoints

function EndpointsCard({ sel, endpoint, onSelect }: { sel: ProfileSelector | null; endpoint: string; onSelect: (endpoint: string) => void }) {
  const q = useEndpoints(sel);
  const rows: EndpointSummary[] = q.data?.endpoints ?? [];
  const max = rows.reduce((a, r) => Math.max(a, r.share), 0);
  return (
    <Card className="min-w-0 self-start">
      <CardHeader icon={<RouteIcon />} title="Endpoints" description="Samples by trace endpoint · click to filter" />
      {q.isLoading ? (
        <LoadingState className="py-10" />
      ) : q.error && !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !rows.length ? (
        <p className="px-4 py-8 text-center text-xs leading-relaxed text-zinc-500">
          No samples carry a trace endpoint. Tracers label samples with the request&apos;s endpoint and span when code hotspots are enabled.
        </p>
      ) : (
        <ul className="divide-y divide-zinc-800/50">
          {rows.slice(0, 12).map((r) => (
            <li key={r.endpoint}>
              <button
                type="button"
                onClick={() => onSelect(r.endpoint)}
                className={`focus-ring flex w-full cursor-pointer flex-col gap-1 px-4 py-2 text-left transition-colors ${r.endpoint === endpoint ? 'bg-accent-500/[0.08]' : 'hover:bg-zinc-800/25'}`}
              >
                <span className="flex items-center justify-between gap-3">
                  <span className="truncate font-mono text-xs text-zinc-200" title={r.endpoint}>
                    {r.endpoint}
                  </span>
                  <span className="tabular shrink-0 text-xs text-zinc-400">{formatShare(r.share, 1)}</span>
                </span>
                <ShareBar value={r.share} max={max} tone={r.endpoint === endpoint ? 'accent' : 'zinc'} />
                <span className="tabular text-[11px] text-zinc-500">
                  {formatValue(r.total, q.data!.unit)}
                  {r.requests > 0 && ` · ${pluralize(r.requests, 'request')}`}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {endpoint && (
        <div className="border-t border-zinc-800/70 px-4 py-2">
          <Badge tone="accent">Filtered to {endpoint}</Badge>
        </div>
      )}
    </Card>
  );
}
