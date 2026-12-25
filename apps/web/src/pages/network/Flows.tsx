import { clsx } from 'clsx';
import { ArrowRight, ArrowRightLeft, Copy, Funnel, Gauge, Router, Search, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { FLOW_GROUP_LABELS, type FlowDirection, type FlowFacets, type FlowGroupBy, type FlowIpDetail, type FlowMetric, type FlowTopRow } from '@shared/network';
import { copyText, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Input, SearchInput, SegmentedControl, Select, type SelectOption } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { formatBytes, formatCompact, countOf } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useFlowFacets, useFlowIp, useFlowSeries, useFlowTop, type FlowFilterParams } from './api';
import {
  devicePath,
  EndpointCell,
  ENDPOINT_KIND_LABELS,
  FLOW_FILTER_KEYS,
  FLOW_METRIC_LABELS,
  formatBps,
  formatShare,
  Label,
  metricFormatter,
  NetworkNav,
  seriesColor,
  ShareBar,
} from './parts';

const GROUPS = Object.keys(FLOW_GROUP_LABELS) as FlowGroupBy[];
const METRICS = Object.keys(FLOW_METRIC_LABELS) as FlowMetric[];
const NO_SERVICE = '(no service)';

export const DIRECTION_LABELS: Record<FlowDirection, { label: string; hint: string }> = {
  internal: { label: 'Internal', hint: 'Between private addresses (east-west)' },
  inbound: { label: 'Inbound', hint: 'From the internet to private addresses' },
  outbound: { label: 'Outbound', hint: 'From private addresses to the internet' },
  external: { label: 'External', hint: 'Between public addresses (transit)' },
};

function readFilters(params: URLSearchParams): FlowFilterParams {
  const out: FlowFilterParams = {};
  for (const k of FLOW_FILTER_KEYS) {
    const v = params.get(k);
    if (v) (out as Record<string, string>)[k] = v;
  }
  if (out.direction && !(out.direction in DIRECTION_LABELS)) delete out.direction;
  return out;
}

