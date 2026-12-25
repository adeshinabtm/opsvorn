import { Activity, Microchip, X } from 'lucide-react';
import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import type { GpuDevice, GpuHealth, GpuHeatmapMetric } from '@shared/gpu';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { deviceHref, useGpuDevices, useGpuHeatmap, type DeviceFilters, type DeviceState } from './api';
import { celsius, GPU_DESCRIPTION, GPU_ICON, GpuNav, gpuName, HEALTH_META, HealthBadge, Heatmap, HEATMAP_METRICS, MemBar, money, Placement, UtilBar, watts } from './parts';

const STATES: Array<{ value: '' | DeviceState; label: string }> = [
  { value: '', label: 'All' },
  { value: 'allocated', label: 'Allocated' },
  { value: 'idle', label: 'Idle' },
  { value: 'underused', label: 'Underused' },
  { value: 'free', label: 'Free' },
  { value: 'issues', label: 'Issues' },
  { value: 'stale', label: 'Stale' },
];

const RANGES = [
  { value: '1h', label: '1h' },
  { value: '6h', label: '6h' },
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
];

const SORTS = {
  host: { label: 'Host', fn: (a: GpuDevice, b: GpuDevice) => a.host.localeCompare(b.host) || (a.index ?? 999) - (b.index ?? 999) },
  'util-asc': { label: 'Least utilized', fn: (a: GpuDevice, b: GpuDevice) => (a.state.util ?? 101) - (b.state.util ?? 101) },
  'util-desc': { label: 'Most utilized', fn: (a: GpuDevice, b: GpuDevice) => (b.state.util ?? -1) - (a.state.util ?? -1) },
  memory: { label: 'Memory used', fn: (a: GpuDevice, b: GpuDevice) => memPct(b) - memPct(a) },
  temp: { label: 'Temperature', fn: (a: GpuDevice, b: GpuDevice) => (b.state.temp ?? -1) - (a.state.temp ?? -1) },
  cost: { label: 'Cost', fn: (a: GpuDevice, b: GpuDevice) => (b.hourlyPrice ?? 0) - (a.hourlyPrice ?? 0) },
} as const;
type SortKey = keyof typeof SORTS;

const memPct = (d: GpuDevice) => {
  const total = d.state.memTotalBytes ?? d.memoryTotalBytes;
  return total && d.state.memUsedBytes ? d.state.memUsedBytes / total : 0;
};

const FILTER_KEYS = ['model', 'host', 'namespace', 'team', 'nodePool', 'job'] as const;
type FilterKey = (typeof FILTER_KEYS)[number];
const FILTER_LABELS: Record<FilterKey, string> = { model: 'Model', host: 'Host', namespace: 'Namespace', team: 'Team', nodePool: 'Node pool', job: 'Job' };

function options(devices: GpuDevice[] | undefined, key: FilterKey, current: string): Array<{ value: string; label: string }> {
  const map = new Map<string, string>();
  for (const d of devices ?? []) {
    const v = key === 'model' ? d.model : d[key];
    if (v) map.set(v, key === 'model' ? d.modelLabel : v);
  }
  if (current && !map.has(current) && ![...map.values()].includes(current)) map.set(current, current);
  return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => ({ value, label }));
}

