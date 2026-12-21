import { clsx } from 'clsx';
import { Bot, CircleCheck, Clock, Hourglass, Inbox, LayoutTemplate, Play, Plus, TriangleAlert, Zap } from 'lucide-react';
import { useMemo } from 'react';
import { Link } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { AXIS_PROPS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, PageHeader, QueryState, SectionCard, Stat } from '../../components/data';
import { ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatNumber, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useRpaApprovals, useRpaBots, useRpaOverview, useRpaRuns } from './api';
import { BotIcon, DailyBars, RpaNav, RunsTable, formatRate, successTone } from './parts';

export default function Overview() {
  useDocumentTitle('RPA overview');
  const canEdit = useCan('responder');
  const overview = useRpaOverview();
  const bots = useRpaBots();
  const runs = useRpaRuns({ limit: 10 });
  const approvals = useRpaApprovals('pending');

  const attention = useMemo(
    () =>
      (bots.data ?? [])
        .filter((b) => b.enabled && (b.lastRun?.status === 'failed' || b.lastRun?.status === 'timed_out' || (b.stats.successRate !== null && b.stats.successRate < 0.95)))
        .slice(0, 5),
    [bots.data],
  );

  return (
    <div>
      <PageHeader
        icon={<Bot />}
        title="RPA bots"
        description="Browser and API bots that do business tasks on schedules, webhooks and alerts — with approvals, a credential vault, full run history and paging when they fail."
        actions={
          <>
            <ButtonLink to="/rpa/templates" icon={<LayoutTemplate />}>
              Templates
            </ButtonLink>
            {canEdit && (
              <ButtonLink to="/rpa/bots?new=1" variant="primary" icon={<Plus />}>
                New bot
              </ButtonLink>
            )}
          </>
        }
      />
      <RpaNav />
      <QueryState query={overview}>
        {(o) => {
          const final24 = o.succeeded24h + o.failed24h;
          const rate = final24 ? o.succeeded24h / final24 : null;
          const active = o.running + o.queued + o.waiting;
          return (
            <>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
                <Stat label="Bots" icon={<Bot />} value={formatNumber(o.bots)} sub={`${o.enabledBots} enabled`} to="/rpa/bots" />
                <Stat label="Runs (24h)" icon={<Play />} value={formatNumber(o.runs24h)} sub={`${o.failed24h} failed`} to="/rpa/runs" />
                <Stat
                  label="Success (24h)"
                  icon={<CircleCheck />}
                  value={formatRate(rate)}
                  tone={rate === null ? 'neutral' : rate >= 0.98 ? 'emerald' : rate >= 0.9 ? 'amber' : 'rose'}
                  sub={final24 ? `${o.succeeded24h} of ${final24} finished` : 'No finished runs'}
                />
                <Stat
                  label="Active now"
                  icon={<Zap />}
                  value={formatNumber(active)}
                  tone={active ? 'sky' : 'neutral'}
                  sub={active ? [`${o.running} running`, o.queued ? `${o.queued} queued` : '', o.waiting ? `${o.waiting} waiting` : ''].filter(Boolean).join(' · ') : 'Nothing running'}
                  to="/rpa/runs?status=running"
                />
                <Stat
                  label="Pending approvals"
                  icon={<Inbox />}
                  value={formatNumber(o.pendingApprovals)}
                  tone={o.pendingApprovals ? 'amber' : 'neutral'}
                  sub={o.pendingApprovals ? 'Awaiting a decision' : 'Nothing to decide'}
                  to="/rpa/approvals"
                />
                <Stat
                  label="Hours saved (30d)"
                  icon={<Clock />}
                  value={o.hoursSaved30d >= 100 ? formatNumber(Math.round(o.hoursSaved30d)) : o.hoursSaved30d.toFixed(1)}
                  tone="accent"
                  sub="vs. doing it by hand"
                />
              </div>

              <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                <SectionCard title="Runs per hour" description="Finished runs over the last 24 hours" bodyClassName="px-2 pt-3 pb-2">
                  <HourlyChart hourly={o.hourly} />
                </SectionCard>
                <SectionCard
                  title="Needs attention"
                  description="Enabled bots whose last run failed or that succeed less than 95% of the time"
                  bodyClassName="p-0"
                  icon={<TriangleAlert />}
                >
                  {attention.length === 0 ? (
                    <EmptyState compact icon={<CircleCheck />} title="All bots healthy" description="Every enabled bot's last run succeeded." />
                  ) : (
                    <ul className="divide-y divide-zinc-800/60">
                      {attention.map((b) => (
                        <li key={b.id}>
                          <Link to={`/rpa/bots/${b.id}?tab=health`} className="flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-800/30">
                            <BotIcon bot={b} />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[13px] font-medium text-zinc-100">{b.name}</div>
                              <div className="truncate text-xs text-zinc-500">
                                {b.lastRun ? `Last run ${b.lastRun.status.replace('_', ' ')} ${relativeTime(b.lastRun.at)}` : 'No runs yet'}
                              </div>
                            </div>
                            <div className="flex flex-col items-end gap-1">
                              <span className={clsx('tabular text-xs font-medium', successTone(b.stats.successRate))}>{formatRate(b.stats.successRate)}</span>
                              <DailyBars daily={b.daily.slice(-7)} className="h-4" />
                            </div>
                          </Link>
                        </li>
                      ))}
                    </ul>
                  )}
                </SectionCard>
              </div>
            </>
          );
        }}
      </QueryState>

      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <SectionCard
          title="Recent runs"
          bodyClassName="p-0"
          actions={
            <ButtonLink to="/rpa/runs" size="xs" variant="ghost">
              All runs
            </ButtonLink>
          }
        >
          <QueryState query={runs}>
            {(list) => (
              <RunsTable
                runs={list}
                showBot
                compact
                empty={
                  <EmptyState
                    compact
                    icon={<Play />}
                    title="No runs yet"
                    description="Create a bot from a template, then run it by hand or give it a schedule."
                    action={
                      <ButtonLink to="/rpa/templates" size="sm" variant="primary" icon={<LayoutTemplate />}>
                        Browse templates
                      </ButtonLink>
                    }
                  />
                }
              />
            )}
          </QueryState>
        </SectionCard>
        <SectionCard
          title="Waiting for approval"
          bodyClassName="p-0"
          icon={<Hourglass />}
          actions={
            <ButtonLink to="/rpa/approvals" size="xs" variant="ghost">
              Inbox
            </ButtonLink>
          }
        >
          <QueryState query={approvals}>
            {(list) =>
              list.length === 0 ? (
                <EmptyState compact icon={<Inbox />} title="No pending approvals" description="Bots that need a human decision pause here and notify their channels." />
              ) : (
                <ul className="divide-y divide-zinc-800/60">
                  {list.slice(0, 6).map((a) => (
                    <li key={a.id}>
                      <Link to={`/rpa/approvals?id=${a.id}`} className="block px-4 py-2.5 hover:bg-zinc-800/30">
                        <div className="truncate text-[13px] font-medium text-zinc-100">{a.title}</div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-zinc-500">
                          <span className="truncate">
                            {a.botName} #{a.runNumber}
                          </span>
                          <span>·</span>
                          <span className="shrink-0">{relativeTime(a.requestedAt)}</span>
                          {a.expiresAt && (
                            <>
                              <span>·</span>
                              <span className="shrink-0 text-amber-300/80">expires {relativeTime(a.expiresAt)}</span>
                            </>
                          )}
                        </div>
                      </Link>
                    </li>
                  ))}
                </ul>
              )
            }
          </QueryState>
        </SectionCard>
      </div>

      {canEdit && bots.data && bots.data.length === 0 && (
        <Card className="mt-4 p-6">
          <EmptyState
            icon={<Bot />}
            title="Automate your first business task"
            description="Bots log into portals, download reports, reconcile data between systems and ask a person before risky actions. Start from a template or a blank bot."
            action={
              <>
                <ButtonLink to="/rpa/templates" variant="primary" icon={<LayoutTemplate />}>
                  Start from a template
                </ButtonLink>
                <ButtonLink to="/rpa/bots?new=1" icon={<Plus />}>
                  Blank bot
                </ButtonLink>
              </>
            }
          />
        </Card>
      )}
    </div>
  );
}

function HourlyChart({ hourly }: { hourly: Array<{ at: string; succeeded: number; failed: number }> }) {
  const data = hourly.map((h) => ({ ...h, label: new Date(h.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) }));
  const empty = data.every((d) => !d.succeeded && !d.failed);
  return (
    <div className="relative h-52">
      {empty && <div className="absolute inset-0 z-10 flex items-center justify-center text-xs text-zinc-500">No finished runs in the last 24 hours</div>}
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 4, right: 8, left: -18, bottom: 0 }} barCategoryGap="22%">
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="label" {...AXIS_PROPS} interval="preserveStartEnd" minTickGap={24} />
          <YAxis {...AXIS_PROPS} width={40} allowDecimals={false} />
          <Tooltip
            cursor={{ fill: 'rgba(255,255,255,0.04)' }}
            content={(p) => <ChartTooltip props={p} title={(_l, payload) => new Date((payload as { at: string }).at).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })} />}
          />
          <Bar dataKey="succeeded" name="Succeeded" stackId="r" fill="#34d399" fillOpacity={0.8} isAnimationActive={false} />
          <Bar dataKey="failed" name="Failed" stackId="r" fill="#fb7185" fillOpacity={0.9} radius={[2, 2, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
