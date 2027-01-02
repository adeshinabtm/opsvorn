import { clsx } from 'clsx';
import {
  ArrowRight,
  BellRing,
  Camera,
  CircleCheck,
  CirclePause,
  CirclePlay,
  Copy,
  Download,
  EllipsisVertical,
  FlaskConical,
  History,
  KeyRound,
  MapPin,
  Pencil,
  Play,
  ShieldCheck,
  SlidersHorizontal,
  Tag,
  Trash2,
  Waypoints,
  Wrench,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api, ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { lineColor } from '../../lib/colors';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatDuration, formatInterval, formatMs, formatPct, since } from '../../lib/format';
import {
  useAction,
  useAlerts,
  useChannels,
  useDocumentTitle,
  useMonitor,
  useMonitorEvents,
  useMonitorResults,
  useMonitors,
  useMonitorTimeseries,
} from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { CheckResult, LatencySummary, MonitorDetail as MonitorData, Timeseries } from '../../lib/types';
import { AXIS_PROPS, BAR_CURSOR, CHART_COLORS, ChartTooltip, GRID_PROPS, timeTick } from '../../components/charts';
import {
  CodeBlock,
  CopyField,
  DescriptionList,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  RelativeTime,
  SectionCard,
  Stat,
  Table,
  TD,
  TH,
  THead,
  TR,
} from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { Drawer, Menu, type MenuItem } from '../../components/overlay';
import { AlertStatusBadge, MonitorTypeBadge, SeverityBadge, STATUS_META, StatusDot, StatusPill, statusLabel, uptimeColor } from '../../components/status';
import { Badge, Button, ButtonLink, ExternalA, IconButton } from '../../components/ui';
import { ManagedByCode } from '../../components/ManagedByCode';
import { isQueryMonitorType, isTelemetryMonitorType, MONITOR_WAIT_NOTICE_MS } from '@shared/monitorquery';
import { MOBILE_PLATFORM_LABELS, mobileDeviceLabel } from '@shared/mobiletest';
import { CheckDetailsView, HeartbeatInstructions } from './parts';
import { CompositeCard, EvaluationHistory, GroupStatesCard, TelemetryChartCard, TelemetryCondition, telemetryConfigItems, TelemetryStats } from './query/TelemetryDetail';
import { downloadText, monitorTarget } from './util';
import { DeclareModal } from '../incidents/DeclareModal';
import { declareMenuItem, RelatedIncidents } from '../incidents/Related';
import { mobileDevicesOf, mobilePlatformOf } from '../synthetics/mobile';

const RANGES = ['1h', '6h', '24h', '7d', '30d'] as const;
type Range = (typeof RANGES)[number];

const STATUS_HERO: Record<string, string> = {
  up: 'from-emerald-500/[0.12] border-emerald-500/25',
  down: 'from-rose-500/[0.16] border-rose-500/35',
  degraded: 'from-amber-500/[0.12] border-amber-500/30',
  maintenance: 'from-sky-500/[0.12] border-sky-500/30',
  paused: 'from-slate-500/[0.10] border-zinc-700/70',
  pending: 'from-slate-500/[0.10] border-zinc-700/70',
};

