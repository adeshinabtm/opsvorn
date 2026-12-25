import { clsx } from 'clsx';
import {
  Activity,
  BellRing,
  CalendarClock,
  CircleCheckBig,
  Clock,
  Gauge,
  Megaphone,
  Plus,
  Siren,
  Timer,
  Zap,
} from 'lucide-react';
import { Link } from 'react-router';
import { api } from '../lib/api';
import { useCan, useUser } from '../lib/auth';
import { formatDuration, formatMs, formatNumber, formatPct, since } from '../lib/format';
import { useAction, useDocumentTitle, useOverview } from '../lib/hooks';
import type { Overview as OverviewData, Severity } from '../lib/types';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat } from '../components/data';
import { OnboardingChecklist } from '../components/onboarding/OnboardingChecklist';
import { AlertStatusBadge, MonitorTypeIcon, SEVERITIES, SEVERITY_META, STATUS_META, SeverityBadge, StatusDot } from '../components/status';
import { useOnboarding } from '../components/command/api';
import { Avatar, Button, ButtonLink, Card } from '../components/ui';
import { usePermissions } from './auth/api';
import { InfrastructureOverviewCard } from './infrastructure/OverviewCard';
import { InsightsOverviewCard } from './insights/OverviewCard';
import { RelatedIncidents } from './incidents/Related';