export default function Fleet() {
  useDocumentTitle('GPU fleet');
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const get = (k: string) => params.get(k) ?? '';
  const set = (patch: Record<string, string>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v) next.set(k, v);
          else next.delete(k);
        }
        return next;
      },
      { replace: true },
    );
  const q = useDebounced(get('q'), 250);
  const state = get('state') as DeviceState | '';
  const health = get('health') as GpuHealth | '';
  const metric = (get('metric') || 'util') as GpuHeatmapMetric;
  const range = get('range') || '6h';
  const sort = (get('sort') in SORTS ? get('sort') : 'host') as SortKey;

  const filters: DeviceFilters = useMemo(() => {
    const f: DeviceFilters = { q: q || undefined, state: state || undefined, health: health || undefined };
    for (const k of FILTER_KEYS) {
      const v = params.get(k);
      if (v) f[k] = v;
    }
    return f;
  }, [q, state, health, params]);
  const active = Object.values(filters).some(Boolean);

  const all = useGpuDevices({});
  const list = useGpuDevices(filters);
  const modelKey = filters.model ? (all.data?.devices.find((d) => d.model === filters.model || d.modelLabel === filters.model)?.model ?? filters.model) : undefined;
  const heatmap = useGpuHeatmap({ range, metric, model: modelKey, host: filters.host, namespace: filters.namespace, nodePool: filters.nodePool, job: filters.job, limit: 1000 });

  // The heatmap API filters by placement; the rest (team, state, health, search) is applied to its rows here.
  const heat = useMemo(() => {
    if (!heatmap.data) return null;
    if (!active || !list.data) return heatmap.data;
    const keep = new Set(list.data.devices.map((d) => d.uuid));
    return { ...heatmap.data, rows: heatmap.data.rows.filter((r) => keep.has(r.uuid)) };
  }, [heatmap.data, list.data, active]);

  const devices = useMemo(() => [...(list.data?.devices ?? [])].sort(SORTS[sort].fn), [list.data, sort]);
  const counts = useMemo(() => {
    const ds = all.data?.devices ?? [];
    return { idle: ds.filter((d) => d.idle).length, issues: ds.filter((d) => d.health !== 'ok' || d.openEvents > 0 || d.warnings.length > 0).length };
  }, [all.data]);

  return (
    <>
      <PageHeader icon={GPU_ICON} title="GPU monitoring" description={GPU_DESCRIPTION} />
      <GpuNav />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SearchInput value={get('q')} onChange={(v) => set({ q: v })} placeholder="Search GPU, host, pod, job…" className="sm:w-64" />
        {FILTER_KEYS.map((k) => {
          const opts = options(all.data?.devices, k, get(k));
          if (!opts.length) return null;
          return (
            <Select
              key={k}
              inputSize="sm"
              className="w-36"
              aria-label={FILTER_LABELS[k]}
              value={get(k)}
              onChange={(e) => set({ [k]: e.target.value })}
              placeholder={`${FILTER_LABELS[k]}: any`}
              options={opts}
            />
          );
        })}
        <Select
          inputSize="sm"
          className="w-32"
          aria-label="Health"
          value={health}
          onChange={(e) => set({ health: e.target.value })}
          placeholder="Health: any"
          options={(Object.keys(HEALTH_META) as GpuHealth[]).map((h) => ({ value: h, label: HEALTH_META[h].label }))}
        />
        {active && (
          <Button size="sm" variant="ghost" icon={<X className="size-3.5" />} onClick={() => setParams(new URLSearchParams(), { replace: true })}>
            Clear
          </Button>
        )}
      </div>
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <SegmentedControl<string>
          size="sm"
          value={state}
          onChange={(v) => set({ state: v })}
          options={STATES.map((s) => ({ value: s.value, label: s.label, count: s.value === 'idle' ? counts.idle : s.value === 'issues' ? counts.issues : undefined }))}
        />
      </div>

      <SectionCard
        title="Utilization heatmap"
        description="One row per GPU, grouped by host. Hover a cell for its value; click a row to open the GPU."
        icon={<Activity />}
        className="mb-5"
        actions={
          <>
            <SegmentedControl<GpuHeatmapMetric> size="sm" value={metric} onChange={(v) => set({ metric: v === 'util' ? '' : v })} options={HEATMAP_METRICS} />
            <SegmentedControl<string> size="sm" value={range} onChange={(v) => set({ range: v === '6h' ? '' : v })} options={RANGES} />
          </>
        }
      >
        {heatmap.isLoading ? <LoadingState /> : heatmap.error ? <ErrorState error={heatmap.error} /> : heat ? <Heatmap map={heat} rowHeight={12} /> : null}
      </SectionCard>

      <SectionCard
        title={`GPUs${list.data ? ` (${list.data.total})` : ''}`}
        icon={<Microchip />}
        bodyClassName=""
        actions={
          <Select
            inputSize="sm"
            className="w-40"
            aria-label="Sort"
            value={sort}
            onChange={(e) => set({ sort: e.target.value === 'host' ? '' : e.target.value })}
            options={Object.entries(SORTS).map(([value, s]) => ({ value, label: `Sort: ${s.label}` }))}
          />
        }
      >
        {list.isLoading ? (
          <LoadingState />
        ) : list.error ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : !devices.length ? (
          <EmptyState compact icon={<Microchip />} title={active ? 'No GPUs match these filters' : 'No GPUs yet'} description={active ? undefined : 'Connect DCGM or nvidia-smi under Settings.'} />
        ) : (
          <Table>
            <THead>
              <TH>GPU</TH>
              <TH>Health</TH>
              <TH>Utilization</TH>
              <TH priority={3}>SM active</TH>
              <TH>Memory</TH>
              <TH className="text-right">Temp · power</TH>
              <TH>Pod · team</TH>
              <TH className="text-right">Cost/h</TH>
            </THead>
            <tbody>
              {devices.map((d) => (
                <TR key={d.uuid} onClick={() => navigate(deviceHref(d.uuid))}>
                  <TD className="whitespace-nowrap">
                    <div className="text-zinc-100">{d.host}</div>
                    <div className="text-xs text-zinc-500">
                      {gpuName(d)} · {d.modelLabel}
                    </div>
                  </TD>
                  <TD>
                    <HealthCell d={d} />
                  </TD>
                  <TD className="whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <UtilBar value={d.state.util} idleBelow={d.allocated ? 10 : undefined} />
                      {d.idle && <Badge tone="amber">Idle</Badge>}
                    </div>
                  </TD>
                  <TD priority={3} className="whitespace-nowrap">
                    <UtilBar value={d.state.smActive} />
                  </TD>
                  <TD className="whitespace-nowrap">
                    <MemBar used={d.state.memUsedBytes} total={d.state.memTotalBytes ?? d.memoryTotalBytes} />
                  </TD>
                  <TD className="tabular text-right whitespace-nowrap">
                    <div className={(d.state.temp ?? 0) >= 85 ? 'font-medium text-rose-300' : 'text-zinc-300'}>{celsius(d.state.temp)}</div>
                    <div className="text-xs text-zinc-500">
                      {watts(d.state.powerW)}
                      {d.state.powerLimitW ? ` / ${Math.round(d.state.powerLimitW)}` : null}
                    </div>
                  </TD>
                  {/* Takes the width the other columns leave and truncates. */}
                  <TD className="max-w-48 xl:w-full xl:max-w-0">
                    <div className="truncate">
                      <Placement d={d} />
                    </div>
                    {(d.team || d.job) && (
                      <div className="truncate text-xs text-zinc-500" title={[d.team, d.job].filter(Boolean).join(' · ')}>
                        {d.team ?? 'No team'}
                        {d.job && ` · ${d.job}`}
                      </div>
                    )}
                  </TD>
                  <TD className="tabular text-right whitespace-nowrap text-zinc-300">{money(d.hourlyPrice)}</TD>
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </SectionCard>
    </>
  );
}

function HealthCell({ d }: { d: GpuDevice }) {
  const notes = [d.openEvents ? `${d.openEvents} event${d.openEvents === 1 ? '' : 's'}` : '', d.warnings[0] ?? ''].filter(Boolean).join(' · ');
  return (
    <div className="flex flex-col items-start gap-1">
      <HealthBadge health={d.health} stale={d.stale} />
      {notes && (
        <span className="block max-w-44 truncate text-[11px] text-zinc-500" title={d.warnings.join('\n') || undefined}>
          {notes}
        </span>
      )}
      {d.stale && (
        <span className="text-[11px] whitespace-nowrap text-zinc-500">
          Last seen <RelativeTime value={d.lastSeenAt} />
        </span>
      )}
    </div>
  );
}