export default function Flows() {
  useDocumentTitle('Network flows');
  const range = useTimeRange('1h');
  const [params, setParams] = useSearchParams();
  const by = params.get('by');
  const groupBy: FlowGroupBy = by && by in FLOW_GROUP_LABELS ? (by as FlowGroupBy) : 'src';
  const m = params.get('metric');
  const metric: FlowMetric = m && m in FLOW_METRIC_LABELS ? (m as FlowMetric) : 'bps';
  const filterKey = FLOW_FILTER_KEYS.map((k) => params.get(k) ?? '').join('\u0000');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const filters = useMemo(() => readFilters(params), [filterKey]);
  const inspect = params.get('inspect');

  const update = (fn: (p: URLSearchParams) => void, replace = true) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        fn(next);
        return next;
      },
      { replace },
    );
  const setFilter = (patch: Partial<Record<keyof FlowFilterParams, string | undefined>>, nextGroup?: FlowGroupBy) =>
    update((p) => {
      for (const [k, v] of Object.entries(patch)) {
        if (v) p.set(k, v);
        else p.delete(k);
      }
      if (nextGroup) p.set('by', nextGroup);
    }, false);
  const setInspect = (ip: string | null) =>
    update((p) => {
      if (ip) p.set('inspect', ip);
      else p.delete('inspect');
    }, !ip);

  const top = useFlowTop(range, groupBy, filters, 100);
  const series = useFlowSeries(range, groupBy, metric, filters, 8);
  const facets = useFlowFacets(range);

  const drill = (row: FlowTopRow): (() => void) | null => {
    if (row.key === 'other' || row.key === '__other__' || row.port === -1) return null;
    switch (groupBy) {
      case 'src':
        return row.src && row.src.ip !== 'other' ? () => setInspect(row.src!.ip) : null;
      case 'dst':
        return row.dst && row.dst.ip !== 'other' ? () => setInspect(row.dst!.ip) : null;
      case 'conversation':
        return row.src && row.src.ip !== 'other' ? () => setInspect(row.src!.ip) : null;
      case 'port':
        return () => setFilter({ port: String(row.port), protocol: String(row.protocol) }, 'conversation');
      case 'protocol':
        return row.protocol !== undefined && row.protocol >= 0 ? () => setFilter({ protocol: String(row.protocol) }, 'port') : null;
      case 'exporter':
        return () => setFilter({ exporter: row.key }, 'conversation');
      case 'src_service':
        return row.key ? () => setFilter({ service: row.key }, 'dst_service') : null;
      case 'dst_service':
        return row.key ? () => setFilter({ service: row.key }, 'src_service') : null;
      case 'service_pair': {
        const [a] = row.key.split('|');
        return a ? () => setFilter({ service: a }, 'conversation') : null;
      }
      case 'direction':
        return () => setFilter({ direction: row.key }, 'conversation');
    }
  };

  const fmt = metricFormatter(metric);
  const chartSeries = (series.data?.series ?? []).map((s, i) => ({ key: s.key, label: s.label, points: s.points, color: seriesColor(s.key, i) }));
  const total = top.data?.total;

  return (
    <>
      <PageHeader
        icon={<ArrowRightLeft />}
        title="Flows"
        description="Who talks to whom, on which ports, through which exporters. Group, filter and drill into any address."
        actions={<TimeRangePicker value={range} />}
      />
      <NetworkNav />
      <div className="space-y-4">
        <FilterBar filters={filters} facets={facets.data} onChange={setFilter} />

        <SectionCard
          title={
            <span className="flex flex-wrap items-center gap-2">
              <span>{FLOW_METRIC_LABELS[metric]}</span>
              <span className="font-normal text-zinc-500">by {FLOW_GROUP_LABELS[groupBy].toLowerCase()}</span>
            </span>
          }
          icon={<Gauge />}
          bodyClassName="px-2 pt-2 pb-1"
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Select
                inputSize="sm"
                aria-label="Group by"
                value={groupBy}
                onChange={(e) => update((p) => p.set('by', e.target.value), false)}
                options={GROUPS.map((g) => ({ value: g, label: `Group by ${FLOW_GROUP_LABELS[g].toLowerCase()}` }))}
                className="w-52"
              />
              <Select
                inputSize="sm"
                aria-label="Metric"
                value={metric}
                onChange={(e) => update((p) => (e.target.value === 'bps' ? p.delete('metric') : p.set('metric', e.target.value)))}
                options={METRICS.map((x) => ({ value: x, label: FLOW_METRIC_LABELS[x] }))}
                className="w-44"
              />
            </div>
          }
        >
          {series.error ? (
            <ErrorState error={series.error} onRetry={() => void series.refetch()} />
          ) : (
            <TimeseriesChart
              series={chartSeries}
              type="area"
              stacked
              height={260}
              from={range.from}
              to={range.to}
              format={fmt}
              onZoom={range.setAbsolute}
              loading={series.isLoading}
              legend="always"
              emptyLabel="No flows match in this time range"
            />
          )}
        </SectionCard>

        <SectionCard
          title={FLOW_GROUP_LABELS[groupBy]}
          description={
            total ? (
              <span className="tabular">
                {formatBytes(total.bytes)} · {countOf(total.packets, 'packet')} · {countOf(total.flows, 'flow')} · {formatBps(total.bps)} average
              </span>
            ) : undefined
          }
          bodyClassName="p-0"
          actions={top.data && <ResolutionBadge resolution={top.data.resolution} />}
        >
          {top.error ? (
            <ErrorState error={top.error} onRetry={() => void top.refetch()} />
          ) : !top.data ? (
            <LoadingState />
          ) : top.data.rows.length === 0 ? (
            <EmptyState
              compact
              icon={<Search />}
              title="No flows match"
              description={Object.keys(filters).length ? 'Try removing a filter or widening the time range.' : 'No flow records in this time range.'}
            />
          ) : (
            <TopTable groupBy={groupBy} rows={top.data.rows} drill={drill} onInspect={setInspect} />
          )}
        </SectionCard>
      </div>

      <IpDrawer
        ip={inspect}
        range={range}
        onClose={() => setInspect(null)}
        onInspect={setInspect}
        onFilter={(ip) => {
          update((p) => {
            p.delete('inspect');
            p.set('ip', ip);
          }, false);
        }}
      />
    </>
  );
}

