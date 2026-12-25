import { AlertTriangle, Database, MoreHorizontal, Pause, Pencil, Play, PlugZap, RefreshCw, ServerCog, ShieldCheck, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { DbmInstance, DbmInstanceMetrics, DbmTestResult, Point } from '@shared/dbm';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat } from '../../components/data';
import { LocationTag } from '../../components/location';
import { Menu, Modal } from '../../components/overlay';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesSeries } from '../../components/timeseries';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatDateTime, formatNumber } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { ChartCard } from '../apm/charts';
import { dbmApi, useDbmInstance, useDbmMetrics, useDbmMonitors, useDbmPlanChanges, useDbmQueries, useDbmRecommendations } from './api';
import { ChecksList, InstanceForm, TestResult } from './InstanceForm';
import { Banner, LoadChart, MonitorsCard, PlanChangesCard, RecommendationsCard, TopQueries } from './parts';
import { Ago, caption, DBM_RANGE, DbmNav, formatCount, formatMs, formatPct1, formatRate, formatSessions, InstanceStatusBadge, RoleBadge, useDbmLink } from './util';

export default function InstanceDetail() {
  const { id } = useParams<{ id: string }>();
  const range = useTimeRange(DBM_RANGE);
  const instance = useDbmInstance(id);
  const link = useDbmLink();
  useDocumentTitle(instance.data ? `${instance.data.name} · Database Monitoring` : 'Instance · Database Monitoring');
  const back = { to: link('/databases/instances'), label: 'Instances' };
  if (instance.isLoading) return <LoadingState />;
  if (instance.error || !instance.data) {
    const missing = instance.error instanceof ApiError && instance.error.status === 404;
    return (
      <>
        <PageHeader title="Instance" back={back} />
        <Card>
          {missing ? (
            <EmptyState
              icon={<Database />}
              title="Instance not found"
              description="It may have been deleted."
              action={
                <ButtonLink to={back.to} size="sm">
                  All instances
                </ButtonLink>
              }
            />
          ) : (
            <ErrorState error={instance.error} onRetry={() => void instance.refetch()} />
          )}
        </Card>
      </>
    );
  }
  return <Body i={instance.data} range={range} back={back} />;
}