function StatusHero({ m }: { m: MonitorData }) {
  const meta = STATUS_META[m.status] ?? STATUS_META.pending;
  const tele = isTelemetryMonitorType(m.type);
  // Pending means either that nothing has been checked yet or that the results stopped coming.
  const waiting = m.status === 'pending' && !m.lastCheckAt;
  return (
    <div className={clsx('relative overflow-hidden rounded-xl border bg-gradient-to-r to-transparent p-5', STATUS_HERO[m.status] ?? STATUS_HERO.pending)}>
      <div className="flex flex-wrap items-center gap-x-8 gap-y-4">
        <div className="flex items-center gap-4">
          <div className="relative flex size-12 items-center justify-center rounded-full bg-zinc-950/40 ring-1 ring-white/5">
            <StatusDot status={m.status} className="size-4 [&>span]:size-4" pulse={m.status === 'down' || m.status === 'up'} />
          </div>
          <div>
            <div className={clsx('text-2xl font-semibold tracking-tight', meta.text)} data-testid="monitor-status">
              {statusLabel(m.status, m.type)}
            </div>
            <div className="mt-0.5 text-xs text-zinc-400">
              {waiting ? (tele ? 'Waiting for the first evaluation' : 'Waiting for the first result') : `for ${since(m.statusChangedAt)}`}
              {m.inMaintenance && m.status !== 'maintenance' && <span className="ml-2 text-sky-300">· maintenance window active</span>}
            </div>
          </div>
        </div>
        <div className="min-w-0 flex-1 border-l border-white/5 pl-6 text-xs max-sm:border-0 max-sm:pl-0">
          <div className="truncate text-[13px] text-zinc-200" title={m.lastMessage ?? undefined}>
            {m.lastMessage || <span className="text-zinc-500">No message</span>}
          </div>
          {m.evaluationWaitMs !== null && m.evaluationWaitMs !== undefined && m.evaluationWaitMs >= MONITOR_WAIT_NOTICE_MS && (
            <div className="mt-1 text-xs text-amber-300">Last evaluation waited {formatMs(m.evaluationWaitMs)} for a database connection; query time excludes that wait.</div>
          )}
          {tele && <TelemetryCondition m={m} className="mt-1.5" />}
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-zinc-500">
            <span>
              {tele ? 'Last evaluated' : 'Last check'}{' '}
              <RelativeTime value={m.type === 'heartbeat' ? (m.lastHeartbeatAt ?? m.lastCheckAt) : m.lastCheckAt} fallback="never" className="text-zinc-300" />
            </span>
            {m.enabled && m.nextRunAt && m.type !== 'heartbeat' && (
              <span>
                Next <RelativeTime value={m.nextRunAt} className="text-zinc-300" />
              </span>
            )}
            {!tele && m.lastLatencyMs !== null && (
              <span>
                Latency <span className="tabular text-zinc-300">{formatMs(m.lastLatencyMs)}</span>
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const UNIT_MS: Record<string, number> = { minute: 60_000, hour: 3_600_000, h: 3_600_000, day: 86_400_000, d: 86_400_000 };

/** Parses "15 minutes" / "2 hours" (bucket) or "24h" / "7d" (range) into milliseconds. */
function spanMs(value: string): number | null {
  const m = /^(\d+)\s*(minute|hour|day|h|d)s?$/.exec(value.trim());
  return m ? Number(m[1]) * UNIT_MS[m[2]!]! : null;
}

/**
 * The API only returns buckets that contain checks. Pad the series to the whole range so the
 * X axis is proportional to time (a single check doesn't stretch across the full chart).
 */
function bucketSlots(ts: Timeseries): number[] | null {
  const step = spanMs(ts.bucket);
  const span = spanMs(ts.range);
  if (!step || !span) return null;
  const now = Date.now();
  const slots: number[] = [];
  for (let t = Math.floor((now - span) / step) * step; t <= now; t += step) slots.push(t);
  return slots;
}

function useChartData(ts: Timeseries | undefined) {
  return useMemo(() => {
    if (!ts) return { points: [], locations: [] as string[], byLocation: [] as Array<Record<string, number | string>>, hasData: false };
    const slots = bucketSlots(ts);
    const step = slots && slots.length > 1 ? slots[1]! - slots[0]! : null;
    const slotOf = (t: string) => {
      const ms = new Date(t).getTime();
      return step ? Math.floor(ms / step) * step : ms;
    };

    const locations = [...new Set(ts.byLocation.map((p) => p.locationId))];
    const rows = new Map<number, Record<string, number | string>>();
    for (const p of ts.byLocation) {
      const key = slotOf(p.t);
      const row = rows.get(key) ?? { t: new Date(key).toISOString() };
      row[p.locationId] = Math.round(p.avg);
      rows.set(key, row);
    }

    const real = new Map(
      ts.points.map((p) => {
        const key = slotOf(p.t);
        return [
          key,
          {
            ...p,
            t: new Date(key).toISOString(),
            avg: p.avg === null ? null : Math.round(p.avg),
            p95: p.p95 === null ? null : Math.round(p.p95),
            availability: p.up + p.down ? (p.up / (p.up + p.down)) * 100 : null,
          },
        ] as const;
      }),
    );
    const empty = (key: number) => ({
      t: new Date(key).toISOString(),
      avg: null,
      p95: null,
      max: null,
      up: 0,
      down: 0,
      dns: null,
      connect: null,
      tls: null,
      ttfb: null,
      availability: null,
    });
    const keys = slots ? [...new Set([...slots, ...real.keys(), ...rows.keys()])].sort((a, b) => a - b) : [...real.keys()].sort((a, b) => a - b);
    const points = keys.map((k) => real.get(k) ?? empty(k));
    const byLocation = slots
      ? keys.map((k) => rows.get(k) ?? { t: new Date(k).toISOString() })
      : [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
    return { points, locations, byLocation, hasData: ts.points.length > 0 };
  }, [ts]);
}

/** p50/p95/p99/max across every check in the selected range (computed server-side over raw samples). */
function Percentiles({ summary, range }: { summary?: LatencySummary; range: Range }) {
  if (!summary?.samples) return null;
  const cells: Array<[string, number | null]> = [
    ['p50', summary.p50],
    ['p95', summary.p95],
    ['p99', summary.p99],
    ['max', summary.max],
  ];
  return (
    <dl
      className="ml-auto flex flex-wrap items-baseline justify-end gap-x-3.5 gap-y-1"
      aria-label={`Response time percentiles over the last ${range}`}
      title={`Across ${summary.samples.toLocaleString()} checks in the last ${range}`}
    >
      {cells.map(([label, value]) => (
        <div key={label} className="flex items-baseline gap-1">
          <dt className="text-[11px] text-zinc-500">{label}</dt>
          <dd className="font-mono text-xs text-zinc-200 tabular-nums">{formatMs(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

function Charts({ m }: { m: MonitorData }) {
  const [range, setRange] = useState<Range>('24h');
  const [split, setSplit] = useState(false);
  const ts = useMonitorTimeseries(m.id, range);
  const { points, locations, byLocation, hasData } = useChartData(ts.data);
  const names = new Map(m.locationStates.map((s) => [s.locationId, s.name]));
  const tick = timeTick(range);
  const hasPhases = (m.type === 'http' || m.type === 'api') && points.some((p) => p.ttfb !== null);
  const singleBucket = points.filter((p) => p.avg !== null).length === 1;
  const totals = points.reduce((a, p) => ({ up: a.up + p.up, down: a.down + p.down }), { up: 0, down: 0 });
  const availability = totals.up + totals.down ? (totals.up / (totals.up + totals.down)) * 100 : null;
  const msFormat = (v: number) => formatMs(v);

  return (
    <SectionCard
      title="Performance"
      description={ts.data ? `${(totals.up + totals.down).toLocaleString()} checks · ${formatPct(availability)} available · ${ts.data.bucket} buckets` : undefined}
      actions={
        <div className="flex items-center gap-2">
          {locations.length > 1 && (
            <SegmentedControl
              size="sm"
              value={split ? 'split' : 'all'}
              onChange={(v) => setSplit(v === 'split')}
              options={[
                { value: 'all', label: 'Combined' },
                { value: 'split', label: 'By location' },
              ]}
            />
          )}
          <SegmentedControl size="sm" value={range} onChange={setRange} options={RANGES.map((r) => ({ value: r, label: r }))} />
        </div>
      }
    >
      {ts.isLoading ? (
        <LoadingState className="h-64 py-0" />
      ) : ts.error ? (
        <ErrorState error={ts.error} onRetry={() => void ts.refetch()} />
      ) : !hasData ? (
        <EmptyState compact icon={<History />} title="No checks in this range" description="Results appear here as soon as the monitor runs." />
      ) : (
        <div className="flex flex-col gap-6">
          <div>
            <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-500">
              <span className="font-medium tracking-wider uppercase">Response time</span>
              {!split && (
                <>
                  <span className="flex items-center gap-1.5">
                    <span className="h-0.5 w-3 rounded bg-indigo-400" /> avg
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="h-0.5 w-3 rounded border-t border-dashed border-amber-400" /> p95
                  </span>
                </>
              )}
              <Percentiles summary={ts.data?.latency} range={range} />
            </div>
            <div className="h-56">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                {split ? (
                  <LineChart data={byLocation} margin={{ top: 5, right: 8, left: -8, bottom: 0 }}>
                    <CartesianGrid {...GRID_PROPS} />
                    <XAxis dataKey="t" {...AXIS_PROPS} tickFormatter={tick} minTickGap={40} />
                    <YAxis {...AXIS_PROPS} tickFormatter={msFormat} width={56} />
                    <Tooltip content={(p) => <ChartTooltip props={p} format={(v) => formatMs(v)} />} />
                    {locations.map((loc, i) => (
                      <Line key={loc} type="monotone" dataKey={loc} name={names.get(loc) ?? loc} stroke={lineColor(CHART_COLORS[i % CHART_COLORS.length]!)} dot={false} strokeWidth={1.5} connectNulls isAnimationActive={false} />
                    ))}
                  </LineChart>
                ) : (
                  <ComposedChart data={points} margin={{ top: 5, right: 8, left: -8, bottom: 0 }}>
                    <defs>
                      <linearGradient id="lat" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="var(--color-indigo-400)" stopOpacity={0.35} />
                        <stop offset="100%" stopColor="var(--color-indigo-400)" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid {...GRID_PROPS} />
                    <XAxis dataKey="t" {...AXIS_PROPS} tickFormatter={tick} minTickGap={40} />
                    <YAxis {...AXIS_PROPS} tickFormatter={msFormat} width={56} />
                    <Tooltip content={(p) => <ChartTooltip props={p} format={(v) => formatMs(v)} />} />
                    {m.degradedThresholdMs && <ReferenceLine y={m.degradedThresholdMs} stroke="#f59e0b" strokeDasharray="4 4" strokeOpacity={0.6} />}
                    <Area type="monotone" dataKey="avg" name="Average" stroke="var(--color-indigo-400)" strokeWidth={1.75} fill="url(#lat)" dot={singleBucket && { r: 4, fill: 'var(--color-indigo-400)' }} connectNulls isAnimationActive={false} />
                    <Line type="monotone" dataKey="p95" name="p95" stroke="var(--color-amber-400)" strokeWidth={1.25} strokeDasharray="4 3" dot={singleBucket && { r: 2, fill: 'var(--color-amber-400)' }} connectNulls isAnimationActive={false} />
                  </ComposedChart>
                )}
              </ResponsiveContainer>
            </div>
          </div>

          <div>
            <div className="mb-2 flex items-center gap-4 text-[11px] text-zinc-500">
              <span className="font-medium tracking-wider uppercase">Checks</span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-sm bg-emerald-500" /> passed
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-sm bg-rose-500" /> failed
              </span>
            </div>
            <div className="h-28">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                <BarChart data={points} margin={{ top: 0, right: 8, left: -8, bottom: 0 }} barCategoryGap={1}>
                  <XAxis dataKey="t" {...AXIS_PROPS} tickFormatter={tick} minTickGap={40} />
                  <YAxis {...AXIS_PROPS} width={56} allowDecimals={false} />
                  <Tooltip cursor={BAR_CURSOR} content={(p) => <ChartTooltip props={p} />} />
                  <Bar dataKey="up" name="Passed" stackId="c" fill="#10b981" fillOpacity={0.75} isAnimationActive={false} />
                  <Bar dataKey="down" name="Failed" stackId="c" fill="#f43f5e" isAnimationActive={false} radius={[2, 2, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          {hasPhases && (
            <div>
              <div className="mb-2 flex flex-wrap items-center gap-4 text-[11px] text-zinc-500">
                <span className="font-medium tracking-wider uppercase">Request phases</span>
                {[
                  ['DNS', 'bg-sky-500'],
                  ['Connect', 'bg-violet-500'],
                  ['TLS', 'bg-fuchsia-500'],
                  ['TTFB', 'bg-amber-400'],
                ].map(([l, c]) => (
                  <span key={l} className="flex items-center gap-1.5">
                    <span className={clsx('size-2 rounded-sm', c)} /> {l}
                  </span>
                ))}
              </div>
              <div className="h-40">
                <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                  <ComposedChart data={points} margin={{ top: 5, right: 8, left: -8, bottom: 0 }}>
                    <CartesianGrid {...GRID_PROPS} />
                    <XAxis dataKey="t" {...AXIS_PROPS} tickFormatter={tick} minTickGap={40} />
                    <YAxis {...AXIS_PROPS} tickFormatter={msFormat} width={56} />
                    <Tooltip content={(p) => <ChartTooltip props={p} format={(v) => formatMs(v)} />} />
                    <Area type="monotone" dataKey="dns" name="DNS" stackId="p" stroke="#0ea5e9" fill="#0ea5e9" fillOpacity={0.35} connectNulls isAnimationActive={false} />
                    <Area type="monotone" dataKey="connect" name="Connect" stackId="p" stroke="#8b5cf6" fill="#8b5cf6" fillOpacity={0.35} connectNulls isAnimationActive={false} />
                    <Area type="monotone" dataKey="tls" name="TLS" stackId="p" stroke="#d946ef" fill="#d946ef" fillOpacity={0.35} connectNulls isAnimationActive={false} />
                    <Area type="monotone" dataKey="ttfb" name="TTFB" stackId="p" stroke={lineColor('#fbbf24')} fill="#fbbf24" fillOpacity={0.35} connectNulls isAnimationActive={false} />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}
        </div>
      )}
    </SectionCard>
  );
}

function LocationStates({ m }: { m: MonitorData }) {
  if (m.type === 'heartbeat' || m.locationStates.length === 0) return null;
  return (
    <SectionCard title="Locations" icon={<MapPin />} description={m.locationStates.length === 1 ? 'Down when this location fails' : `Down when ${m.minFailingLocations} of ${m.locationStates.length} locations ${m.minFailingLocations === 1 ? 'fails' : 'fail'}`} bodyClassName="">
      <Table>
        <THead>
          <TH>Location</TH>
          <TH>Status</TH>
          <TH className="text-right">Latency</TH>
          <TH>Last result</TH>
          <TH>Message</TH>
        </THead>
        <tbody>
          {m.locationStates.map((s) => (
            <TR key={s.locationId}>
              <TD>
                <div className="font-medium text-zinc-200">{s.name}</div>
                {s.region && <div className="text-[11px] text-zinc-500">{s.region}</div>}
              </TD>
              <TD>
                {s.silent ? <Badge tone="slate">No recent results</Badge> : <StatusPill status={s.status} />}
                {!s.silent && s.consecutiveFailures > 0 && <span className="ml-2 text-[11px] text-rose-300">{s.consecutiveFailures}× failed</span>}
              </TD>
              <TD className="tabular text-right text-zinc-300">{formatMs(s.lastLatencyMs)}</TD>
              <TD className="text-xs text-zinc-400">
                <RelativeTime value={s.lastResultAt} fallback="never" />
              </TD>
              <TD className="max-w-xs truncate text-xs text-zinc-400" title={s.lastMessage ?? undefined}>
                {s.lastMessage ?? '—'}
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
}

function ResultsTable({ m }: { m: MonitorData }) {
  const [status, setStatus] = useState<'all' | 'up' | 'down'>('all');
  const [location, setLocation] = useState('');
  const [limit, setLimit] = useState(25);
  const [open, setOpen] = useState<CheckResult | null>(null);
  const results = useMonitorResults(m.id, { limit, status: status === 'all' ? undefined : status, location: location || undefined });
  const names = new Map(m.locationStates.map((s) => [s.locationId, s.name]));
  const list = results.data ?? [];
  return (
    <SectionCard
      title="Recent checks"
      icon={<History />}
      bodyClassName=""
      actions={
        <div className="flex items-center gap-2">
          {m.locationStates.length > 1 && (
            <Select
              inputSize="sm"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder="All locations"
              options={m.locationStates.map((s) => ({ value: s.locationId, label: s.name }))}
              className="w-36"
            />
          )}
          <SegmentedControl
            size="sm"
            value={status}
            onChange={setStatus}
            options={[
              { value: 'all', label: 'All' },
              { value: 'up', label: 'Passed' },
              { value: 'down', label: 'Failed' },
            ]}
          />
        </div>
      }
    >
      {results.isLoading ? (
        <LoadingState />
      ) : results.error ? (
        <ErrorState error={results.error} onRetry={() => void results.refetch()} />
      ) : !list.length ? (
        <EmptyState compact icon={<History />} title={status === 'down' ? 'No failed checks' : 'No checks yet'} description={m.type === 'heartbeat' ? 'Pings and missed heartbeats show up here.' : 'Results appear after the first run.'} />
      ) : (
        <>
          <Table>
            <THead>
              <TH className="w-8" />
              <TH>Time</TH>
              {m.type !== 'heartbeat' && <TH>Location</TH>}
              <TH className="text-right">Latency</TH>
              <TH>Message</TH>
            </THead>
            <tbody>
              {list.map((r) => (
                <TR key={r.id} onClick={() => setOpen(r)}>
                  <TD>
                    <span className={clsx('block size-2 rounded-full', r.status === 'up' ? 'bg-emerald-400' : 'bg-rose-500')} title={r.status} />
                  </TD>
                  <TD className="text-xs whitespace-nowrap text-zinc-300">
                    <span title={formatDateTime(r.createdAt, { second: '2-digit', year: 'numeric' })}>{formatDateTime(r.createdAt, { second: '2-digit' })}</span>
                  </TD>
                  {m.type !== 'heartbeat' && <TD className="text-xs text-zinc-400">{names.get(r.locationId) ?? r.locationId}</TD>}
                  <TD className="tabular text-right text-xs text-zinc-300">{formatMs(r.latencyMs)}</TD>
                  <TD className={clsx('max-w-md truncate text-xs', r.status === 'up' ? 'text-zinc-400' : 'text-rose-200')} title={r.message}>
                    {r.traceId && (
                      <Link
                        to={`/apm/traces/${r.traceId}`}
                        onClick={(e) => e.stopPropagation()}
                        title="View trace"
                        aria-label="View trace"
                        className="mr-1.5 inline-flex align-[-2px] text-zinc-500 hover:text-sky-300"
                      >
                        <Waypoints className="size-3.5" />
                      </Link>
                    )}
                    {r.artifactUrl && <Badge className="mr-1.5">screenshot</Badge>}
                    {r.message || '—'}
                  </TD>
                </TR>
              ))}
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
      <Drawer
        open={Boolean(open)}
        onClose={() => setOpen(null)}
        size="lg"
        title={open ? `Check ${open.status === 'up' ? 'passed' : 'failed'}` : ''}
        description={open ? `${formatDateTime(open.createdAt, { second: '2-digit', year: 'numeric' })} · ${names.get(open.locationId) ?? open.locationId}` : undefined}
      >
        {open && (
          <div className="flex flex-col gap-5">
            <CheckDetailsView status={open.status} latencyMs={open.latencyMs} message={open.message} details={open.details} screenshot={open.artifactUrl} />
            {open.traceId && (
              <DescriptionList
                items={[
                  [
                    'Trace',
                    <div className="flex min-w-0 items-center gap-2">
                      <CopyField value={open.traceId} className="min-w-0 flex-1" />
                      <ButtonLink size="sm" icon={<Waypoints />} to={`/apm/traces/${open.traceId}`}>
                        View trace
                      </ButtonLink>
                    </div>,
                  ],
                ]}
              />
            )}
          </div>
        )}
      </Drawer>
    </SectionCard>
  );
}

function Events({ id, type }: { id: string; type: string }) {
  const events = useMonitorEvents(id);
  const list = events.data ?? [];
  return (
    <SectionCard title="State changes" icon={<SlidersHorizontal />} bodyClassName={list.length ? 'px-4 py-3' : ''}>
      {events.isLoading ? (
        <LoadingState />
      ) : events.error ? (
        <ErrorState error={events.error} />
      ) : !list.length ? (
        <EmptyState compact icon={<History />} title="No state changes yet" />
      ) : (
        <ol className="relative flex flex-col gap-3.5 before:absolute before:top-2 before:bottom-2 before:left-[4px] before:w-px before:bg-zinc-800">
          {list.slice(0, 20).map((e) => (
            <li key={e.id} className="relative flex gap-3 pl-0">
              <StatusDot status={e.toStatus} pulse={false} className="mt-1 size-2.5" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
                  <span className={STATUS_META[e.fromStatus]?.text ?? 'text-zinc-400'}>{statusLabel(e.fromStatus, type)}</span>
                  <ArrowRight className="size-3 text-zinc-600" />
                  <span className={clsx('font-medium', STATUS_META[e.toStatus]?.text)}>{statusLabel(e.toStatus, type)}</span>
                  <span className="ml-auto text-[11px] text-zinc-500">
                    <RelativeTime value={e.createdAt} />
                  </span>
                </div>
                {e.message && <p className="mt-0.5 truncate text-xs text-zinc-500" title={e.message}>{e.message}</p>}
              </div>
            </li>
          ))}
        </ol>
      )}
    </SectionCard>
  );
}

function OpenAlerts({ id }: { id: string }) {
  const alerts = useAlerts({ status: 'open', monitorId: id, limit: 10 });
  const items = alerts.data?.items ?? [];
  return (
    <SectionCard
      title="Open alerts"
      icon={<BellRing />}
      bodyClassName={items.length ? '' : undefined}
      actions={
        <Link to={`/alerts?status=all&monitorId=${id}`} className="text-xs text-zinc-500 hover:text-zinc-200">
          History
        </Link>
      }
    >
      {alerts.isLoading ? (
        <LoadingState className="py-6" />
      ) : !items.length ? (
        <div className="flex items-center gap-2 text-xs text-zinc-500">
          <CircleCheck className="size-4 text-emerald-400" /> No open alerts for this monitor
        </div>
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {items.map((a) => (
            <li key={a.id}>
              <Link to={`/alerts/${a.id}`} className="flex flex-col gap-1 px-4 py-2.5 hover:bg-zinc-800/30">
                <div className="flex items-center gap-2">
                  <AlertStatusBadge status={a.status} />
                  <SeverityBadge severity={a.severity} />
                  <span className="ml-auto text-[11px] text-zinc-500">
                    <RelativeTime value={a.createdAt} />
                  </span>
                </div>
                <div className="truncate text-[13px] text-zinc-200">
                  <span className="text-zinc-500">#{a.id}</span> {a.summary}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function ConfigCard({ m }: { m: MonitorData }) {
  const monitors = useMonitors();
  const channels = useChannels();
  const monitorName = new Map((monitors.data ?? []).map((x) => [x.id, x.name]));
  const channelName = new Map((channels.data ?? []).map((c) => [c.id, c.name]));
  const tele = isTelemetryMonitorType(m.type);
  const mobilePlatform = mobilePlatformOf(m.config);
  const mobileDevices = mobileDevicesOf(m.config);
  return (
    <SectionCard title="Configuration" icon={<Wrench />}>
      <DescriptionList
        className="text-xs"
        items={[
          ['Type', <MonitorTypeBadge type={m.type} />],
          m.type === 'mobile' && mobilePlatform && ['Platform', MOBILE_PLATFORM_LABELS[mobilePlatform]],
          m.type === 'mobile' && typeof m.config.appId === 'string' && m.config.appId && ['App ID', <span className="font-mono break-all">{m.config.appId}</span>],
          m.type === 'mobile' && mobileDevices.length > 0 && ['Devices', mobileDevices.map((d) => mobileDeviceLabel(d, mobilePlatform)).join(', ')],
          [m.type === 'heartbeat' ? 'Expected every' : tele ? 'Evaluated every' : 'Interval', formatInterval(m.intervalSeconds)],
          ...(tele ? telemetryConfigItems(m) : []),
          !tele && m.type !== 'heartbeat' && ['Timeout', formatMs(m.timeoutMs)],
          !tele && m.type !== 'heartbeat' && ['Locations', m.locationStates.length ? m.locationStates.map((s) => s.name).join(', ') : 'Default'],
          !tele && ['Thresholds', `${m.failureThreshold} fail → down · ${m.recoveryThreshold} pass → up`],
          !tele && m.retryIntervalSeconds !== null && ['Retry interval', formatInterval(m.retryIntervalSeconds)],
          !tele && m.degradedThresholdMs !== null && ['Degraded above', formatMs(m.degradedThresholdMs)],
          ['Severity', <SeverityBadge severity={m.severity} />],
          ['Service', m.service ? <Link className="text-accent-300 hover:text-accent-200" to={`/services/${m.service.id}`}>{m.service.name}</Link> : <span className="text-zinc-500">None (no paging)</span>],
          [
            'Channels',
            m.channelIds.length ? m.channelIds.map((c) => channelName.get(c) ?? c).join(', ') : <span className="text-zinc-500">None</span>,
          ],
          m.renotifyMinutes !== null && ['Reminders', `every ${formatDuration(m.renotifyMinutes * 60)}`],
          ['Auto-resolve', m.autoResolve ? 'Yes' : 'No'],
          m.dependsOn.length > 0 && [
            'Depends on',
            <span className="flex flex-wrap gap-1">
              {m.dependsOn.map((d) => (
                <Link key={d} to={`/monitors/${d}`} className="text-accent-300 hover:text-accent-200">
                  {monitorName.get(d) ?? d}
                </Link>
              ))}
            </span>,
          ],
          m.runbookUrl && ['Runbook', <ExternalA href={m.runbookUrl}>{m.runbookUrl.replace(/^https?:\/\//, '')}</ExternalA>],
          m.tags.length > 0 && [
            'Tags',
            <span className="flex flex-wrap gap-1">
              {m.tags.map((t) => (
                <Link key={t} to={`/monitors?tag=${encodeURIComponent(t)}`}>
                  <Badge tone="accent" icon={<Tag />}>
                    {t}
                  </Badge>
                </Link>
              ))}
            </span>,
          ],
          ['Created', formatDateTime(m.createdAt, { year: 'numeric' })],
        ]}
      />
    </SectionCard>
  );
}

function CertCard({ cert }: { cert: NonNullable<MonitorData['cert']> }) {
  const days = cert.daysRemaining;
  const tone = days === undefined ? 'text-zinc-300' : days < 7 ? 'text-rose-300' : days < 21 ? 'text-amber-300' : 'text-emerald-300';
  return (
    <SectionCard title="TLS certificate" icon={<ShieldCheck />}>
      <div className="mb-3 flex items-baseline gap-2">
        <span className={clsx('tabular text-2xl font-semibold', tone)}>{days ?? '—'}</span>
        <span className="text-xs text-zinc-500">days remaining</span>
      </div>
      <DescriptionList
        className="text-xs"
        items={[
          cert.subject && ['Subject', cert.subject],
          cert.issuer && ['Issuer', cert.issuer],
          cert.validTo && ['Expires', formatDateTime(cert.validTo, { year: 'numeric' })],
          cert.authorized === false && ['Trust', <span className="text-rose-300">{cert.authorizationError ?? 'Not trusted'}</span>],
          ['Checked', <RelativeTime value={cert.checkedAt} />],
        ]}
      />
    </SectionCard>
  );
}

function BadgesCard({ id }: { id: string }) {
  const origin = window.location.origin;
  const status = `${origin}/api/v1/badge/${id}/status.svg`;
  const uptime = `${origin}/api/v1/badge/${id}/uptime.svg`;
  return (
    <SectionCard title="Badges" description="Embed live status in READMEs and docs. Badges render for monitors shown on a published status page.">
      <div className="mb-3 flex flex-wrap gap-2">
        <img src={status} alt="Status badge" className="h-5" />
        <img src={uptime} alt="Uptime badge" className="h-5" />
      </div>
      <CodeBlock label="Markdown" wrap code={`![status](${status})\n![uptime](${uptime}?days=30)`} />
    </SectionCard>
  );
}

function LatestScreenshot({ m }: { m: MonitorData }) {
  const results = useMonitorResults(m.id, { limit: 25 });
  const shot = (results.data ?? []).find((r) => r.artifactUrl);
  if (results.isLoading) return null;
  return (
    <SectionCard
      title="Latest screenshot"
      icon={<Camera />}
      description={shot ? <RelativeTime value={shot.createdAt} /> : undefined}
      actions={shot && <StatusPill status={shot.status === 'up' ? 'up' : 'down'} />}
    >
      {shot?.artifactUrl ? (
        <a href={shot.artifactUrl} target="_blank" rel="noreferrer" className="group block overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950" title="Open full size">
          <img src={shot.artifactUrl} alt={`Screenshot of ${m.name}`} loading="lazy" className={clsx('transition group-hover:opacity-90', m.type === 'mobile' ? 'mx-auto max-h-80 w-auto max-w-full' : 'w-full')} />
        </a>
      ) : (
        <p className="text-xs leading-relaxed text-zinc-500">
          {m.config?.screenshot === 'never'
            ? 'Screenshots are turned off for this monitor.'
            : m.config?.screenshot === 'always'
              ? 'A screenshot is captured on every run.'
              : 'A screenshot is captured when a run fails.'}
        </p>
      )}
    </SectionCard>
  );
}

function MonitorView({ m }: { m: MonitorData }) {
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [declaring, setDeclaring] = useState(false);
  const inv = ['monitors', ['monitor', m.id], 'overview'];
  const tele = isTelemetryMonitorType(m.type);

  const run = useAction(() => api.runMonitor(m.id), {
    invalidate: [['monitor', m.id]],
    success: tele ? 'Evaluation started — the result arrives in a few seconds' : 'Check dispatched — results arrive in a few seconds',
  });
  const pause = useAction((): Promise<unknown> => (m.enabled ? api.pauseMonitor(m.id) : api.resumeMonitor(m.id)), {
    invalidate: inv,
    success: m.enabled ? 'Monitor paused' : 'Monitor resumed',
  });
  const rotate = useAction(() => api.rotateMonitorToken(m.id), {
    invalidate: [['monitor', m.id]],
    success: 'Push token rotated — update your jobs with the new URL',
  });
  const remove = useAction(() => api.deleteMonitor(m.id), {
    invalidate: ['monitors', 'overview'],
    success: 'Monitor deleted',
    onSuccess: () => navigate('/monitors'),
  });

  const exportYaml = async () => {
    try {
      const yaml = await api.exportMonitors([m.id]);
      downloadText(`${m.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.yaml`, yaml, 'application/yaml');
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  const menu: MenuItem[] = [
    declareMenuItem(() => setDeclaring(true)),
    'divider',
    { label: 'Duplicate', icon: <Copy />, href: `/monitors/new?clone=${m.id}` },
    { label: 'Export YAML', icon: <Download />, onClick: () => void exportYaml() },
  ];
  if (m.type === 'heartbeat') {
    menu.push({
      label: 'Rotate push token',
      icon: <KeyRound />,
      onClick: async () => {
        if (await confirmDialog({ title: 'Rotate push token?', message: 'The current push URL stops working immediately. Jobs must be updated with the new URL.', confirmLabel: 'Rotate token', danger: true }))
          rotate.mutate();
      },
    });
  }
  menu.push('divider', {
    label: 'Delete monitor',
    icon: <Trash2 />,
    danger: true,
    onClick: async () => {
      if (
        await confirmDialog({
          title: `Delete ${m.name}?`,
          message: 'All check history, events and SLO data for this monitor are removed. Open alerts stay in the alert history.',
          confirmLabel: 'Delete monitor',
          danger: true,
        })
      )
        remove.mutate();
    },
  });

  const target = monitorTarget(m);

  return (
    <>
      <PageHeader
        back={{ to: '/monitors', label: 'Monitors' }}
        title={
          <span className="flex items-center gap-2.5">
            <StatusDot status={m.status} />
            {m.name}
          </span>
        }
        description={
          target && m.type !== 'heartbeat' && m.type !== 'composite' ? (
            <span className="font-mono text-xs text-zinc-400">{target}</span>
          ) : (
            m.description || undefined
          )
        }
        meta={
          <>
            <MonitorTypeBadge type={m.type} />
            <Badge tone="neutral">every {formatInterval(m.intervalSeconds)}</Badge>
            {!m.enabled && <Badge tone="slate" icon={<CirclePause />}>Paused</Badge>}
            {m.inMaintenance && <Badge tone="sky">In maintenance</Badge>}
            {m.service && (
              <Link to={`/services/${m.service.id}`}>
                <Badge tone="violet">{m.service.name}</Badge>
              </Link>
            )}
            {m.tags.slice(0, 6).map((t) => (
              <Link key={t} to={`/monitors?tag=${encodeURIComponent(t)}`}>
                <Badge tone="accent">{t}</Badge>
              </Link>
            ))}
          </>
        }
        actions={
          <>
            {(m.type === 'api' || m.type === 'browser' || m.type === 'mobile') && (
              <ButtonLink to={`/synthetics/tests/${m.id}`} icon={<FlaskConical />} title="Step results, runs by location and CI runs of this test">
                Test results
              </ButtonLink>
            )}
            {canEdit && (
              <>
                {m.type !== 'heartbeat' && (
                  <Button
                    icon={<Play />}
                    onClick={() => run.mutate()}
                    loading={run.isPending}
                    disabled={!m.enabled}
                    title={!m.enabled ? 'Resume the monitor first' : tele ? 'Evaluate the monitor now' : 'Run a check now from every location'}
                  >
                    {tele ? 'Evaluate now' : 'Run now'}
                  </Button>
                )}
                <Button icon={m.enabled ? <CirclePause /> : <CirclePlay />} onClick={() => pause.mutate()} loading={pause.isPending}>
                  {m.enabled ? 'Pause' : 'Resume'}
                </Button>
                <ButtonLink to={`/monitors/${m.id}/edit`} variant="primary" icon={<Pencil />}>
                  Edit
                </ButtonLink>
                <Menu
                  items={menu}
                  trigger={({ toggle }) => (
                    <IconButton label="More actions" variant="secondary" onClick={toggle}>
                      <EllipsisVertical />
                    </IconButton>
                  )}
                />
              </>
            )}
          </>
        }
      />
      <ManagedByCode kind="Monitor" id={m.id} className="mb-5" />
      <DeclareModal
        open={declaring}
        onClose={() => setDeclaring(false)}
        fromMonitorId={m.id}
        sourceLabel={m.name}
        defaultServiceIds={m.service ? [m.service.id] : []}
      />

      <div className="flex flex-col gap-5">
        <StatusHero m={m} />

        {tele ? (
          <TelemetryStats m={m} />
        ) : (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
            <Stat label="Uptime · 24h" value={<span className={uptimeColor(m.uptime['24h'])}>{formatPct(m.uptime['24h'])}</span>} />
            <Stat label="Uptime · 7d" value={<span className={uptimeColor(m.uptime['7d'])}>{formatPct(m.uptime['7d'])}</span>} />
            <Stat label="Uptime · 30d" value={<span className={uptimeColor(m.uptime['30d'])}>{formatPct(m.uptime['30d'])}</span>} />
            <Stat label="Avg response · 24h" value={formatMs(m.latency24h.avg)} />
            <Stat
              label="p95 response · 24h"
              value={formatMs(m.latency24h.p95)}
              sub={m.latency24h.p95 === null ? undefined : `p50 ${formatMs(m.latency24h.p50)} · p99 ${formatMs(m.latency24h.p99)}`}
              className="max-xl:hidden md:max-xl:block"
            />
          </div>
        )}

        <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
          <div className="flex min-w-0 flex-col gap-5">
            {m.type === 'heartbeat' && m.pushUrl && (
              <SectionCard
                title="Push URL"
                description="Call this URL from your job on every successful run."
                actions={
                  canEdit && (
                    <Button
                      size="xs"
                      variant="ghost"
                      icon={<KeyRound />}
                      loading={rotate.isPending}
                      onClick={async () => {
                        if (await confirmDialog({ title: 'Rotate push token?', message: 'The current push URL stops working immediately.', confirmLabel: 'Rotate token', danger: true }))
                          rotate.mutate();
                      }}
                    >
                      Rotate
                    </Button>
                  )
                }
              >
                <HeartbeatInstructions pushUrl={m.pushUrl} />
              </SectionCard>
            )}
            {tele ? (
              <>
                {isQueryMonitorType(m.type) && <TelemetryChartCard m={m} />}
                {m.type === 'composite' && <CompositeCard m={m} />}
                {m.type !== 'composite' && <GroupStatesCard m={m} />}
                <EvaluationHistory m={m} />
              </>
            ) : (
              <>
                <Charts m={m} />
                <LocationStates m={m} />
                <ResultsTable m={m} />
              </>
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-5">
            <RelatedIncidents query={{ monitorId: m.id }} limit={3} viewAllHref={`/incidents?tab=all&monitorId=${m.id}`} />
            <OpenAlerts id={m.id} />
            {(m.type === 'browser' || m.type === 'mobile') && <LatestScreenshot m={m} />}
            {m.cert && <CertCard cert={m.cert} />}
            <Events id={m.id} type={m.type} />
            {m.description && m.type !== 'heartbeat' && (
              <SectionCard title="Description">
                <p className="text-xs leading-relaxed whitespace-pre-wrap text-zinc-400">{m.description}</p>
              </SectionCard>
            )}
            <ConfigCard m={m} />
            <BadgesCard id={m.id} />
          </div>
        </div>
      </div>
    </>
  );
}

export default function MonitorDetail() {
  const { id } = useParams();
  const q = useMonitor(id);
  useDocumentTitle(q.data?.name ?? 'Monitor');
  if (q.isLoading) return <LoadingState />;
  if (q.error) {
    if (q.error instanceof ApiError && q.error.status === 404) {
      return (
        <EmptyState
          title="Monitor not found"
          description="It may have been deleted, or the link is wrong."
          action={
            <ButtonLink to="/monitors" variant="primary">
              Back to monitors
            </ButtonLink>
          }
        />
      );
    }
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  if (!q.data) return null;
  return <MonitorView m={q.data} />;
}