function greeting() {
  const h = new Date().getHours();
  if (h < 5) return 'Working late';
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

const BREAKDOWN: Array<keyof OverviewData['monitors']> = ['up', 'degraded', 'down', 'maintenance', 'paused', 'pending'];

function MonitorBreakdown({ data }: { data: OverviewData['monitors'] }) {
  const total = data.total || 1;
  return (
    <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4">
      <div className="mb-3 flex items-center justify-between">
        <div className="text-xs font-medium text-zinc-500">Monitor health</div>
        <Link to="/monitors" className="text-xs text-zinc-500 hover:text-zinc-200">
          {formatNumber(data.total)} {data.total === 1 ? 'monitor' : 'monitors'}
        </Link>
      </div>
      <div className="flex h-2.5 overflow-hidden rounded-full bg-zinc-800">
        {BREAKDOWN.map((k) =>
          data[k] ? (
            <div
              key={k}
              title={`${data[k]} ${k}`}
              className={clsx('h-full transition-all', STATUS_META[k as keyof typeof STATUS_META].bar)}
              style={{ width: `${(data[k] / total) * 100}%` }}
            />
          ) : null,
        )}
      </div>
      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5">
        {BREAKDOWN.map((k) => (
          <Link key={k} to={`/monitors?status=${k}`} className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-100">
            <span className={clsx('size-2 rounded-full', STATUS_META[k as keyof typeof STATUS_META].dot)} />
            {STATUS_META[k as keyof typeof STATUS_META].label}
            <span className="tabular font-medium text-zinc-200">{data[k]}</span>
          </Link>
        ))}
      </div>
    </div>
  );
}

function SeverityBreakdown({ bySeverity }: { bySeverity: Partial<Record<Severity, number>> }) {
  const max = Math.max(1, ...SEVERITIES.map((s) => bySeverity[s] ?? 0));
  return (
    <div className="flex flex-col gap-2.5">
      {SEVERITIES.map((s) => (
        <Link key={s} to={`/alerts?severity=${s}`} className="group flex items-center gap-3 text-xs">
          <span className="w-16 text-zinc-400 group-hover:text-zinc-100">{SEVERITY_META[s].label}</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
            <div className={clsx('h-full rounded-full', SEVERITY_META[s].bar)} style={{ width: `${((bySeverity[s] ?? 0) / max) * 100}%` }} />
          </div>
          <span className="tabular w-6 text-right font-medium text-zinc-200">{bySeverity[s] ?? 0}</span>
        </Link>
      ))}
    </div>
  );
}

export default function Overview() {
  useDocumentTitle('Overview');
  const user = useUser();
  const canRespond = useCan('responder');
  const permissions = usePermissions();
  const monitors = permissions.has('monitors.read');
  const alerts = permissions.has('alerts.read');
  const incidents = permissions.has('incidents.read');
  const telemetry = permissions.has('telemetry.read');
  const query = useOverview();
  const onboarding = useOnboarding();
  const ack = useAction((id: number) => api.ackAlert(id), { invalidate: ['overview', 'alerts', 'alert-counts'], success: 'Alert acknowledged' });
  const resolve = useAction((id: number) => api.resolveAlert(id), { invalidate: ['overview', 'alerts', 'alert-counts'], success: 'Alert resolved' });

  const header = (
    <PageHeader
      title={`${greeting()}, ${user.name.split(' ')[0]}`}
      description="Here's what's happening across your services right now."
      actions={
        <>
          {alerts && (
            <ButtonLink to="/alerts" size="md" icon={<Siren className="size-4" />}>
              Alerts
            </ButtonLink>
          )}
          {canRespond && (
            <ButtonLink to="/monitors/new" variant="primary" className="sm:hidden" icon={<Plus className="size-4" />}>
              Create monitor
            </ButtonLink>
          )}
        </>
      }
    />
  );

  if (query.isLoading) return (
    <>
      {header}
      <LoadingState />
    </>
  );
  if (!query.data) return (
    <>
      {header}
      <ErrorState error={query.error} onRetry={() => void query.refetch()} />
    </>
  );
  const d = query.data;
  const problems = d.monitors.down + d.monitors.degraded;
  // Until there is something to report, setup takes the place of a page full of empty panels.
  const firstRun = !d.monitors.total && !d.alerts.open && !d.response30d.alerts && !d.incidents.open && !d.recentEvents.length;

  const onCallCard = permissions.has('oncall.read') && (
    <SectionCard
      title="On call now"
      icon={<CalendarClock />}
      bodyClassName=""
      actions={
        <ButtonLink to="/schedules" size="xs" variant="ghost">
          Schedules
        </ButtonLink>
      }
    >
      {d.onCall.length === 0 ? (
        <EmptyState compact icon={<CalendarClock />} title="No schedules" description="Create an on-call schedule to route pages to the right person." />
      ) : (
        <ul className="divide-y divide-zinc-800/60">
          {d.onCall.map((s) => (
            <li key={s.scheduleId}>
              <Link to={`/schedules/${s.scheduleId}`} className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-zinc-800/25">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs text-zinc-500">{s.scheduleName}</div>
                  {s.users.length ? (
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      {s.users.map((u) => (
                        <span key={u.id} className="flex items-center gap-1.5 text-[13px] font-medium text-zinc-100">
                          <Avatar name={u.name} size="xs" />
                          {u.name}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <div className="mt-1 text-[13px] text-amber-300">Nobody on call</div>
                  )}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );

  return (
    <>
      {header}
      <div className="flex flex-col gap-5">
      <OnboardingChecklist welcome={firstRun} />
      {firstRun && monitors && onboarding.data && !onboarding.data.visible && (
        <Card>
          <EmptyState
            icon={<Activity />}
            title="No monitors yet"
            description={canRespond ? 'Watch a website, API, certificate or metric, and Opsvorn alerts your team when it breaks.' : 'Once your team creates monitors, their health and alerts appear here.'}
            action={
              canRespond && (
                <ButtonLink to="/monitors/new" variant="primary" icon={<Plus />}>
                  Create monitor
                </ButtonLink>
              )
            }
          />
        </Card>
      )}

      {!firstRun && <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        <Stat
          label="Monitors up"
          to={monitors ? '/monitors' : undefined}
          icon={<Activity />}
          tone={d.monitors.down ? 'rose' : d.monitors.degraded ? 'amber' : 'emerald'}
          value={
            <>
              {d.monitors.up}
              <span className="text-base font-normal text-zinc-500"> / {d.monitors.total}</span>
            </>
          }
          sub={`${d.monitors.down} down · ${d.monitors.degraded} degraded`}
        />
        <Stat
          label="Open alerts"
          to={alerts ? '/alerts' : undefined}
          icon={<BellRing />}
          tone={d.alerts.triggered ? 'rose' : d.alerts.acknowledged ? 'amber' : 'neutral'}
          value={d.alerts.open}
          sub={`${d.alerts.triggered} triggered · ${d.alerts.acknowledged} acked`}
        />
        <Stat
          label="Availability · 24h"
          icon={<Gauge />}
          tone={d.checks24h.availability === null ? 'neutral' : d.checks24h.availability >= 0.999 ? 'emerald' : d.checks24h.availability >= 0.99 ? 'amber' : 'rose'}
          value={d.checks24h.availability === null ? '—' : formatPct(d.checks24h.availability * 100, d.checks24h.availability === 1 ? 0 : 2)}
          sub={`${formatNumber(d.checks24h.total)} ${d.checks24h.total === 1 ? 'check' : 'checks'}`}
        />
        <Stat label="Avg latency · 24h" icon={<Zap />} value={formatMs(d.checks24h.avgLatencyMs)} sub="Across all locations" />
        <Stat
          label="MTTA / MTTR"
          icon={<Timer />}
          value={
            <span className="text-xl">
              {formatDuration(d.response30d.mttaSeconds)}
              <span className="text-zinc-600"> / </span>
              {formatDuration(d.response30d.mttrSeconds)}
            </span>
          }
          sub={`${formatNumber(d.response30d.alerts)} ${d.response30d.alerts === 1 ? 'alert' : 'alerts'} in 30 days`}
        />
        <Stat
          label="Open incidents"
          to={incidents ? '/incidents' : undefined}
          icon={<Megaphone />}
          tone={d.incidents.open ? 'amber' : 'neutral'}
          value={d.incidents.open}
          sub={d.incidents.open ? 'Not yet resolved' : 'No active incidents'}
        />
      </div>}

      {monitors && d.monitors.total > 0 && <MonitorBreakdown data={d.monitors} />}

      {firstRun ? (
        <div className="grid gap-5 empty:hidden lg:grid-cols-2 xl:grid-cols-3">
          {d.onCall.length > 0 && onCallCard}
          {telemetry && <InsightsOverviewCard hideWaiting />}
          {telemetry && <InfrastructureOverviewCard />}
        </div>
      ) : (
      <div className="grid gap-5 xl:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-5 xl:col-span-2">
          {incidents && <RelatedIncidents title="Open incidents" query={{ state: 'active,stable' }} viewAllHref="/incidents" />}
          {monitors && <SectionCard
            title="Problems"
            description={problems ? `${formatNumber(problems)} ${problems === 1 ? 'monitor needs' : 'monitors need'} attention${problems > d.problems.length ? `, latest ${d.problems.length} shown` : ''}` : undefined}
            icon={<Activity />}
            bodyClassName=""
            actions={
              <ButtonLink to="/monitors" size="xs" variant="ghost">
                All monitors
              </ButtonLink>
            }
          >
            {!d.monitors.total ? (
              <EmptyState compact icon={<Activity />} title="No monitors yet" description="Create a monitor to start tracking availability." />
            ) : !problems ? (
              <div className="flex items-center gap-3 px-4 py-5">
                <div className="flex size-9 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-400">
                  <CircleCheckBig className="size-5" />
                </div>
                <div>
                  <div className="text-[13px] font-medium text-zinc-100">All systems operational</div>
                  <div className="text-xs text-zinc-500">No monitors are down or degraded.</div>
                </div>
              </div>
            ) : (
              <ul className="divide-y divide-zinc-800/60">
                {d.problems.map((p) => (
                  <li key={p.id}>
                    <Link to={`/monitors/${p.id}`} className="flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/25">
                      <StatusDot status={p.status} />
                      <MonitorTypeIcon type={p.type} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-zinc-100">{p.name}</div>
                        {p.lastMessage && <div className="truncate text-xs text-zinc-500">{p.lastMessage}</div>}
                      </div>
                      <span className={clsx('text-xs font-medium', STATUS_META[p.status]?.text)}>
                        {STATUS_META[p.status]?.label} for {since(p.statusChangedAt)}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>}

          {alerts && <SectionCard
            title="Open alerts"
            icon={<Siren />}
            bodyClassName=""
            actions={
              <ButtonLink to="/alerts" size="xs" variant="ghost">
                View all
              </ButtonLink>
            }
          >
            {d.openAlerts.length === 0 ? (
              <EmptyState compact icon={<BellRing />} title="No open alerts" description="Nobody is being paged right now." />
            ) : (
              <ul className="divide-y divide-zinc-800/60">
                {d.openAlerts.map((a) => (
                  <li key={a.id} className="flex items-center gap-3 px-4 py-2.5">
                    <span className={clsx('h-8 w-1 shrink-0 rounded-full', SEVERITY_META[a.severity].bar)} />
                    <Link to={`/alerts/${a.id}`} className="min-w-0 flex-1 group">
                      <div className="truncate text-[13px] font-medium text-zinc-100 group-hover:text-zinc-50">
                        <span className="tabular mr-1.5 text-zinc-500">#{a.id}</span>
                        {a.summary}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500">
                        <SeverityBadge severity={a.severity} />
                        {a.serviceName && <span className="truncate">{a.serviceName}</span>}
                        <span className="whitespace-nowrap"><RelativeTime value={a.createdAt} /></span>
                      </div>
                    </Link>
                    <AlertStatusBadge status={a.status} />
                    {canRespond && (
                      <div className="hidden gap-1 sm:flex">
                        {a.status === 'triggered' && (
                          <Button size="xs" onClick={() => ack.mutate(a.id)} loading={ack.isPending && ack.variables === a.id}>
                            Ack
                          </Button>
                        )}
                        <Button size="xs" variant="ghost" onClick={() => resolve.mutate(a.id)} loading={resolve.isPending && resolve.variables === a.id}>
                          Resolve
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>}

          {monitors && <SectionCard title="Recent events" description="Monitor state changes" icon={<Clock />} bodyClassName="">
            {d.recentEvents.length === 0 ? (
              <EmptyState compact icon={<Clock />} title="No events yet" description="State changes of your monitors will appear here." />
            ) : (
              <ol className="relative px-4 py-3">
                {d.recentEvents.map((e, i) => (
                  <li key={e.id} className="relative flex gap-3 pb-4 last:pb-0">
                    {i < d.recentEvents.length - 1 && <span className="absolute top-4 bottom-0 left-[4px] w-px bg-zinc-800" />}
                    <StatusDot status={e.toStatus} pulse={false} className="mt-1" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 text-[13px]">
                        {e.monitorName ? (
                          <Link to={`/monitors/${e.monitorId}`} className="font-medium text-zinc-100 hover:underline">
                            {e.monitorName}
                          </Link>
                        ) : (
                          <span className="text-zinc-500">Deleted monitor</span>
                        )}
                        <span className="text-xs text-zinc-500">
                          {STATUS_META[e.fromStatus]?.label ?? e.fromStatus} → <span className={STATUS_META[e.toStatus]?.text}>{STATUS_META[e.toStatus]?.label ?? e.toStatus}</span>
                        </span>
                      </div>
                      {e.message && <div className="mt-0.5 truncate text-xs text-zinc-500">{e.message}</div>}
                    </div>
                    <RelativeTime value={e.createdAt} className="shrink-0 text-xs text-zinc-500" />
                  </li>
                ))}
              </ol>
            )}
          </SectionCard>}
          {!monitors && !alerts && telemetry && <InsightsOverviewCard />}
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          {(monitors || alerts) && telemetry && <InsightsOverviewCard />}
          {onCallCard}

          {alerts && <SectionCard title="Open alerts by severity" icon={<BellRing />}>
            <SeverityBreakdown bySeverity={d.alerts.bySeverity} />
          </SectionCard>}

          {telemetry && <InfrastructureOverviewCard />}
        </div>
      </div>
      )}
      </div>
    </>
  );
}
