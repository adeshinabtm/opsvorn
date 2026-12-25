import { clsx } from 'clsx';
import { CircleCheck, CircleX, Ellipsis, GitCompareArrows, History, Pause, Pencil, Play, Route, Server, Target, Timer, TriangleAlert, Waypoints } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { PathHop, PathRun, PathTestDetail } from '@shared/network';
import { CopyButton, DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { LocationTag } from '../../components/location';
import { Drawer, Menu } from '../../components/overlay';
import { SeverityBadge } from '../../components/status';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import type { TimeseriesMarker } from '../../components/timeseries';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatInterval, formatLatency, pluralize } from '../../lib/format';
import { useDocumentTitle, useServices } from '../../lib/hooks';
import type { Severity } from '../../lib/types';
import { useDeletePath, usePathTest, useRunPath, useUpdatePath } from './api';
import { MetricChartCard, tagFilter, type NetChartQuery } from './charts';
import { Banner, NetworkNav, PathStatusBadge } from './parts';
import { formatLoss, HOP_TONE_META, hopTone, HopStrip, PathFormModal } from './Paths';

const ROUTE_CHANGE_COLOR = '#a78bfa';
const latencyAxis = (ms: number | null | undefined) => (ms === 0 ? '0ms' : formatLatency(ms));

export default function PathPage() {
  const { id } = useParams();
  const q = usePathTest(id, 200);
  useDocumentTitle(q.data?.name ?? 'Path test');
  if (q.isLoading) return <LoadingState label="Loading path test…" />;
  if (q.error || !q.data) {
    const missing = q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 400);
    return (
      <>
        <NetworkNav />
        {missing ? (
          <EmptyState
            icon={<Route />}
            title="Path test not found"
            description="It may have been deleted."
            action={
              <ButtonLink to="/network/paths" size="sm">
                All path tests
              </ButtonLink>
            }
          />
        ) : (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        )}
      </>
    );
  }
  return <PathView test={q.data} />;
}

