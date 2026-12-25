// Hourly usage of one container against its request and limit over the analysis window, with the
// recommended values and OOM, restart, throttling and change markers.
import { Activity } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Area, AreaChart, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { ContainerProfile, UsageMarker, WorkloadDetail } from '@shared/optimization';
import { AXIS_PROPS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, SectionCard } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { inkColor, lineColor } from '../../lib/colors';
import { formatDateTime, pluralize } from '../../lib/format';
import { showResource } from './parts';

type Resource = 'cpu' | 'memory';

const COLORS = { avg: '#818cf8', max: 'var(--color-indigo-200)', request: lineColor('#fbbf24'), limit: lineColor('#f472b6'), recommended: lineColor('#34d399') };
const RECOMMENDED_INK = inkColor('#34d399');

const MARKERS: Record<UsageMarker['kind'], { color: string; label: string }> = {
  oom: { color: '#f43f5e', label: 'OOM kill' },
  restart: { color: '#fb923c', label: 'Restart' },
  throttle: { color: '#fbbf24', label: 'Throttling' },
  change: { color: '#a78bfa', label: 'Spec change' },
};

const dayTick = (v: number) => new Date(v).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const timeTitle = (label: string | number | undefined) => formatDateTime(Number(label), { second: undefined });

/** The request and limit in force at time t (specs are sorted by time). */
function specAt(specs: ContainerProfile['specs'], t: number) {
  let current = specs[0];
  for (const s of specs) {
    if (s.at > t) break;
    current = s;
  }
  return current;
}

/** Opens on memory when memory drives the recommendation: OOM kills, or a bigger relative memory change. */
function initialResource({ recommendation, profile }: WorkloadDetail): Resource {
  if (profile.markers.some((m) => m.kind === 'oom')) return 'memory';
  const shift = (kind: Resource) => {
    let now = 0;
    let next = 0;
    for (const c of recommendation.containers) {
      now += c.current.requests[kind] ?? 0;
      next += c.recommended.requests[kind] ?? 0;
    }
    return now > 0 && next > 0 ? Math.abs(Math.log(next / now)) : 0;
  };
  return shift('memory') > shift('cpu') ? 'memory' : 'cpu';
}

/** Percent ticks with enough decimals for small throttling shares ("0.4%" rather than "0%"). */
function percentTick(max: number) {
  const digits = max < 1 ? 2 : max < 10 ? 1 : 0;
  return (v: number) => `${Number(v.toFixed(digits))}%`;
}