function Body({ i, range, back }: { i: DbmInstance; range: TimeRangeState; back: { to: string; label: string } }) {
  const link = useDbmLink();
  const [editing, setEditing] = useState(false);
  const [test, setTest] = useState<DbmTestResult | null>(null);
  const queries = useDbmQueries({ instanceId: i.id, from: range.from, to: range.to, sort: 'total', limit: 8 });
  const recs = useDbmRecommendations({ instanceId: i.id, status: 'open' });
  const changes = useDbmPlanChanges({ instanceId: i.id, from: range.from, to: range.to, limit: 6 });
  const monitors = useDbmMonitors({ instanceId: i.id });
  const s = i.summary;

  return (
    <>
      <PageHeader
        icon={<Database />}
        back={back}
        title={
          <span className="flex flex-wrap items-center gap-2">
            {i.name}
            <InstanceStatusBadge status={i.status} />
            <RoleBadge instance={i} />
            {i.env && <Badge tone="slate">{i.env}</Badge>}
          </span>
        }
        meta={
          <span className="text-xs text-zinc-500">
            {caption(
              <span className="font-mono">
                {i.username ? `${i.username}@` : ''}
                {i.host}:{i.port}/{i.database}
              </span>,
              i.locationId && <LocationTag id={i.locationId} />,
              i.version && `PostgreSQL ${i.version}`,
              i.serviceId && i.serviceName && (
                <Link to={`/services/${i.serviceId}`} className="text-zinc-400 hover:text-zinc-200">
                  {i.serviceName}
                </Link>
              ),
              ...Object.entries(i.tags).map(([k, v]) => `${k}:${v}`),
              <>
                collected <Ago ts={i.lastCollectedAt} fallback="never" />
              </>,
            )}
          </span>
        }
        actions={
          <>
            <Actions i={i} onEdit={() => setEditing(true)} onTest={setTest} />
            <TimeRangePicker value={range} />
          </>
        }
      />
      <DbmNav />
      <div className="space-y-5">
        <StatusBanner i={i} onTest={setTest} />

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
          <Stat label="Queries / s" value={formatRate(s?.qps, '')} sub="last 15 minutes" to={link('/databases/queries', { instance: i.id })} />
          <Stat label="Average latency" value={formatMs(s?.meanMs)} sub="per statement execution" />
          <Stat label="Transactions / s" value={formatRate(s?.tps, '')} />
          <Stat
            label="Connections"
            value={s?.connections === null || s?.connections === undefined ? '—' : formatNumber(s.connections)}
            tone={s?.connections && s.maxConnections && s.connections / s.maxConnections > 0.85 ? 'rose' : 'neutral'}
            sub={s?.maxConnections ? `of ${formatNumber(s.maxConnections)} · ${formatSessions(s.activeSessions ?? 0)} active` : undefined}
            to={link('/databases/activity', { instance: i.id })}
          />
          <Stat label="Cache hit" value={formatPct1(s?.cacheHitPct)} tone={s?.cacheHitPct !== null && s?.cacheHitPct !== undefined && s.cacheHitPct < 95 ? 'amber' : 'neutral'} sub="shared buffers" />
          {i.info?.isReplica ? (
            <Stat label="Replication lag" value={formatMs(s?.replicationLagMs)} tone={(s?.replicationLagMs ?? 0) > 30_000 ? 'rose' : 'neutral'} sub="behind the primary" />
          ) : (
            <Stat
              label="Recommendations"
              value={formatNumber(s?.openRecommendations ?? 0)}
              tone={s?.openRecommendations ? 'amber' : 'neutral'}
              sub={s?.alertingMonitors ? `${s.alertingMonitors} data monitor${s.alertingMonitors === 1 ? '' : 's'} alerting` : 'open'}
              to={link('/databases/recommendations', { instance: i.id })}
            />
          )}
        </div>

        {i.enabled && <LoadChart instance={i} range={range} />}
        <MetricCharts i={i} range={range} />

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
          <TopQueries rows={queries.data?.rows ?? []} instanceId={i.id} showInstance={false} className="xl:col-span-3" />
          <RecommendationsCard recs={recs.data ?? []} total={recs.data?.length ?? 0} instanceId={i.id} className="xl:col-span-2" />
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <PlanChangesCard changes={changes.data ?? []} />
          <MonitorsCard monitors={monitors.data ?? []} instanceId={i.id} />
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <SectionCard
            title="Setup checks"
            icon={<ShieldCheck />}
            description="Re-run every 10 minutes while Opsvorn collects, and after a reconnect"
            className="min-w-0"
          >
            {i.checks.length ? <ChecksList checks={i.checks} /> : <p className="text-xs text-zinc-500">Checks run on the first successful connection.</p>}
          </SectionCard>
          <ServerInfo i={i} />
        </div>
      </div>

      <InstanceForm open={editing} instance={i} onClose={() => setEditing(false)} />
      <Modal open={!!test} onClose={() => setTest(null)} size="lg" icon={<PlugZap />} title={`Connection test · ${i.name}`}>
        {test && <TestResult result={test} />}
      </Modal>
    </>
  );
}