function PathView({ test: t }: { test: PathTestDetail }) {
  const canWrite = useCan('responder');
  const navigate = useNavigate();
  const range = useTimeRange('1d');
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState(false);
  const run = useRunPath(t.id);
  const save = useUpdatePath(t.id);
  const del = useDeletePath(() => navigate('/network/paths'));
  const runParam = params.get('run');
  const openRun = runParam ? (t.runs.find((r) => String(r.id) === runParam) ?? null) : null;
  const setRun = (v: number | null) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        if (v === null) p.delete('run');
        else p.set('run', String(v));
        return p;
      },
      { replace: true },
    );

  const tags = tagFilter({ path_test: t.name });
  const charts = useMemo<Record<'latency' | 'loss' | 'hops', NetChartQuery[]>>(
    () => ({
      latency: [{ name: 'a', query: `avg:network.path.latency${tags}`, label: 'Latency', color: '#38bdf8' }],
      loss: [{ name: 'a', query: `max:network.path.loss${tags}`, label: 'Loss', color: '#f59e0b' }],
      hops: [{ name: 'a', query: `max:network.path.hops${tags}`, label: 'Hops', color: '#a78bfa' }],
    }),
    [tags],
  );
  const markers = useMemo<TimeseriesMarker[]>(
    () =>
      t.runs
        .filter((r) => r.changed)
        .map((r) => ({ at: Date.parse(r.ts), label: 'Route changed', color: ROUTE_CHANGE_COLOR }))
        .filter((m) => m.at >= range.from && m.at <= range.to),
    [t.runs, range.from, range.to],
  );

  const latest = t.runs[0] ?? null;
  const hops = latest?.hops ?? t.lastHops;
  const reachedRuns = t.runs.filter((r) => r.reached).length;
  const availability = t.runs.length ? (reachedRuns / t.runs.length) * 100 : null;
  const remove = async () => {
    const ok = await confirmDialog({
      title: `Delete ${t.name}?`,
      message: 'The test stops running and its run history is deleted. Open alerts resolve.',
      confirmLabel: 'Delete path test',
      danger: true,
    });
    if (ok) del.mutate({ id: t.id, name: t.name });
  };

  return (
    <>
      <NetworkNav />
      <PageHeader
        back={{ to: '/network/paths', label: 'Path tests' }}
        icon={<Route />}
        title={t.name}
        meta={
          <>
            <PathStatusBadge status={t.status} />
            <span className="font-mono">{t.target}</span>
            <LocationTag id={t.locationId} />
            <span>
              every {formatInterval(t.intervalSeconds)} · up to {t.maxHops} hops
            </span>
            {t.lastRunAt && (
              <span>
                last run <RelativeTime value={t.lastRunAt} />
              </span>
            )}
          </>
        }
        actions={
          <>
            <TimeRangePicker value={range} />
            {canWrite && (
              <>
                <Button size="sm" icon={<Play />} loading={run.isPending} onClick={() => run.mutate()}>
                  Run now
                </Button>
                <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
                  Edit
                </Button>
                <Menu
                  trigger={({ toggle }) => <Button size="sm" variant="ghost" onClick={toggle} aria-label="More actions" icon={<Ellipsis />} />}
                  items={[
                    t.enabled
                      ? { label: 'Pause', icon: <Pause />, onClick: () => save.mutate({ enabled: false }) }
                      : { label: 'Resume', icon: <Play />, onClick: () => save.mutate({ enabled: true }) },
                    'divider',
                    { label: 'Delete path test', icon: <TriangleAlert />, danger: true, onClick: () => void remove() },
                  ]}
                />
              </>
            )}
          </>
        }
      />

      <PathBanner test={t} onResume={canWrite ? () => save.mutate({ enabled: true }) : undefined} />

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Stat label="Latency" value={formatLatency(t.lastLatencyMs)} sub="Round trip to the target" icon={<Timer />} />
        <Stat
          label="Loss"
          value={formatLoss(t.lastLossPct)}
          sub="Target probes unanswered"
          icon={<CircleX />}
          tone={(t.lastLossPct ?? 0) >= 50 ? 'rose' : (t.lastLossPct ?? 0) > 0 ? 'amber' : undefined}
        />
        <Stat label="Hops" value={t.lastHopCount ?? '—'} sub={`Gives up after ${t.maxHops}`} icon={<Waypoints />} />
        <Stat
          label="Route"
          value={t.lastChangeAt ? <RelativeTime value={t.lastChangeAt} /> : 'Stable'}
          sub={t.lastChangeAt ? 'Since the route last changed' : `${t.paths.length || 'No'} route${t.paths.length === 1 ? '' : 's'} seen`}
          icon={<GitCompareArrows />}
        />
        <Stat
          label="Reached"
          value={availability === null ? '—' : `${availability >= 99.95 || availability === 0 ? availability.toFixed(0) : availability.toFixed(1)}%`}
          sub={t.runs.length ? `${reachedRuns} of the last ${pluralize(t.runs.length, 'run')}` : 'No runs yet'}
          icon={<Target />}
          tone={availability !== null && availability < 100 ? (availability < 90 ? 'rose' : 'amber') : undefined}
        />
      </div>

      <div className="mb-4 grid gap-4 lg:grid-cols-3">
        <MetricChartCard title="Latency" icon={<Timer />} queries={charts.latency} range={range} format={latencyAxis} markers={markers} syncId="net-path" height={160} />
        <MetricChartCard title="Loss" icon={<CircleX />} queries={charts.loss} range={range} format={(v) => formatLoss(v)} type="area" yMax={100} markers={markers} syncId="net-path" height={160} />
        <MetricChartCard title="Hop count" icon={<Waypoints />} queries={charts.hops} range={range} format={(v) => String(Math.round(v))} markers={markers} syncId="net-path" height={160} />
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-4">
          <SectionCard
            title="Current route"
            icon={<Waypoints />}
            description={latest ? <>From the run <RelativeTime value={latest.ts} />. Hop names come from devices, hosts, endpoint labels and reverse DNS.</> : undefined}
            bodyClassName="p-0"
          >
            {hops.length === 0 ? (
              <EmptyState
                compact
                icon={<Waypoints />}
                title={t.status === 'pending' ? 'Waiting for the first run' : 'No hops recorded'}
                description={t.lastError ?? undefined}
              />
            ) : (
              <HopTable hops={hops} reached={latest ? latest.reached : t.status === 'reachable'} target={t.target} locationId={t.locationId} />
            )}
          </SectionCard>
          <RunsCard test={t} onOpen={(r) => setRun(r.id)} />
        </div>
        <div className="min-w-0 space-y-4">
          <DetailsCard test={t} />
          <RouteHistory test={t} />
        </div>
      </div>

      <PathFormModal open={editing} test={t} onClose={() => setEditing(false)} />
      <RunDrawer run={openRun} target={t.target} locationId={t.locationId} onClose={() => setRun(null)} />
    </>
  );
}

