import { clsx } from 'clsx';
import { ArrowRight, Gauge, GitCompareArrows, Lightbulb, Table2 } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import type { DbmInstance, DbmMonitor, DbmPlanChange, DbmQueryRow, DbmRecommendation } from '@shared/dbm';
import { SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import type { TimeRangeState } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesSeries } from '../../components/timeseries';
import { formatNumber } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { ChartCard } from '../apm/charts';
import { dbmApi, useDbmActivity } from './api';
import { Ago, caption, formatCount, formatMs, MONITOR_STATE, MonitorStateBadge, monitorPath, PctBar, planPath, queryPath, RecSeverityBadge, SqlLine, useDbmLink, waitColor } from './util';

export function MoreLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-200">
      {children} <ArrowRight className="size-3" />
    </Link>
  );
}

export function TopQueries({
  rows,
  className,
  instanceId,
  showInstance = true,
}: {
  rows: DbmQueryRow[];
  className?: string;
  /** Scopes the "All queries" link to one instance. */
  instanceId?: string;
  showInstance?: boolean;
}) {
  const navigate = useNavigate();
  const link = useDbmLink();
  return (
    <SectionCard
      title="Top queries"
      description="By total execution time"
      icon={<Gauge />}
      actions={<MoreLink to={link('/databases/queries', { instance: instanceId })}>All queries</MoreLink>}
      className={clsx('min-w-0', className)}
      bodyClassName=""
    >
      {rows.length ? (
        <Table>
          <THead>
            <TH>Query</TH>
            <TH className="text-right">Calls</TH>
            <TH className="text-right">Avg</TH>
            <TH className="w-32">Time share</TH>
          </THead>
          <tbody>
            {rows.map((q) => (
              <TR key={`${q.instanceId}:${q.signature}`} onClick={() => navigate(link(queryPath(q.signature), { instance: q.instanceId }))}>
                <TD className="w-full max-w-0">
                  <SqlLine sql={q.query} />
                  <div className="mt-0.5 truncate text-xs text-zinc-500">{caption(showInstance && q.instanceName, q.databases.join(', '), q.users.join(', '))}</div>
                </TD>
                <TD className="tabular text-right text-zinc-200">{formatNumber(q.calls)}</TD>
                <TD className="tabular text-right text-zinc-200">{formatMs(q.meanMs)}</TD>
                <TD className="w-36">
                  <div className="flex items-center gap-2">
                    <PctBar pct={q.pctTime} />
                    <span className="tabular w-11 shrink-0 text-right text-xs text-zinc-400">{q.pctTime.toFixed(q.pctTime < 10 ? 1 : 0)}%</span>
                  </div>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      ) : (
        <p className="px-4 py-8 text-center text-xs text-zinc-500">No statement metrics in this range yet.</p>
      )}
    </SectionCard>
  );
}

export function RecommendationsCard({
  recs,
  total,
  className,
  instanceId,
}: {
  recs: DbmRecommendation[];
  total: number;
  className?: string;
  instanceId?: string;
}) {
  const link = useDbmLink();
  return (
    <SectionCard
      title={`Open recommendations${total ? ` (${total})` : ''}`}
      icon={<Lightbulb />}
      actions={<MoreLink to={link('/databases/recommendations', { instance: instanceId })}>All</MoreLink>}
      className={clsx('min-w-0', className)}
      bodyClassName=""
    >
      {recs.length ? (
        <ul className="divide-y divide-zinc-800/60">
          {recs.slice(0, 6).map((r) => (
            <li key={r.id}>
              <Link to={link('/databases/recommendations', { focus: r.id })} className="block px-4 py-2.5 transition-colors hover:bg-zinc-800/25">
                <div className="flex items-center gap-2">
                  <RecSeverityBadge severity={r.severity} />
                  <span className="truncate text-[13px] text-zinc-100">{r.title}</span>
                </div>
                <div className="mt-1 truncate text-xs text-zinc-500">{caption(!instanceId && r.instanceName, r.why)}</div>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-8 text-center text-xs text-zinc-500">No open recommendations. Opsvorn checks indexes, bloat, cache, replication and wraparound every 5 minutes.</p>
      )}
    </SectionCard>
  );
}

export function costChange(c: Pick<DbmPlanChange, 'fromCost' | 'toCost'>) {
  if (!c.fromCost) return null;
  const ratio = c.toCost / c.fromCost;
  const up = ratio >= 1;
  const text = ratio >= 10 ? `${Math.round(ratio)}×` : ratio >= 1 ? `${ratio.toFixed(1)}×` : `${Math.round((1 - ratio) * 100)}% cheaper`;
  return <span className={clsx('tabular', up && ratio >= 1.5 ? 'text-rose-300' : up ? 'text-amber-300' : 'text-emerald-300')}>{up ? `${text} cost` : text}</span>;
}

export function PlanChangesCard({ changes, names }: { changes: DbmPlanChange[]; names?: Map<string, string> }) {
  const link = useDbmLink();
  return (
    <SectionCard title="Plan changes" description="Queries whose execution plan changed" icon={<GitCompareArrows />} className="min-w-0" bodyClassName="">
      {changes.length ? (
        <ul className="divide-y divide-zinc-800/60">
          {changes.slice(0, 6).map((c) => (
            <li key={`${c.toPlanId}:${c.at}`} className="px-4 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <Link to={link(queryPath(c.signature), { instance: c.instanceId })} className="min-w-0 flex-1 hover:opacity-80">
                  <SqlLine sql={c.query ?? c.signature} />
                </Link>
                <Ago ts={c.at} className="shrink-0 text-xs text-zinc-500" />
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-zinc-500">
                {names && (
                  <>
                    <span>{names.get(c.instanceId) ?? 'instance'}</span>
                    <span>·</span>
                  </>
                )}
                {costChange(c)}
                {c.toHottest && (
                  <>
                    <span>·</span>
                    <span className="truncate">
                      now <span className="text-zinc-300">{c.toHottest}</span>
                      {c.fromHottest && c.fromHottest !== c.toHottest && <span> (was {c.fromHottest})</span>}
                    </span>
                  </>
                )}
                <Link to={link(planPath(c.toPlanId))} className="ml-auto text-accent-300 hover:text-accent-200">
                  View plan
                </Link>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-8 text-center text-xs text-zinc-500">No query changed its execution plan in this range.</p>
      )}
    </SectionCard>
  );
}

const STATE_ORDER = { alert: 0, error: 1, changed: 2, no_data: 3, learning: 4, ok: 5 } as const;

/** Monitors that need attention first, then by name. */
export function sortMonitors(monitors: DbmMonitor[]): DbmMonitor[] {
  return [...monitors].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.name.localeCompare(b.name));
}

export function MonitorsCard({ monitors, instanceId }: { monitors: DbmMonitor[]; instanceId?: string }) {
  const link = useDbmLink();
  const sorted = useMemo(() => sortMonitors(monitors), [monitors]);
  return (
    <SectionCard
      title="Data monitors"
      description="Freshness, volume, schema and null rates of your tables"
      icon={<Table2 />}
      actions={<MoreLink to={link('/databases/monitors', { instance: instanceId })}>All</MoreLink>}
      className="min-w-0"
      bodyClassName=""
    >
      {sorted.length ? (
        <ul className="divide-y divide-zinc-800/60">
          {sorted.slice(0, 6).map((m) => (
            <li key={m.id}>
              <Link to={link(monitorPath(m.id))} className="flex items-start gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/25">
                <MonitorStateBadge state={m.state} className="mt-px w-[5.5rem] justify-center" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] text-zinc-100">{m.name}</div>
                  <div className="mt-0.5 truncate text-xs text-zinc-500">{m.lastMessage ?? 'Not checked yet'}</div>
                </div>
                <Ago ts={m.lastCheckedAt} className="shrink-0 text-xs text-zinc-500" />
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-8 text-center text-xs text-zinc-500">
          Watch tables for freshness, volume, schema changes and null rates.{' '}
          <Link to={link('/databases/monitors', { new: 1, instance: instanceId })} className="text-accent-300 hover:text-accent-200">
            Create a data monitor
          </Link>
        </p>
      )}
    </SectionCard>
  );
}

/** Average active sessions by wait group: the database load. */
export function LoadChart({ instance, range }: { instance: DbmInstance; range: TimeRangeState }) {
  const activity = useDbmActivity({ instanceId: instance.id, from: range.from, to: range.to });
  const link = useDbmLink();
  const series = useMemo<TimeseriesSeries[]>(
    () => (activity.data?.series ?? []).map((s) => ({ key: s.key, label: s.key, points: s.points, color: waitColor(s.key) })),
    [activity.data],
  );
  const avg = useMemo(() => {
    let sum = 0;
    let n = 0;
    const buckets = new Map<number, number>();
    for (const s of activity.data?.series ?? []) for (const [t, v] of s.points) if (v !== null) buckets.set(t, (buckets.get(t) ?? 0) + v);
    for (const v of buckets.values()) {
      sum += v;
      n++;
    }
    return n ? sum / n : null;
  }, [activity.data]);
  return (
    <ChartCard
      title={
        <Link to={link('/databases/activity', { instance: instance.id })} className="hover:text-accent-300">
          Database load · {instance.name}
        </Link>
      }
      value={avg === null ? 'Average active sessions by wait event' : `${avg.toFixed(2)} average active sessions, by wait event`}
    >
      <TimeseriesChart
        series={series}
        type="bars"
        stacked
        height={160}
        from={range.from}
        to={range.to}
        onZoom={range.setAbsolute}
        syncId="dbm-load"
        loading={activity.isLoading}
        format={formatCount}
        emptyLabel={activity.data?.connections.some((p) => p[1] !== null) ? 'No active sessions in this range: the server was idle' : 'No session samples in this range'}
      />
    </ChartCard>
  );
}

const BANNER_TONE = {
  rose: 'border-rose-500/30 bg-rose-500/[0.06] [&>svg]:text-rose-400',
  amber: 'border-amber-500/30 bg-amber-500/[0.06] [&>svg]:text-amber-400',
  sky: 'border-sky-500/30 bg-sky-500/[0.05] [&>svg]:text-sky-400',
  violet: 'border-violet-500/30 bg-violet-500/[0.06] [&>svg]:text-violet-400',
  emerald: 'border-emerald-500/25 bg-emerald-500/[0.04] [&>svg]:text-emerald-400',
  neutral: 'border-zinc-700/70 bg-zinc-900/60 [&>svg]:text-zinc-400',
};

export type BannerTone = keyof typeof BANNER_TONE;

/** A full-width notice above a page's content. */
export function Banner({ tone, icon, title, action, children }: { tone: BannerTone; icon: ReactNode; title: ReactNode; action?: ReactNode; children?: ReactNode }) {
  return (
    <div className={clsx('flex items-start gap-3 rounded-xl border px-4 py-3 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0', BANNER_TONE[tone])}>
      {icon}
      <div className="min-w-0 flex-1 text-xs leading-relaxed text-zinc-300">
        <div className="mb-0.5 text-[13px] font-medium text-zinc-100">{title}</div>
        {children}
      </div>
      {action}
    </div>
  );
}

/** Runs the check now and toasts its outcome. */
export function useMonitorRun(monitor: Pick<DbmMonitor, 'id' | 'name'>) {
  return useAction(() => dbmApi.runMonitor(monitor.id), {
    invalidate: [['dbm']],
    onSuccess: ({ result }) => {
      const text = `${monitor.name}: ${MONITOR_STATE[result.state].label}${result.message ? ` · ${result.message}` : ''}`;
      if (result.state === 'alert' || result.state === 'error') toast.error(text);
      else toast.success(text);
    },
  });
}