function Actions({ i, onEdit, onTest }: { i: DbmInstance; onEdit: () => void; onTest: (r: DbmTestResult) => void }) {
  const responder = useCan('responder');
  const admin = useCan('admin');
  const navigate = useNavigate();
  const collect = useAction(() => dbmApi.collect(i.id), {
    invalidate: [['dbm']],
    onSuccess: (r) => {
      if (!r.ok) toast.error(r.error ?? 'Collection failed');
      else if (r.recommendationsError) toast.info(`Collected; recommendations failed: ${r.recommendationsError}`);
      else toast.success('Collected');
    },
  });
  const test = useAction(() => dbmApi.testInstance(i.id), {
    silent: true,
    onSuccess: onTest,
    onError: (e) => onTest({ ok: false, latencyMs: null, error: errorMessage(e), info: null, checks: [] }),
  });
  const toggle = useAction(() => dbmApi.updateInstance(i.id, { enabled: !i.enabled }), {
    invalidate: [['dbm']],
    success: i.enabled ? 'Collection paused' : 'Collection resumed',
  });
  // Only lists: refetching this instance after it is gone would flash a 404.
  const remove = useAction(() => dbmApi.deleteInstance(i.id), {
    invalidate: [
      ['dbm', 'instances'],
      ['dbm', 'overview'],
      ['dbm', 'monitors'],
    ],
    success: `${i.name} deleted`,
    onSuccess: () => navigate('/databases/instances'),
  });
  const confirmDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete ${i.name}?`,
      message: 'This deletes its query metrics, samples, plans, recommendations and data monitors. The database itself is not touched.',
      confirmLabel: 'Delete instance',
      danger: true,
      typeToConfirm: i.name,
    });
    if (ok) remove.mutate();
  };
  if (!responder) return null;
  return (
    <>
      {i.enabled && (
        <Button size="sm" icon={<RefreshCw />} loading={collect.isPending} onClick={() => collect.mutate()}>
          Collect now
        </Button>
      )}
      <Button size="sm" icon={<PlugZap />} loading={test.isPending} onClick={() => test.mutate()}>
        Test
      </Button>
      {admin && (
        <Menu
          trigger={({ toggle: open, open: isOpen }) => (
            <Button size="sm" icon={<MoreHorizontal />} onClick={open} aria-expanded={isOpen} aria-label="More actions" loading={toggle.isPending || remove.isPending} />
          )}
          items={[
            { label: 'Edit', icon: <Pencil />, onClick: onEdit },
            { label: i.enabled ? 'Pause collection' : 'Resume collection', icon: i.enabled ? <Pause /> : <Play />, onClick: () => toggle.mutate() },
            'divider',
            { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void confirmDelete() },
          ]}
        />
      )}
    </>
  );
}

function StatusBanner({ i, onTest }: { i: DbmInstance; onTest: (r: DbmTestResult) => void }) {
  const admin = useCan('admin');
  const resume = useAction(() => dbmApi.updateInstance(i.id, { enabled: true }), { invalidate: [['dbm']], success: 'Collection resumed' });
  const test = useAction(() => dbmApi.testInstance(i.id), { onSuccess: onTest });
  if (!i.enabled) {
    return (
      <Banner tone="neutral" icon={<Pause />} title="Collection is paused" action={admin && <Button size="xs" icon={<Play />} loading={resume.isPending} onClick={() => resume.mutate()}>Resume</Button>}>
        History is kept. Data monitors on this instance are paused too.
      </Banner>
    );
  }
  if (i.lastError && (i.status === 'error' || i.status === 'degraded')) {
    const retry = i.backoffUntil && i.backoffUntil > Date.now() ? i.backoffUntil : null;
    return (
      <Banner
        tone={i.status === 'error' ? 'rose' : 'amber'}
        icon={<AlertTriangle />}
        title={i.status === 'error' ? `Opsvorn cannot reach ${i.name}` : `Some collectors fail on ${i.name}`}
        action={
          <Button size="xs" icon={<PlugZap />} loading={test.isPending} onClick={() => test.mutate()}>
            Test connection
          </Button>
        }
      >
        <span className="font-mono break-words">{i.lastError}</span>
        <span className="mt-1 block text-zinc-400">
          {caption(
            i.failures > 1 && `${i.failures} failures in a row`,
            retry && (
              <>
                next attempt <span title={formatDateTime(retry)}>{formatDateTime(retry, { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</span>
              </>
            ),
          )}
        </span>
      </Banner>
    );
  }
  if (i.status === 'pending') {
    return (
      <Banner tone="sky" icon={<RefreshCw />} title="Waiting for the first collection">
        Sessions are sampled every 10 seconds and query metrics every minute; charts fill in as data arrives.
      </Banner>
    );
  }
  return null;
}

// ------------------------------------------------------------------------------------------ charts

function MetricCharts({ i, range }: { i: DbmInstance; range: TimeRangeState }) {
  const metrics = useDbmMetrics(i.id, range);
  const m = metrics.data;
  const max = i.info?.maxConnections ?? i.summary?.maxConnections ?? null;
  const statementsOff = i.info ? !i.info.statementsEnabled : false;
  // Lines are drawn without dots, so a series needs two points to show; bars of 0 draw nothing.
  const drawable = (s: TimeseriesSeries, bars: boolean) =>
    bars ? s.points.some((p) => p[1] !== null && p[1] !== 0) : s.points.filter((p) => p[1] !== null).length >= 2;
  const justAdded = Date.now() - i.createdAt < 15 * 60_000;
  const collecting = 'Collecting: the chart fills in over the next few minutes';
  const chart = (series: TimeseriesSeries[], format: (v: number) => string, extra: Partial<Parameters<typeof TimeseriesChart>[0]> = {}, keepEmpty = false) => (
    <TimeseriesChart
      series={keepEmpty ? series : series.filter((s) => drawable(s, extra.type === 'bars'))}
      height={150}
      from={range.from}
      to={range.to}
      onZoom={range.setAbsolute}
      syncId="dbm-instance"
      loading={metrics.isLoading}
      format={format}
      {...(justAdded ? { emptyLabel: collecting } : {})}
      {...extra}
    />
  );
  const pts = (key: string): Point[] => m?.series[key] ?? [];
  const rate = (v: number) => formatRate(v, '');
  // A few deadlocks would vanish on the temp-bytes axis, so they are drawn as markers instead.
  const deadlockBuckets = pts('deadlocks').filter((p): p is [number, number] => p[1] !== null && p[1] > 0);
  const deadlocks = deadlockBuckets.reduce((a, p) => a + p[1], 0);
  // An area (not bars) keeps the markers visible; a range without spills shows the empty label, not a flat line.
  const temp: TimeseriesSeries = { key: 'temp', label: 'Temp bytes / s', points: pts('tempBytes'), color: '#fb923c' };
  const showTemp = deadlocks > 0 || (drawable(temp, true) && drawable(temp, false));
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
      <ChartCard title="Throughput" value={latest(m, 'qps', (v) => `${rate(v)} queries/s`)}>
        {chart(
          [
            { key: 'qps', label: 'Queries / s', points: pts('qps'), color: '#818cf8' },
            { key: 'tps', label: 'Transactions / s', points: pts('tps'), color: '#2dd4bf' },
            { key: 'rollbacks', label: 'Rollbacks / s', points: pts('rollbacks'), color: '#fb7185' },
          ],
          rate,
        )}
      </ChartCard>
      <ChartCard title="Average query latency" value={latest(m, 'meanMs', formatMs)}>
        {chart([{ key: 'mean', label: 'Average latency', points: pts('meanMs'), color: '#38bdf8' }], formatMs, statementsOff ? { emptyLabel: 'Needs pg_stat_statements' } : {})}
      </ChartCard>
      <ChartCard title="Sessions" value={max ? `max_connections = ${formatNumber(max)}` : undefined}>
        {chart(
          [
            { key: 'connections', label: 'Connections', points: pts('connections'), color: '#a78bfa' },
            { key: 'active', label: 'Active', points: pts('activeSessions'), color: '#34d399' },
          ],
          formatCount,
          max ? { thresholds: [{ value: max, label: 'max_connections', color: '#fb7185', extendDomain: false }] } : {},
        )}
      </ChartCard>
      <ChartCard title="Buffer cache hit ratio" value={latest(m, 'cacheHitPct', formatPct1)}>
        {chart([{ key: 'hit', label: 'Cache hit', points: pts('cacheHitPct'), color: '#34d399' }], formatPct1)}
      </ChartCard>
      <ChartCard title="Rows / s">
        {chart(
          [
            { key: 'fetched', label: 'Fetched', points: pts('rowsFetched'), color: '#818cf8' },
            { key: 'written', label: 'Inserted, updated, deleted', points: pts('rowsWritten'), color: '#fbbf24' },
          ],
          rate,
          { type: 'area' },
        )}
      </ChartCard>
      {i.info?.isReplica ? (
        <ChartCard title="Replication lag" value={latest(m, 'replicationLagMs', formatMs)}>
          {chart([{ key: 'lag', label: 'Replay lag', points: pts('replicationLagMs'), color: '#f472b6' }], formatMs, { type: 'area' })}
        </ChartCard>
      ) : (
        <ChartCard
          title="Temp files and deadlocks"
          value={
            deadlocks ? (
              <span className="text-rose-300">
                {formatNumber(deadlocks)} {deadlocks === 1 ? 'deadlock' : 'deadlocks'} in this range (dashed lines)
              </span>
            ) : (
              'Spills to disk when sorts and hashes exceed work_mem'
            )
          }
        >
          {chart(
            showTemp ? [temp] : [],
            formatBytes,
            {
              type: 'area',
              markers: deadlockBuckets.map(([at]) => ({ at, label: '', color: '#fb7185' })),
              emptyLabel: justAdded && !drawable(temp, false) ? collecting : 'No temp files or deadlocks',
            },
            true,
          )}
        </ChartCard>
      )}
    </div>
  );
}

function latest(m: DbmInstanceMetrics | undefined, key: string, format: (v: number) => string): string | undefined {
  const pts = m?.series[key];
  if (!pts) return undefined;
  for (let k = pts.length - 1; k >= 0; k--) {
    const v = pts[k]![1];
    if (v !== null) return `now ${format(v)}`;
  }
  return undefined;
}

// ------------------------------------------------------------------------------------------ server

function uptime(startedAt: number | null): string | null {
  if (!startedAt) return null;
  const sec = Math.max(0, (Date.now() - startedAt) / 1000);
  const d = Math.floor(sec / 86_400);
  const h = Math.floor((sec % 86_400) / 3600);
  const min = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${min}m` : `${min}m`;
}