function PathBanner({ test: t, onResume }: { test: PathTestDetail; onResume?: () => void }) {
  if (t.status === 'unreachable') {
    return (
      <Banner tone="rose" icon={<CircleX />}>
        <span className="font-medium text-rose-100">{t.target} is not answering</span>
        {t.failures > 1 && <span className="text-rose-200/80"> ({t.failures} runs in a row)</span>}
        {t.lastError && <span className="text-rose-200/70">: {t.lastError}</span>}
        {t.serviceId && t.failures < 3 && <span className="text-rose-200/70">. Pages after 3 failed runs.</span>}
      </Banner>
    );
  }
  if (t.status === 'error') {
    return (
      <Banner tone="rose" icon={<TriangleAlert />}>
        <span className="font-medium text-rose-100">The last run failed</span>
        {t.lastError && <span className="text-rose-200/80">: {t.lastError}</span>}
      </Banner>
    );
  }
  if (t.status === 'unsupported') {
    return (
      <Banner tone="amber" icon={<TriangleAlert />}>
        <span className="font-medium text-amber-100">The traceroute program is missing where this test runs.</span> Install it on that runner (for example{' '}
        <code className="rounded bg-zinc-900 px-1 font-mono text-xs">apt install traceroute</code>) and the test runs on its next schedule.
      </Banner>
    );
  }
  if (t.status === 'pending') {
    return (
      <Banner tone="sky" icon={<Timer />}>
        Waiting for the first run. A traceroute usually takes a few seconds; hosts that drop probes can take up to a minute.
      </Banner>
    );
  }
  if (t.status === 'paused') {
    return (
      <Banner tone="slate" icon={<Pause />}>
        This path test is paused: it does not run or page.
        {onResume && (
          <button type="button" onClick={onResume} className="ml-2 cursor-pointer font-medium text-zinc-100 underline-offset-2 hover:underline">
            Resume
          </button>
        )}
      </Banner>
    );
  }
  return null;
}

// ---------------------------------------------------------------- hops

const HOP_GRID = 'grid grid-cols-[2.5rem_minmax(0,1fr)_minmax(7rem,12rem)_4.5rem_3.5rem_8rem] items-center gap-3';