export function UsageChart({ detail }: { detail: WorkloadDetail }) {
  const { recommendation: rec, profile } = detail;
  const names = profile.containers.map((c) => c.name);
  const [picked, setPicked] = useState(names[0] ?? '');
  const [resource, setResource] = useState<Resource>(() => initialResource(detail));
  const container = names.includes(picked) ? picked : (names[0] ?? '');
  const prof = profile.containers.find((c) => c.name === container);
  const target = rec.containers.find((c) => c.name === container);

  const rows = useMemo(() => {
    if (!prof) return [];
    const specs = [...prof.specs].sort((a, b) => a.at - b.at);
    return prof[resource].map(([t, avg, max]) => {
      const s = specs.length ? specAt(specs, t) : undefined;
      return { t, avg, max, request: s?.requests[resource] ?? null, limit: s?.limits[resource] ?? null };
    });
  }, [prof, resource]);

  const markers = profile.markers.filter(
    (m) => (m.container === null || m.container === container) && (resource === 'memory' ? m.kind !== 'throttle' : m.kind !== 'oom'),
  );
  const throttling = resource === 'cpu' && prof?.throttling.some(([, v]) => (v ?? 0) > 0) ? prof.throttling.map(([t, v]) => ({ t, share: v === null ? null : v * 100 })) : null;
  const recRequest = target?.recommended.requests[resource] ?? null;
  const recLimit = target?.recommended.limits[resource] ?? null;
  const fmt = (v: number) => showResource(resource, v);
  const counts = markers.reduce<Record<string, number>>((acc, m) => ({ ...acc, [m.kind]: (acc[m.kind] ?? 0) + 1 }), {});

  return (
    <SectionCard
      title="Usage"
      description={`Hourly average and peak per container over ${pluralize(rec.windowDays, 'day')}, against the request and limit in force`}
      icon={<Activity />}
      actions={
        <>
          {names.length > 1 && (
            <Select inputSize="sm" className="w-36" value={container} onChange={(e) => setPicked(e.target.value)} options={names.map((n) => ({ value: n, label: n }))} />
          )}
          <SegmentedControl<Resource>
            size="sm"
            value={resource}
            onChange={setResource}
            options={[
              { value: 'cpu', label: 'CPU' },
              { value: 'memory', label: 'Memory' },
            ]}
          />
        </>
      }
    >
      {rows.length < 2 ? (
        <EmptyState compact title="No usage data" description="Container metrics for this workload have not arrived yet." />
      ) : (
        <>
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={rows} margin={{ top: 8, right: 8, left: 4, bottom: 0 }}>
                <defs>
                  <linearGradient id="opt-usage" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={COLORS.avg} stopOpacity={0.35} />
                    <stop offset="100%" stopColor={COLORS.avg} stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid {...GRID_PROPS} />
                <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={dayTick} minTickGap={40} {...AXIS_PROPS} />
                <YAxis {...AXIS_PROPS} width={64} tickFormatter={fmt} />
                <Tooltip content={(p) => <ChartTooltip props={p} format={(v) => fmt(v)} title={timeTitle} />} />
                <Area type="monotone" dataKey="avg" name="Average" stroke={COLORS.avg} strokeWidth={1.5} fill="url(#opt-usage)" isAnimationActive={false} connectNulls />
                <Line type="monotone" dataKey="max" name="Peak" stroke={COLORS.max} strokeWidth={1} strokeOpacity={0.7} dot={false} isAnimationActive={false} connectNulls />
                <Line type="stepAfter" dataKey="request" name="Request" stroke={COLORS.request} strokeWidth={1.75} dot={false} isAnimationActive={false} />
                <Line type="stepAfter" dataKey="limit" name="Limit" stroke={COLORS.limit} strokeWidth={1.25} strokeDasharray="5 3" dot={false} isAnimationActive={false} />
                {recRequest !== null && (
                  <ReferenceLine
                    y={recRequest}
                    stroke={COLORS.recommended}
                    strokeDasharray="6 4"
                    ifOverflow="extendDomain"
                    label={{ value: `recommended request ${fmt(recRequest)}`, position: 'insideBottomRight', fill: RECOMMENDED_INK, fontSize: 10 }}
                  />
                )}
                {recLimit !== null && (
                  <ReferenceLine
                    y={recLimit}
                    stroke={COLORS.recommended}
                    strokeOpacity={0.55}
                    strokeDasharray="2 4"
                    ifOverflow="extendDomain"
                    label={{ value: `recommended limit ${fmt(recLimit)}`, position: 'insideTopRight', fill: RECOMMENDED_INK, fontSize: 10 }}
                  />
                )}
                {markers.map((m, i) => (
                  <ReferenceLine
                    key={`${m.kind}-${m.at}-${i}`}
                    x={m.at}
                    stroke={lineColor(MARKERS[m.kind].color)}
                    strokeOpacity={0.8}
                    strokeDasharray="2 3"
                    ifOverflow="discard"
                    label={m.kind === 'oom' || m.kind === 'change' ? { value: m.kind === 'oom' ? 'OOM' : 'change', position: 'insideTopLeft', fill: inkColor(MARKERS[m.kind].color), fontSize: 10 } : undefined}
                  />
                ))}
              </ComposedChart>
            </ResponsiveContainer>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-400">
            <Swatch color={COLORS.avg} label="Average" />
            <Swatch color={COLORS.max} label="Peak" />
            <Swatch color={COLORS.request} label="Request" />
            <Swatch color={COLORS.limit} label="Limit" dashed />
            {(recRequest !== null || recLimit !== null) && <Swatch color={COLORS.recommended} label="Recommended" dashed />}
            {Object.entries(counts).map(([kind, n]) => (
              <Swatch key={kind} color={MARKERS[kind as UsageMarker['kind']].color} label={`${MARKERS[kind as UsageMarker['kind']].label} ×${n}`} marker />
            ))}
          </div>
          {throttling && (
            <div className="mt-4">
              <div className="mb-1 text-[11px] font-medium text-zinc-400">CPU throttling (share of CFS periods throttled)</div>
              <div className="h-20">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={throttling} margin={{ top: 4, right: 8, left: 4, bottom: 0 }}>
                    <CartesianGrid {...GRID_PROPS} />
                    <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} hide />
                    <YAxis {...AXIS_PROPS} width={64} tickFormatter={percentTick(Math.max(0, ...throttling.map((r) => r.share ?? 0)))} />
                    <Tooltip content={(p) => <ChartTooltip props={p} format={(v) => `${v.toFixed(1)}%`} title={timeTitle} />} />
                    <Area type="monotone" dataKey="share" name="Throttled" stroke={lineColor('#fbbf24')} fill="#fbbf24" fillOpacity={0.18} strokeWidth={1.25} isAnimationActive={false} connectNulls />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}
        </>
      )}
    </SectionCard>
  );
}

function Swatch({ color, label, dashed, marker }: { color: string; label: string; dashed?: boolean; marker?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {marker ? (
        <span className="h-3 w-0 border-l border-dashed" style={{ borderColor: color }} />
      ) : (
        <span className="h-0 w-3.5 border-t-2" style={{ borderColor: color, borderStyle: dashed ? 'dashed' : 'solid' }} />
      )}
      {label}
    </span>
  );
}
