import { clsx } from 'clsx';
import { Activity as ActivityIcon, Database, Gauge, Lightbulb, ShieldCheck, Timer } from 'lucide-react';
import { useMemo } from 'react';
import { useNavigate } from 'react-router';
import type { DbmInstance, DbmOverview } from '@shared/dbm';
import { PageHeader, QueryState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { Card } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { Sparkline } from '../apm/util';
import { useDbmOverview } from './api';
import { LoadChart, MonitorsCard, MoreLink, PlanChangesCard, RecommendationsCard, TopQueries } from './parts';
import {
  AddDatabaseButton,
  Ago,
  caption,
  ConnUse,
  DBM_RANGE,
  DbmNav,
  formatMs,
  formatPct1,
  formatRate,
  formatSessions,
  InstanceDot,
  instancePath,
  NoInstances,
  RoleBadge,
  useDbmLink,
} from './util';

export default function Overview() {
  useDocumentTitle('Database Monitoring');
  const range = useTimeRange(DBM_RANGE);
  const overview = useDbmOverview(range);
  return (
    <>
      <PageHeader
        icon={<Database />}
        title="Database Monitoring"
        description="Query performance, live sessions and wait events, explain plans, tuning recommendations and data quality monitors for PostgreSQL."
        actions={
          <>
            <AddDatabaseButton />
            <TimeRangePicker value={range} />
          </>
        }
      />
      <DbmNav />
      <QueryState query={overview}>
        {(data) =>
          data.instances.length ? (
            <OverviewBody data={data} range={range} />
          ) : (
            <Card>
              <NoInstances />
            </Card>
          )
        }
      </QueryState>
    </>
  );
}

function OverviewBody({ data, range }: { data: DbmOverview; range: TimeRangeState }) {
  const t = data.totals;
  const link = useDbmLink();
  const names = useMemo(() => new Map(data.instances.map((i) => [i.id, i.name])), [data.instances]);
  const unhealthy = t.instances - t.healthy;
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        <Stat
          label="Instances"
          value={`${t.healthy}/${t.instances}`}
          icon={<Database />}
          tone={unhealthy ? 'amber' : 'neutral'}
          to={link('/databases/instances')}
          sub={unhealthy ? `${unhealthy} need${unhealthy === 1 ? 's' : ''} attention` : 'all healthy'}
        />
        <Stat label="Queries / s" value={formatRate(t.qps, '')} icon={<Gauge />} to={link('/databases/queries')} sub="last 15 minutes" />
        <Stat label="Average latency" value={formatMs(t.meanMs)} icon={<Timer />} to={link('/databases/queries', { sort: 'mean' })} sub="per statement execution" />
        <Stat label="Active sessions" value={formatSessions(t.activeSessions)} icon={<ActivityIcon />} to={link('/databases/activity')} sub="average, last 15 minutes" />
        <Stat
          label="Recommendations"
          value={formatNumber(t.openRecommendations)}
          icon={<Lightbulb />}
          tone={t.criticalRecommendations ? 'rose' : t.openRecommendations ? 'amber' : 'neutral'}
          to={link('/databases/recommendations')}
          sub={t.criticalRecommendations ? `${t.criticalRecommendations} critical` : t.openRecommendations ? 'open' : 'nothing to fix'}
        />
        <Stat
          label="Monitors alerting"
          value={formatNumber(t.alertingMonitors)}
          icon={<ShieldCheck />}
          tone={t.alertingMonitors ? 'rose' : 'neutral'}
          to={link('/databases/monitors')}
          sub={`of ${formatNumber(t.monitors)} monitor${t.monitors === 1 ? '' : 's'}`}
        />
      </div>

      <LoadCharts instances={data.instances} range={range} />

      <InstancesCard instances={data.instances} />

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
        <TopQueries rows={data.topQueries} className="xl:col-span-3" />
        <RecommendationsCard recs={data.recommendations} total={t.openRecommendations} className="xl:col-span-2" />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <PlanChangesCard changes={data.planChanges} names={names} />
        <MonitorsCard monitors={data.monitors} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ load

/** Average active sessions by wait group for the busiest instances (database load). */
function LoadCharts({ instances, range }: { instances: DbmInstance[]; range: TimeRangeState }) {
  const busiest = useMemo(
    () =>
      instances
        .filter((i) => i.enabled)
        .sort((a, b) => (b.summary?.activeSessions ?? 0) - (a.summary?.activeSessions ?? 0) || a.name.localeCompare(b.name))
        .slice(0, 4),
    [instances],
  );
  if (!busiest.length) return null;
  return (
    <div className={clsx('grid grid-cols-1 gap-4', busiest.length > 1 && 'lg:grid-cols-2')}>
      {busiest.map((i) => (
        <LoadChart key={i.id} instance={i} range={range} />
      ))}
    </div>
  );
}


// ------------------------------------------------------------------------------------------ instances

function InstancesCard({ instances }: { instances: DbmInstance[] }) {
  const navigate = useNavigate();
  const link = useDbmLink();
  return (
    <SectionCard title="Instances" icon={<Database />} actions={<MoreLink to={link('/databases/instances')}>Manage</MoreLink>} bodyClassName="">
      <Table>
        <THead>
          <TH>Instance</TH>
          <TH>Role</TH>
          <TH>Queries / s</TH>
          <TH className="text-right">Avg latency</TH>
          <TH className="text-right">Active</TH>
          <TH>Connections</TH>
          <TH className="text-right">Cache hit</TH>
          <TH className="text-right">Repl. lag</TH>
          <TH className="text-right">Recs</TH>
          <TH className="text-right">Collected</TH>
        </THead>
        <tbody>
          {instances.map((i) => {
            const s = i.summary;
            return (
              <TR key={i.id} onClick={() => navigate(link(instancePath(i.id)))}>
                <TD className="w-full max-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <InstanceDot status={i.status} />
                    <div className="min-w-0">
                      <div className="truncate font-medium text-zinc-100">{i.name}</div>
                      <div className="truncate text-xs text-zinc-500">
                        {caption(`${i.host}:${i.port}/${i.database}`, i.version && `PostgreSQL ${i.version}`, i.serviceName)}
                      </div>
                    </div>
                  </div>
                </TD>
                <TD>
                  <RoleBadge instance={i} />
                </TD>
                <TD>
                  <div className="flex items-center gap-2">
                    {s?.qps != null ? <Sparkline points={s.qpsSpark} width={80} height={20} /> : <span className="w-20" />}
                    <span className="tabular text-zinc-200">{formatRate(s?.qps, '')}</span>
                  </div>
                </TD>
                <TD className="tabular text-right text-zinc-200">{formatMs(s?.meanMs)}</TD>
                <TD className="tabular text-right text-zinc-200">{formatSessions(s?.activeSessions)}</TD>
                <TD>
                  <ConnUse connections={s?.connections} max={s?.maxConnections} />
                </TD>
                <TD className={clsx('tabular text-right', s?.cacheHitPct !== null && s?.cacheHitPct !== undefined && s.cacheHitPct < 95 ? 'text-amber-300' : 'text-zinc-200')}>
                  {formatPct1(s?.cacheHitPct)}
                </TD>
                <TD className="tabular text-right text-zinc-200">{i.info?.isReplica ? formatMs(s?.replicationLagMs) : <span className="text-zinc-600">—</span>}</TD>
                <TD className="tabular text-right">{s?.openRecommendations ? <span className="text-amber-300">{s.openRecommendations}</span> : <span className="text-zinc-600">0</span>}</TD>
                <TD className="text-right text-xs whitespace-nowrap text-zinc-500">
                  <Ago ts={i.lastCollectedAt} fallback={i.status === 'paused' ? 'paused' : 'never'} />
                </TD>
              </TR>
            );
          })}
        </tbody>
      </Table>
    </SectionCard>
  );
}