/** The route as a vertical trace: one row per hop with latency bars, the jump from the previous hop, loss and each probe. */
function HopTable({ hops, reached, target, locationId }: { hops: PathHop[]; reached: boolean; target: string; locationId: string | null }) {
  const maxRtt = Math.max(1, ...hops.map((h) => h.rttMs ?? 0));
  let prev: number | null = null;
  const rows = hops.map((h, i) => {
    const delta: number | null = h.rttMs !== null && prev !== null ? h.rttMs - prev : null;
    if (h.rttMs !== null) prev = h.rttMs;
    return { h, delta, last: i === hops.length - 1 };
  });
  return (
    <div className="text-[13px]" role="table" aria-label="Hops">
      <div className={clsx(HOP_GRID, 'border-b border-zinc-800 px-4 py-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase')} role="row">
        <span>Hop</span>
        <span>Address</span>
        <span>Latency</span>
        <span className="text-right" title="Change from the previous hop that answered">
          Δ
        </span>
        <span className="text-right">Loss</span>
        <span>Probes</span>
      </div>
      <div className="relative">
        <span className="absolute top-4 bottom-4 left-[2.15rem] w-px bg-zinc-800" aria-hidden />
        <div className={clsx(HOP_GRID, 'relative px-4 py-2')} role="row">
          <span className="flex justify-center">
            <span className="flex size-6 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 text-zinc-400">
              <Server className="size-3" />
            </span>
          </span>
          {locationId ? <LocationTag id={locationId} className="text-xs" /> : <span className="text-xs text-zinc-400">Opsvorn</span>}
        </div>
        {rows.map(({ h, delta, last }) => {
          const tone = last && !reached ? 'lost' : hopTone(h);
          const meta = HOP_TONE_META[tone];
          const isTarget = last && reached;
          return (
            <div key={h.ttl} className={clsx(HOP_GRID, 'relative px-4 py-1.5 hover:bg-zinc-800/30')} role="row">
              <span className="flex justify-center">
                <span
                  title={meta.label}
                  className={clsx(
                    'tabular flex size-6 items-center justify-center rounded-full border bg-zinc-950 text-[10px] font-semibold',
                    meta.ring,
                    meta.text,
                    isTarget && 'border-emerald-500/70 bg-emerald-500/10',
                  )}
                >
                  {h.ttl}
                </span>
              </span>
              <div className="min-w-0">
                {h.ip ? (
                  <>
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-zinc-100">{h.name ?? h.ip}</span>
                      {isTarget && <Badge tone="emerald">Target</Badge>}
                    </div>
                    {h.name && <div className="truncate font-mono text-[11px] text-zinc-500">{h.ip}</div>}
                  </>
                ) : (
                  <div className="text-zinc-500" title="Firewalls and MPLS cores often do not answer traceroute probes; this is normal when later hops answer.">
                    <span className="font-mono">* * *</span>
                    <span className="ml-2 text-[11px] text-zinc-600">no reply</span>
                  </div>
                )}
                {last && !reached && <div className="text-[11px] text-rose-300/80">{target} did not answer</div>}
              </div>
              <div className="flex items-center gap-2">
                {h.rttMs !== null ? (
                  <>
                    <span className="block h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                      <span className={clsx('block h-full rounded-full', meta.dot)} style={{ width: `${Math.max(3, (h.rttMs / maxRtt) * 100)}%` }} />
                    </span>
                    <span className="tabular w-16 text-right text-xs text-zinc-200">{formatLatency(h.rttMs)}</span>
                  </>
                ) : (
                  <span className="text-xs text-zinc-600">—</span>
                )}
              </div>
              <span
                className={clsx(
                  'tabular text-right text-xs',
                  delta === null ? 'text-zinc-600' : delta >= 20 ? 'font-medium text-amber-300' : delta >= 0.5 ? 'text-zinc-400' : 'text-zinc-600',
                )}
              >
                {delta === null ? '' : delta >= 0.5 ? `+${formatLatency(delta)}` : delta <= -0.5 ? `−${formatLatency(-delta)}` : '±0'}
              </span>
              <span className={clsx('tabular text-right text-xs', h.lossPct >= 100 ? 'text-rose-300' : h.lossPct > 0 ? 'text-amber-300' : 'text-zinc-500')}>
                {h.ip ? formatLoss(h.lossPct) : ''}
              </span>
              <span className="tabular flex gap-1.5 font-mono text-[10px] text-zinc-500">
                {h.rtts.map((r, i) => (
                  <span key={i} className={r === null ? 'text-zinc-700' : undefined}>
                    {r === null ? '*' : r < 10 ? r.toFixed(1) : Math.round(r)}
                  </span>
                ))}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- runs

function RunResult({ run: r }: { run: PathRun }) {
  if (r.error && !r.hops.length) return <Badge tone="rose">Error</Badge>;
  return r.reached ? (
    <span className="inline-flex items-center gap-1 text-xs text-emerald-300">
      <CircleCheck className="size-3.5" /> Reached
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-xs text-rose-300">
      <CircleX className="size-3.5" /> Not reached
    </span>
  );
}

function RunsCard({ test: t, onOpen }: { test: PathTestDetail; onOpen: (r: PathRun) => void }) {
  const [onlyProblems, setOnlyProblems] = useState(false);
  const rows = onlyProblems ? t.runs.filter((r) => !r.reached || r.changed || (r.lossPct ?? 0) > 0) : t.runs;
  return (
    <SectionCard
      title="Recent runs"
      icon={<History />}
      bodyClassName="p-0"
      actions={
        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-zinc-400">
          <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} className="accent-accent-500" />
          Only failures, loss and route changes
        </label>
      }
    >
      {t.runs.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">No runs yet</p>
      ) : rows.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">Every recent run reached the target over the same route without loss.</p>
      ) : (
        <div className="max-h-[28rem] overflow-y-auto">
          <Table>
            <THead>
              <TH>Run</TH>
              <TH>Result</TH>
              <TH className="text-right">Latency</TH>
              <TH className="text-right">Loss</TH>
              <TH>Route</TH>
              <TH />
            </THead>
            <tbody>
              {rows.map((r) => (
                <TR key={r.id} onClick={() => onOpen(r)}>
                  <TD className="text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(r.ts)}>
                    <RelativeTime value={r.ts} />
                  </TD>
                  <TD>
                    <RunResult run={r} />
                  </TD>
                  <TD className="tabular text-right text-xs text-zinc-200">{formatLatency(r.latencyMs)}</TD>
                  <TD className={clsx('tabular text-right text-xs', (r.lossPct ?? 0) > 0 ? 'text-amber-300' : 'text-zinc-500')}>{formatLoss(r.lossPct)}</TD>
                  <TD>
                    <div className="flex items-center gap-2">
                      <HopStrip hops={r.hops} reached={r.reached} />
                      <span className="tabular text-[11px] text-zinc-500">{r.hopCount}</span>
                    </div>
                  </TD>
                  <TD className="text-right">
                    {r.changed && <Badge tone="violet">Route changed</Badge>}
                    {r.error && r.hops.length > 0 && !r.reached && <span className="ml-2 text-[11px] text-rose-300/70">{r.error}</span>}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </SectionCard>
  );
}

function RunDrawer({ run: r, target, locationId, onClose }: { run: PathRun | null; target: string; locationId: string | null; onClose: () => void }) {
  if (!r) return null;
  return (
    <Drawer
      open
      onClose={onClose}
      size="xl"
      title={
        <span className="flex items-center gap-2">
          Run <RelativeTime value={r.ts} />
          {r.changed && <Badge tone="violet">Route changed</Badge>}
        </span>
      }
      description={`${formatDateTime(r.ts)} · ${r.reached ? `reached ${target}` : `${target} not reached`} · ${formatLatency(r.latencyMs)} · ${formatLoss(r.lossPct)} loss`}
    >
      {r.error && (
        <Banner tone="rose" icon={<TriangleAlert />}>
          {r.error}
        </Banner>
      )}
      {r.hops.length === 0 ? (
        <EmptyState compact icon={<Waypoints />} title="No hops recorded" />
      ) : (
        <div className="overflow-hidden rounded-lg border border-zinc-800">
          <HopTable hops={r.hops} reached={r.reached} target={target} locationId={locationId} />
        </div>
      )}
    </Drawer>
  );
}

// ---------------------------------------------------------------- side cards

function DetailsCard({ test: t }: { test: PathTestDetail }) {
  const services = useServices();
  const service = services.data?.find((s) => s.id === t.serviceId);
  return (
    <SectionCard title="Details" icon={<Route />}>
      <DescriptionList
        items={[
          [
            'Target',
            <span className="inline-flex items-center gap-1.5 font-mono text-xs">
              {t.target}
              <CopyButton text={t.target} size="xs" />
            </span>,
          ],
          ['Schedule', `Every ${formatInterval(t.intervalSeconds)} · up to ${t.maxHops} hops`],
          t.nextRunAt && t.enabled && ['Next run', <RelativeTime value={t.nextRunAt} />],
          [
            'Paging',
            t.serviceId ? (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <Link to={`/services/${t.serviceId}`} className="text-accent-300 hover:text-accent-200">
                  {service?.name ?? 'Service'}
                </Link>
                <SeverityBadge severity={t.severity as Severity} />
                <span className="text-xs text-zinc-500">after 3 failed runs</span>
              </span>
            ) : (
              <span className="text-zinc-500">Not paged</span>
            ),
          ],
          Object.keys(t.tags).length > 0 && [
            'Tags',
            <span className="flex flex-wrap gap-1">
              {Object.entries(t.tags).map(([k, v]) => (
                <Badge key={k} tone="neutral">
                  {k}:{v}
                </Badge>
              ))}
            </span>,
          ],
          ['Created', formatDateTime(t.createdAt, { year: 'numeric' })],
        ]}
      />
    </SectionCard>
  );
}

function RouteHistory({ test: t }: { test: PathTestDetail }) {
  const current = t.paths[0];
  return (
    <SectionCard title="Routes seen" icon={<GitCompareArrows />} description={t.runs.length ? `Distinct routes in the last ${pluralize(t.runs.length, 'run')}` : undefined} bodyClassName="p-0">
      {t.paths.length === 0 ? (
        <p className="px-4 py-3 text-xs text-zinc-500">No routes recorded yet.</p>
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {t.paths.map((p, i) => (
            <li key={p.hash} className="px-4 py-2.5">
              <div className="flex items-center gap-2 text-xs">
                {i === 0 ? <Badge tone="emerald">Current</Badge> : <Badge tone="neutral">Earlier</Badge>}
                <span className="text-zinc-300">{p.hops.length} hops</span>
                <span className="text-zinc-500">
                  · {p.runs} run{p.runs === 1 ? '' : 's'}
                </span>
                <span className="ml-auto text-[11px] text-zinc-500" title={`${formatDateTime(p.firstSeen)} – ${formatDateTime(p.lastSeen)}`}>
                  <RelativeTime value={p.lastSeen} />
                </span>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-1 gap-y-0.5 font-mono text-[10.5px] leading-relaxed">
                {p.hops.map((ip, j) => {
                  const differs = i > 0 && current && current.hops[j] !== ip;
                  return (
                    <span key={j} className="inline-flex items-center gap-1">
                      {j > 0 && <span className="text-zinc-700">›</span>}
                      <span className={clsx(differs ? 'rounded bg-violet-500/15 px-0.5 text-violet-200' : ip ? 'text-zinc-400' : 'text-zinc-600')}>{ip ?? '*'}</span>
                    </span>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}
