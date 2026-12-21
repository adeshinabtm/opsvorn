// App overview: release health for the selected range (crash-free sessions and users, crashes and
// ANRs over time), the top crash issues, version adoption with health badges and the mobile vitals.
import { HEALTH, type MobileApp, type MobileAppsResponse, type MobileOverview, type VitalRow } from '@shared/mobile';
import { clsx } from 'clsx';
import { ArrowRight, Bug, FileWarning, Gauge, Rocket, Snowflake, Timer, UsersRound } from 'lucide-react';
import { Link } from 'react-router';
import { EmptyState, QueryState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { TimeseriesChart } from '../../components/timeseries';
import { ButtonLink, Card } from '../../components/ui';
import { formatCompact, formatMs, formatNumber, formatPct, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useMobileOverview } from './api';
import {
  AppRoute,
  CrashKindBadge,
  crashFreeText,
  crashFreeTone,
  Delta,
  formatCrashFree,
  HealthBadgeView,
  issueHref,
  MobileHeader,
  ShareBar,
  Sparkline,
  useMobileHref,
  useMobileQuery,
} from './common';

export default function MobileOverviewPage() {
  return <AppRoute>{(app, data) => <Overview app={app} data={data} />}</AppRoute>;
}

function Overview({ app, data: apps }: { app: MobileApp; data: MobileAppsResponse }) {
  useDocumentTitle(`${app.name} · Mobile`);
  const { range, query } = useMobileQuery('7d');
  const overview = useMobileOverview(app.id, query);
  const versions = overview.data?.versions.map((v) => v.version) ?? [];
  return (
    <div>
      <MobileHeader tab="overview" app={app} apps={apps.apps} range={range} versions={versions} />
      {!app.lastEventAt ? (
        <Card>
          <EmptyState
            icon={<Rocket />}
            title="Waiting for the first session"
            description="Point the app's SDK at Opsvorn with its client token. Sessions, crashes and vitals appear here within seconds."
            action={
              <ButtonLink to={`/mobile/${encodeURIComponent(app.id)}/setup`} variant="primary">
                Open the setup guide
              </ButtonLink>
            }
          />
        </Card>
      ) : (
        <QueryState query={overview}>{(data) => <OverviewBody app={app} data={data} from={range.from} to={range.to} onZoom={range.setAbsolute} />}</QueryState>
      )}
    </div>
  );
}

function OverviewBody({ app, data, from, to, onZoom }: { app: MobileApp; data: MobileOverview; from: number; to: number; onZoom: (from: number, to: number) => void }) {
  const href = useMobileHref();
  const { stats, previous, vitals } = data;
  const crashes = data.series.reduce((s, p) => s + p.crashes, 0);
  const anrs = data.series.reduce((s, p) => s + p.anrs, 0);
  const unsymbolicated = data.symbolication.missing + data.symbolication.partial;
  const base = `/mobile/${encodeURIComponent(app.id)}`;
  // A crash-free rate over a handful of sessions is noise, so it isn't compared against.
  const comparable = previous.sessions >= HEALTH.minSessions;
  // Zoom the axis to the data: on 0–100% every healthy app is a flat line at the top.
  const cfsLow = data.series.reduce<number>((lo, p) => (p.crashFreeSessions === null ? lo : Math.min(lo, p.crashFreeSessions)), HEALTH.degraded);
  const cfsMin = Math.max(0, Math.floor(cfsLow - 1));
  return (
    <div className="flex flex-col gap-4">
      {unsymbolicated > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-4 py-2.5 text-[13px] text-amber-100">
          <FileWarning className="size-4 shrink-0 text-amber-300" />
          <span className="min-w-0 flex-1">
            {formatNumber(unsymbolicated)} {unsymbolicated === 1 ? 'crash has' : 'crashes have'} frames that could not be symbolicated. Upload the dSYMs, mapping files or source maps of the
            affected builds; stored crashes are re-symbolicated automatically.
          </span>
          <ButtonLink size="sm" to={`/mobile/symbols?service=${encodeURIComponent(app.service)}`}>
            Symbol files
          </ButtonLink>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        <Stat
          label="Crash-free sessions"
          tone={crashFreeTone(stats.crashFreeSessions)}
          value={formatCrashFree(stats.crashFreeSessions)}
          sub={<Delta value={stats.crashFreeSessions} previous={comparable ? previous.crashFreeSessions : null} format={(v) => `${v.toFixed(2)} pts`} />}
        />
        <Stat
          label="Crash-free users"
          tone={crashFreeTone(stats.crashFreeUsers)}
          value={formatCrashFree(stats.crashFreeUsers)}
          sub={`${formatCompact(stats.crashedUsers)} of ${formatCompact(stats.users)} users crashed`}
        />
        <Stat
          label="Sessions"
          icon={<UsersRound />}
          value={formatCompact(stats.sessions)}
          sub={<Delta value={stats.sessions} previous={previous.sessions} format={formatCompact} />}
        />
        <Stat label="Crashes" icon={<Bug />} tone={crashes ? 'rose' : 'neutral'} value={formatCompact(crashes)} to={href(`${base}/crashes`)} sub={`${formatCompact(stats.crashedSessions)} crashed sessions`} />
        <Stat
          label="ANRs and hangs"
          icon={<Snowflake />}
          tone={anrs ? 'amber' : 'neutral'}
          value={formatCompact(anrs)}
          sub={`${formatCompact(stats.anrSessions + stats.hangSessions)} sessions affected`}
        />
        <Stat label="Cold start p90" icon={<Timer />} value={formatMs(vitals.coldStartP90)} sub={`p50 ${formatMs(vitals.coldStartP50)}`} to={href(`${base}/vitals`)} />
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <SectionCard title="Crash-free sessions" description={`Healthy at ${HEALTH.healthy}% or more; failing below ${HEALTH.degraded}%`}>
          <TimeseriesChart
            type="line"
            height={200}
            from={from}
            to={to}
            onZoom={onZoom}
            syncId="mobile-overview"
            legend="none"
            format={(v) => `${Number(v.toFixed(2))}%`}
            yMin={cfsMin}
            yMax={100}
            thresholds={[
              { value: HEALTH.healthy, label: 'Healthy', color: '#34d399' },
              { value: HEALTH.degraded, label: 'Failing', color: '#fb7185' },
            ]}
            series={[{ key: 'cfs', label: 'Crash-free sessions', color: '#34d399', points: data.series.map((p) => [p.t, p.crashFreeSessions]) }]}
          />
        </SectionCard>
        <SectionCard title="Crashes and ANRs" description="Fatal crashes, and ANRs or app hangs (fatal or not), per bucket">
          <TimeseriesChart
            type="bars"
            height={200}
            from={from}
            to={to}
            onZoom={onZoom}
            syncId="mobile-overview"
            legend="always"
            series={[
              { key: 'crashes', label: 'Fatal crashes', color: '#fb7185', points: data.series.map((p) => [p.t, p.crashes]) },
              { key: 'anrs', label: 'ANRs and hangs', color: '#fbbf24', points: data.series.map((p) => [p.t, p.anrs]) },
            ]}
          />
        </SectionCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <SectionCard
          title="Top crash issues"
          description="Most frequent in this range"
          bodyClassName="p-0"
          actions={
            <ButtonLink size="xs" variant="ghost" to={href(`${base}/crashes`)} icon={<ArrowRight />}>
              All crashes
            </ButtonLink>
          }
        >
          {data.topIssues.length === 0 ? (
            <EmptyState compact icon={<Bug />} title="No crashes in this range" description="Nice. Crashes, ANRs and app hangs show up here grouped into issues." />
          ) : (
            <Table>
              <THead>
                <TH>Issue</TH>
                <TH className="text-right">Events</TH>
                <TH className="text-right">Users</TH>
                <TH>Trend</TH>
                <TH>Last seen</TH>
              </THead>
              <tbody>
                {data.topIssues.map((i) => (
                  <TR key={i.id}>
                    <TD className="max-w-0 w-full">
                      <Link to={issueHref(app.id, i.id)} className="group block min-w-0">
                        <div className="flex min-w-0 items-center gap-2">
                          <CrashKindBadge kind={i.kind} />
                          <span className="truncate font-medium text-zinc-100 group-hover:text-accent-200">{i.errorType}</span>
                          {i.isNew && <span className="rounded bg-sky-500/15 px-1 text-[10px] font-medium text-sky-300">NEW</span>}
                          {i.regressedAt && <span className="rounded bg-rose-500/15 px-1 text-[10px] font-medium text-rose-300">REGRESSED</span>}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-zinc-500">{i.culprit ? `${i.culprit} · ` : ''}{i.message}</div>
                      </Link>
                    </TD>
                    <TD className="tabular text-right text-zinc-200">{formatCompact(i.rangeCount)}</TD>
                    <TD className="tabular text-right text-zinc-400">{formatCompact(i.users)}</TD>
                    <TD>
                      <Sparkline values={i.trend} />
                    </TD>
                    <TD className="text-xs whitespace-nowrap text-zinc-500">{relativeTime(i.lastSeenAt)}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </SectionCard>
        <SectionCard
          title="Versions"
          description="Share of sessions and crash-free rate"
          actions={
            <ButtonLink size="xs" variant="ghost" to={href(`${base}/releases`)} icon={<ArrowRight />}>
              Releases
            </ButtonLink>
          }
        >
          {data.versions.length === 0 ? (
            <p className="text-xs text-zinc-500">No versions reported yet.</p>
          ) : (
            <ul className="flex flex-col gap-2.5">
              {data.versions.map((v) => (
                <li key={v.version}>
                  <div className="flex items-center gap-2 text-xs">
                    <span className="min-w-0 flex-1 truncate font-mono text-zinc-200">{v.version}</span>
                    <span className={clsx('tabular', crashFreeText(v.crashFreeSessions))}>{formatCrashFree(v.crashFreeSessions)}</span>
                    <HealthBadgeView health={v.health} />
                  </div>
                  <div className="mt-1 flex items-center gap-2">
                    <ShareBar value={v.share / 100} className="flex-1" />
                    <span className="tabular w-16 text-right text-[11px] text-zinc-500">{formatPct(v.share, 1)}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>

      <SectionCard
        title="Mobile vitals"
        icon={<Gauge />}
        description="Across all sessions in this range"
        actions={
          <ButtonLink size="xs" variant="ghost" to={href(`${base}/vitals`)} icon={<ArrowRight />}>
            By version and device
          </ButtonLink>
        }
      >
        <VitalsGrid row={vitals} />
      </SectionCard>
    </div>
  );
}

/** The vitals of one row (summary, version, device…) as a compact grid. */
export function VitalsGrid({ row }: { row: VitalRow }) {
  const items: Array<[string, string, string?]> = [
    ['Cold start', `${formatMs(row.coldStartP50)} / ${formatMs(row.coldStartP90)}`, 'p50 / p90 from process start to the first frame'],
    ['Warm start', `${formatMs(row.warmStartP50)} / ${formatMs(row.warmStartP90)}`, 'p50 / p90 when the process was already running'],
    ['Frozen frames', row.frozenFramesPerHour === null ? '—' : `${formatCompact(row.frozenFramesPerHour)} / h`, 'Frames that took more than 700 ms, per hour of foreground time'],
    ['Slow frames', row.slowFramesPerHour === null ? '—' : `${formatCompact(row.slowFramesPerHour)} / h`, 'Frames slower than the refresh rate, per hour of foreground time'],
    ['Refresh rate', row.refreshRateAvg === null ? '—' : `${row.refreshRateAvg.toFixed(1)} fps`, 'Average frames per second'],
    ['CPU', row.cpuTicksPerSec === null ? '—' : `${row.cpuTicksPerSec.toFixed(1)} ticks/s`, 'Average CPU ticks per second'],
    ['Memory', row.memoryAvgMb === null ? '—' : `${formatCompact(row.memoryAvgMb)} MB`, 'Average resident memory'],
    ['ANR rate', formatPct(row.anrRate), 'Sessions with an ANR (Android)'],
    ['Hang rate', formatPct(row.hangRate), 'Sessions with an app hang (iOS)'],
  ];
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 xl:grid-cols-5">
      {items.map(([label, value, title]) => (
        <div key={label} title={title}>
          <dt className="text-[11px] text-zinc-500">{label}</dt>
          <dd className="tabular mt-0.5 text-sm font-medium text-zinc-100">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