function ResolutionBadge({ resolution }: { resolution: 'minute' | 'hour' | 'mixed' }) {
  const label = resolution === 'minute' ? '1-minute rows' : resolution === 'hour' ? 'Hourly rollups' : 'Hourly + 1-minute rows';
  return (
    <Badge tone="slate" title="Which flow tables answered this query">
      {label}
    </Badge>
  );
}

// ---------------------------------------------------------------- filters

function FilterBar({
  filters,
  facets,
  onChange,
}: {
  filters: FlowFilterParams;
  facets: FlowFacets | undefined;
  onChange: (patch: Partial<Record<keyof FlowFilterParams, string | undefined>>) => void;
}) {
  const [q, setQ] = useState(filters.q ?? '');
  const debounced = useDebounced(q, 350);
  useEffect(() => {
    if ((filters.q ?? '') !== debounced) onChange({ q: debounced || undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);
  useEffect(() => {
    if (!filters.q) setQ('');
  }, [filters.q]);
  const [addr, setAddr] = useState('');

  const withCurrent = (opts: SelectOption[], current: string | undefined, label?: string): SelectOption[] =>
    current && !opts.some((o) => o.value === current) ? [{ value: current, label: label ?? current }, ...opts] : opts;
  const protocolOpts = withCurrent((facets?.protocols ?? []).map((p) => ({ value: String(p.protocol), label: p.label })), filters.protocol);
  const portOpts = withCurrent(
    dedupe((facets?.ports ?? []).map((p) => ({ value: String(p.port), label: p.label }))),
    filters.port,
  );
  const exporterOpts = withCurrent((facets?.exporters ?? []).map((e) => ({ value: e.ip, label: e.name ? `${e.name} (${e.ip})` : e.ip })), filters.exporter);
  const serviceOpts = withCurrent((facets?.services ?? []).map((s) => ({ value: s, label: s })), filters.service);

  const chips: { key: keyof FlowFilterParams; label: ReactNode }[] = [];
  if (filters.ip) chips.push({ key: 'ip', label: <ChipText k="Address" v={filters.ip} mono /> });
  if (filters.srcIp) chips.push({ key: 'srcIp', label: <ChipText k="Source" v={filters.srcIp} mono /> });
  if (filters.dstIp) chips.push({ key: 'dstIp', label: <ChipText k="Destination" v={filters.dstIp} mono /> });
  const active = FLOW_FILTER_KEYS.some((k) => filters[k]);

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <SearchInput value={q} onChange={setQ} placeholder="Search names, addresses, services…" className="w-full sm:w-72" />
        <SegmentedControl
          size="sm"
          value={filters.direction ?? ''}
          onChange={(v) => onChange({ direction: v || undefined })}
          options={[
            { value: '', label: 'All traffic' },
            ...(Object.keys(DIRECTION_LABELS) as FlowDirection[]).map((d) => ({ value: d, label: DIRECTION_LABELS[d].label })),
          ]}
        />
        <form
          className="flex items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            const v = addr.trim();
            if (v) onChange({ ip: v });
            setAddr('');
          }}
        >
          <Input inputSize="sm" mono value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="Filter by address" aria-label="Filter by address" className="w-40" />
        </form>
        {active && (
          <Button
            size="xs"
            variant="ghost"
            icon={<X />}
            onClick={() => {
              setQ('');
              onChange(Object.fromEntries(FLOW_FILTER_KEYS.map((k) => [k, undefined])));
            }}
          >
            Clear filters
          </Button>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <FacetSelect label="Protocol" value={filters.protocol} options={protocolOpts} onChange={(v) => onChange({ protocol: v })} />
        <FacetSelect label="Port" value={filters.port} options={portOpts} onChange={(v) => onChange({ port: v })} />
        <FacetSelect label="Exporter" value={filters.exporter} options={exporterOpts} onChange={(v) => onChange({ exporter: v })} />
        <FacetSelect label="Service" value={filters.service} options={serviceOpts} onChange={(v) => onChange({ service: v })} />
        {chips.map((c) => (
          <span key={c.key} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-accent-500/30 bg-accent-500/10 pr-1 pl-2 text-xs text-accent-100">
            <Funnel className="size-3 text-accent-300" />
            {c.label}
            <button
              type="button"
              aria-label="Remove filter"
              className="flex size-5 cursor-pointer items-center justify-center rounded text-accent-300 hover:bg-accent-500/20 hover:text-accent-100"
              onClick={() => onChange({ [c.key]: undefined })}
            >
              <X className="size-3" />
            </button>
          </span>
        ))}
      </div>
    </div>
  );
}

function dedupe(opts: SelectOption[]): SelectOption[] {
  const seen = new Set<string>();
  return opts.filter((o) => (seen.has(o.value) ? false : (seen.add(o.value), true)));
}

function ChipText({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <span>
      <span className="text-accent-300/80">{k}:</span> <span className={clsx(mono && 'font-mono')}>{v}</span>
    </span>
  );
}

function FacetSelect({ label, value, options, onChange }: { label: string; value: string | undefined; options: SelectOption[]; onChange: (v: string | undefined) => void }) {
  return (
    <Select
      inputSize="sm"
      aria-label={label}
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || undefined)}
      placeholder={`Any ${label.toLowerCase()}`}
      options={options}
      className={clsx('w-44', value && '[&_select]:border-accent-500/40 [&_select]:text-accent-100')}
    />
  );
}