function ServerInfo({ i }: { i: DbmInstance }) {
  const info = i.info;
  const settings = useMemo(() => Object.entries(info?.settings ?? {}).sort(([a], [b]) => a.localeCompare(b)), [info]);
  const [all, setAll] = useState(false);
  if (!info) {
    return (
      <SectionCard title="Server" icon={<ServerCog />} className="min-w-0">
        <p className="text-xs text-zinc-500">Server details appear after the first successful connection.</p>
      </SectionCard>
    );
  }
  const shownSettings = all ? settings : settings.slice(0, 8);
  return (
    <SectionCard title="Server" icon={<ServerCog />} className="min-w-0">
      <DescriptionList
        items={[
          ['Version', `PostgreSQL ${info.version}`],
          ['Role', info.isReplica ? 'Streaming replica (read only)' : 'Primary'],
          info.startedAt ? ['Up for', <span title={formatDateTime(info.startedAt)}>{uptime(info.startedAt)}</span>] : null,
          ['Connections', `${formatNumber(info.maxConnections)} max, ${formatNumber(info.reservedConnections)} reserved for superusers`],
          ['Signed in as', <span className="font-mono">{info.user} on {info.database}</span>],
          ['Monitoring role', info.monitorRole ? 'pg_monitor (sees every session and query)' : <span className="text-amber-300">Missing pg_monitor: other users' queries are hidden</span>],
          ['pg_stat_statements', info.statementsEnabled ? 'Enabled' : <span className="text-amber-300">{info.statementsError ?? 'Not enabled'}</span>],
          ['Explain helper', info.explainFunction ? 'opsvorn.explain_statement installed' : <span className="text-zinc-400">Not installed (plans use the sampled text)</span>],
          ['Databases', info.databases.join(', ') || '—'],
          ['Extensions', info.extensions.join(', ') || '—'],
        ]}
      />
      {settings.length > 0 && (
        <div className="mt-4 border-t border-zinc-800/70 pt-3">
          <div className="mb-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Settings</div>
          <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 font-mono text-xs">
            {shownSettings.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="truncate text-zinc-500">{k}</dt>
                <dd className="text-right text-zinc-200">{v}</dd>
              </div>
            ))}
          </dl>
          {settings.length > 8 && (
            <button type="button" className="mt-2 text-xs text-accent-300 hover:text-accent-200" onClick={() => setAll((v) => !v)}>
              {all ? 'Show fewer' : `Show all ${settings.length} settings`}
            </button>
          )}
        </div>
      )}
    </SectionCard>
  );
}