// ---------------------------------------------------------------- table

function TopTable({
  groupBy,
  rows,
  drill,
  onInspect,
}: {
  groupBy: FlowGroupBy;
  rows: FlowTopRow[];
  drill: (r: FlowTopRow) => (() => void) | null;
  onInspect: (ip: string) => void;
}) {
  const max = Math.max(...rows.map((r) => r.bytes), 1);
  const conv = groupBy === 'conversation';
  const inspectable = (ref: FlowTopRow['src']) => (ref && ref.ip !== 'other' ? () => onInspect(ref.ip) : undefined);
  return (
    <Table>
      <THead>
        {conv ? (
          <>
            <TH>Source</TH>
            <TH className="w-6" />
            <TH>Destination</TH>
            <TH>Port</TH>
          </>
        ) : (
          <TH>{FLOW_GROUP_LABELS[groupBy]}</TH>
        )}
        <TH className="text-right">Average rate</TH>
        <TH className="text-right">Bytes</TH>
        <TH priority={3} className="text-right">Packets</TH>
        <TH priority={3} className="text-right">Flows</TH>
        <TH className="w-48">Share</TH>
      </THead>
      <tbody>
        {rows.map((r) => {
          const onClick = drill(r);
          return (
            <TR key={r.key} onClick={onClick ?? undefined} className={clsx(!onClick && 'cursor-default')}>
              {conv ? (
                r.src?.ip === 'other' ? (
                  <TD colSpan={4} className="text-zinc-400 italic">
                    Other conversations (beyond the per-minute top list)
                  </TD>
                ) : (
                  <>
                    <TD className="max-w-[16rem]">{r.src && <EndpointCell endpoint={r.src} onClick={inspectable(r.src)} />}</TD>
                    <TD className="px-0 text-zinc-600">
                      <ArrowRight className="size-3.5" />
                    </TD>
                    <TD className="max-w-[16rem]">{r.dst && <EndpointCell endpoint={r.dst} onClick={inspectable(r.dst)} />}</TD>
                    <TD className="font-mono text-xs whitespace-nowrap text-zinc-300">{portText(r.port, r.protocol, r.label)}</TD>
                  </>
                )
              ) : (
                <TD className="max-w-[28rem]">
                  <GroupCell groupBy={groupBy} row={r} onInspect={onInspect} />
                </TD>
              )}
              <TD className="tabular text-right whitespace-nowrap text-zinc-100">{formatBps(r.bps)}</TD>
              <TD className="tabular text-right whitespace-nowrap text-zinc-300">{formatBytes(r.bytes)}</TD>
              <TD priority={3} className="tabular text-right whitespace-nowrap text-zinc-400">{formatCompact(r.packets)}</TD>
              <TD priority={3} className="tabular text-right whitespace-nowrap text-zinc-400">{formatCompact(r.flows)}</TD>
              <TD>
                <div className="flex items-center gap-2">
                  <ShareBar value={r.bytes / max} />
                  <span className="tabular w-11 shrink-0 text-right text-xs text-zinc-400">{formatShare(r.share)}</span>
                </div>
              </TD>
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}

function portText(port: number | undefined, protocol: number | undefined, label: string): string {
  const i = label.lastIndexOf(' · ');
  return i >= 0 ? label.slice(i + 3) : `${port ?? ''}/${protocol ?? ''}`;
}

function GroupCell({ groupBy, row, onInspect }: { groupBy: FlowGroupBy; row: FlowTopRow; onInspect: (ip: string) => void }) {
  switch (groupBy) {
    case 'src':
    case 'dst': {
      const ref = groupBy === 'src' ? row.src : row.dst;
      if (!ref) return <span>{row.label}</span>;
      if (ref.ip === 'other') return <span className="text-zinc-400 italic">Other addresses</span>;
      return <EndpointCell endpoint={ref} onClick={() => onInspect(ref.ip)} />;
    }
    case 'port':
    case 'protocol':
      return <span className={clsx('font-mono text-xs', row.label === 'Other' ? 'text-zinc-400 italic' : 'text-zinc-100')}>{row.label}</span>;
    case 'exporter':
      return (
        <span className="flex min-w-0 items-center gap-2">
          <Router className="size-3.5 shrink-0 text-zinc-500" />
          <span className="truncate text-zinc-100">{row.label}</span>
          {row.label !== row.key && <span className="truncate font-mono text-[11px] text-zinc-500">{row.key}</span>}
        </span>
      );
    case 'src_service':
    case 'dst_service':
      return row.label === NO_SERVICE ? <span className="text-zinc-500 italic">No service label</span> : <Badge tone="violet">{row.label}</Badge>;
    case 'service_pair': {
      const [a, b] = row.label.split(' → ');
      const cell = (s: string | undefined) => (s === NO_SERVICE || !s ? <span className="text-zinc-500 italic">unlabelled</span> : <Badge tone="violet">{s}</Badge>);
      return (
        <span className="flex min-w-0 items-center gap-2">
          {cell(a)}
          <ArrowRight className="size-3.5 shrink-0 text-zinc-600" />
          {cell(b)}
        </span>
      );
    }
    case 'direction': {
      const meta = DIRECTION_LABELS[row.key as FlowDirection];
      return meta ? (
        <span>
          <span className="text-zinc-100">{meta.label}</span>
          <span className="ml-2 text-xs text-zinc-500">{meta.hint}</span>
        </span>
      ) : (
        <span>{row.label}</span>
      );
    }
    default:
      return <span>{row.label}</span>;
  }
}

// ---------------------------------------------------------------- address drawer

function IpDrawer({
  ip,
  range,
  onClose,
  onInspect,
  onFilter,
}: {
  ip: string | null;
  range: TimeRangeState;
  onClose: () => void;
  onInspect: (ip: string) => void;
  onFilter: (ip: string) => void;
}) {
  const detail = useFlowIp(ip, range);
  const d = detail.data && detail.data.endpoint.ip === ip ? detail.data : undefined;
  return (
    <Drawer
      open={Boolean(ip)}
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          <span className="truncate">{d?.endpoint.name ?? ip}</span>
          {d?.endpoint.service && <Badge tone="violet">{d.endpoint.service}</Badge>}
        </span>
      }
      description={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-mono">{ip}</span>
          {d && (
            <>
              <span className="text-zinc-600">·</span>
              <span>{d.endpoint.kind ? ENDPOINT_KIND_LABELS[d.endpoint.kind] : d.endpoint.private ? 'Private address' : 'Public address'}</span>
              {d.endpoint.hostname && d.endpoint.hostname !== d.endpoint.name && (
                <>
                  <span className="text-zinc-600">·</span>
                  <span className="font-mono">{d.endpoint.hostname}</span>
                </>
              )}
            </>
          )}
        </span>
      }
      footer={
        ip && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button size="sm" variant="ghost" icon={<Copy />} onClick={() => void copyText(ip)}>
              Copy address
            </Button>
            {d?.endpoint.device && (
              <ButtonLink size="sm" to={devicePath(d.endpoint.device.id)} icon={<Router />}>
                Open device
              </ButtonLink>
            )}
            <Button size="sm" variant="primary" icon={<Funnel />} onClick={() => onFilter(ip)}>
              Filter flows to this address
            </Button>
          </div>
        )
      }
    >
      {detail.error ? (
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      ) : !d ? (
        <LoadingState />
      ) : (
        <IpDetailBody d={d} range={range} onInspect={onInspect} />
      )}
    </Drawer>
  );
}

function IpDetailBody({ d, range, onInspect }: { d: FlowIpDetail; range: TimeRangeState; onInspect: (ip: string) => void }) {
  const total = d.sent.bytes + d.received.bytes;
  const maxPort = Math.max(...d.ports.map((p) => p.bytes), 1);
  if (total === 0)
    return <EmptyState compact icon={<ArrowRightLeft />} title="No flows in this time range" description="This address did not send or receive any recorded traffic." />;
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3">
        <TotalsCard label="Sent" bytes={d.sent.bytes} bps={d.sent.bps} packets={d.sent.packets} flows={d.sent.flows} color="#818cf8" />
        <TotalsCard label="Received" bytes={d.received.bytes} bps={d.received.bps} packets={d.received.packets} flows={d.received.flows} color="#34d399" />
      </div>
      <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-1 pt-2">
        <TimeseriesChart
          series={[
            { key: 'sent', label: 'Sent', points: d.series.sent, color: '#818cf8' },
            { key: 'received', label: 'Received', points: d.series.received, color: '#34d399' },
          ]}
          type="area"
          height={170}
          from={range.from}
          to={range.to}
          format={formatBps}
          legend="always"
        />
      </div>

      <div>
        <Label className="mb-2">Top peers</Label>
        <div className="overflow-hidden rounded-lg border border-zinc-800">
          <Table>
            <THead>
              <TH>Peer</TH>
              <TH className="text-right">Sent to</TH>
              <TH className="text-right">Received from</TH>
              <TH>Ports</TH>
            </THead>
            <tbody>
              {d.peers.slice(0, 25).map((p) => (
                <TR key={p.ip} onClick={() => onInspect(p.ip)}>
                  <TD className="max-w-[15rem]">
                    <EndpointCell endpoint={p} />
                  </TD>
                  <TD className="tabular text-right text-zinc-300">{p.sent ? formatBytes(p.sent) : '—'}</TD>
                  <TD className="tabular text-right text-zinc-300">{p.received ? formatBytes(p.received) : '—'}</TD>
                  <TD className="max-w-[10rem] truncate font-mono text-[11px] text-zinc-500" title={p.ports.join(', ')}>
                    {p.ports.slice(0, 5).join(', ')}
                    {p.ports.length > 5 ? ' …' : ''}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </div>
      </div>

      <div>
        <Label className="mb-2">Ports</Label>
        <ul className="space-y-2">
          {d.ports.slice(0, 12).map((p) => (
            <li key={`${p.protocol}/${p.port}`} className="grid grid-cols-[10rem_1fr_5rem] items-center gap-3">
              <span className="truncate font-mono text-xs text-zinc-200">{p.label}</span>
              <ShareBar value={p.bytes / maxPort} />
              <span className="tabular text-right text-xs text-zinc-400">{formatBytes(p.bytes)}</span>
            </li>
          ))}
        </ul>
      </div>
      {!d.endpoint.name && (
        <p className="text-[11px] text-zinc-500">
          Name this address or its subnet in{' '}
          <Link to="/network/settings#labels" className="text-accent-300 hover:text-accent-200">
            Settings → Endpoint labels
          </Link>{' '}
          to group it with a service.
        </p>
      )}
    </div>
  );
}

function TotalsCard({ label, bytes, bps, packets, flows, color }: { label: string; bytes: number; bps: number; packets: number; flows: number; color: string }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2.5">
      <div className="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
        <span className="size-2 rounded-full" style={{ background: color }} />
        {label}
      </div>
      <div className="tabular mt-1 text-lg font-semibold text-zinc-50">{formatBytes(bytes)}</div>
      <div className="tabular text-[11px] text-zinc-500">
        {formatBps(bps)} avg · {countOf(packets, 'packet')} · {countOf(flows, 'flow')}
      </div>
    </div>
  );
}
