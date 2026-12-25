import {
  FLEET_CONFIG_STATE_LABELS,
  FLEET_CONFIG_STATES,
  FLEET_HEALTH,
  FLEET_HEALTH_LABELS,
  FLEET_KIND_LABELS,
  FLEET_KINDS,
  type FleetOverview,
} from '@shared/fleet';
import { clsx } from 'clsx';
import { Activity, CircleArrowUp, GitCompare, HeartPulse, PlugZap, Radar, Rocket, Satellite, Siren } from 'lucide-react';
import { Link } from 'react-router';
import { EmptyState, QueryState, SectionCard, Stat } from '../../components/data';
import { Button, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatCompact, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useDiscover, useFleetOverview } from './api';
import { CONFIG_STATE_META, EventList, FleetHeader, HEALTH_META, KindIcon, RolloutProgress, RolloutStatusBadge, StackedBar } from './util';

export default function FleetOverviewPage() {
  useDocumentTitle('Fleet automation');
  const q = useFleetOverview();
  const canEdit = useCan('responder');
  const discover = useDiscover();
  const actions = canEdit ? (
    <>
      <Button size="sm" variant="secondary" icon={<Radar />} loading={discover.isPending} onClick={() => discover.mutate(undefined)}>
        Run discovery
      </Button>
      <ButtonLink size="sm" variant="primary" icon={<Rocket />} to="/fleet/rollouts?new=1">
        New rollout
      </ButtonLink>
    </>
  ) : undefined;
  return (
    <div>
      <FleetHeader tab="overview" actions={actions} />
      <QueryState query={q}>
        {(o) =>
          o.total === 0 ? (
            <EmptyState
              icon={<Satellite />}
              title="Nothing is reporting yet"
              description="Point an OpenTelemetry Collector's OpAMP extension at Opsvorn, or send telemetry with an Opsvorn SDK. Runners and SDK services that already send data show up after a discovery run."
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  <ButtonLink to="/fleet/setup" variant="primary" icon={<PlugZap />}>
                    Connect a collector
                  </ButtonLink>
                  {canEdit && (
                    <Button variant="secondary" icon={<Radar />} loading={discover.isPending} onClick={() => discover.mutate(undefined)}>
                      Run discovery
                    </Button>
                  )}
                </div>
              }
            />
          ) : (
            <OverviewBody o={o} />
          )
        }
      </QueryState>
    </div>
  );
}

function OverviewBody({ o }: { o: FleetOverview }) {
  const problems = o.health.unhealthy + o.health.degraded + o.health.silent;
  const drift = (o.configStates.drifted ?? 0) + (o.configStates.failed ?? 0);
  const behind = o.versions.reduce((n, v) => n + v.running.filter((r) => r.behind).reduce((m, r) => m + r.count, 0), 0);
  const active = o.rollouts.filter((r) => r.status === 'running' || r.status === 'paused');
  const recent = o.rollouts.filter((r) => r.status !== 'running' && r.status !== 'paused').slice(0, 3);
  const healthyPct = o.total ? Math.round((o.health.healthy / o.total) * 100) : 0;
  return (
    <div className="flex flex-col gap-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Senders" value={o.total} sub={o.health.disconnected ? `${o.health.disconnected} disconnected` : o.total ? 'All connected' : 'None yet'} icon={<Satellite />} to="/fleet/inventory" />
        <Stat label="Healthy" value={`${healthyPct}%`} sub={`${o.health.healthy} of ${o.total}`} tone={healthyPct >= 90 ? 'emerald' : healthyPct >= 70 ? 'amber' : 'rose'} icon={<HeartPulse />} to="/fleet/inventory?health=healthy" />
        <Stat label="Need attention" value={problems} sub={problems ? `${o.health.unhealthy} unhealthy · ${o.health.degraded} degraded · ${o.health.silent} silent` : 'All reporting normally'} tone={o.health.unhealthy ? 'rose' : problems ? 'amber' : 'neutral'} icon={<Activity />} to={problems ? '/fleet/inventory?health=unhealthy' : undefined} />
        <Stat label="Config drift" value={drift} sub={drift ? `${o.configStates.failed ?? 0} rejected · ${o.configStates.drifted ?? 0} drifted` : `${o.configStates.applied ?? 0} on their configuration`} tone={o.configStates.failed ? 'rose' : drift ? 'amber' : 'neutral'} icon={<GitCompare />} to={drift ? `/fleet/inventory?configState=${o.configStates.failed ? 'failed' : 'drifted'}` : undefined} />
        <Stat label="Behind target" value={behind} sub={behind ? 'Older than their target' : 'Every sender on target'} tone={behind ? 'amber' : 'neutral'} icon={<CircleArrowUp />} to="/fleet/upgrades" />
        <Stat label="Rule violations" value={o.violations} sub={o.violations ? 'Breaking an alert rule' : 'No rule is firing'} tone={o.violations ? 'rose' : 'neutral'} icon={<Siren />} to="/fleet/rules" />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {FLEET_KINDS.map((k) => {
              const b = o.byKind[k];
              return (
                <Link
                  key={k}
                  to={`/fleet/inventory?kind=${k}`}
                  className={clsx('rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-3 transition-colors hover:border-zinc-700 hover:bg-zinc-900/70', !b.total && 'opacity-60')}
                >
                  <div className="flex items-center gap-1.5 text-xs font-medium whitespace-nowrap text-zinc-400" title={`${FLEET_KIND_LABELS[k]}s`}>
                    <KindIcon kind={k} className="shrink-0" />
                    <span className="truncate">{FLEET_KIND_LABELS[k]}s</span>
                  </div>
                  <div className="tabular mt-2 text-xl font-semibold text-zinc-50">{b.total}</div>
                  <div className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-zinc-500">
                    {b.total ? (
                      <>
                        <span className="text-emerald-300/90">{b.healthy} healthy</span>
                        {b.problems > 0 && <span className="text-amber-300">{b.problems} {b.problems === 1 ? 'needs' : 'need'} attention</span>}
                        {b.configIssues > 0 && <span className="text-amber-300/80">{pluralize(b.configIssues, 'config issue')}</span>}
                        {b.outdated > 0 && <span className="text-zinc-400">{b.outdated} outdated</span>}
                      </>
                    ) : (
                      <span>None yet</span>
                    )}
                  </div>
                </Link>
              );
            })}
          </div>

          <SectionCard
            title="Rollouts"
            icon={<Rocket />}
            description={active.length ? `${pluralize(active.length, 'rollout')} in progress` : 'No rollout in progress'}
            actions={
              <ButtonLink size="xs" variant="ghost" to="/fleet/rollouts">
                All rollouts
              </ButtonLink>
            }
            bodyClassName="p-0"
          >
            {active.length + recent.length === 0 ? (
              <p className="px-4 py-6 text-center text-xs text-zinc-500">Ship a configuration to part of the fleet at a time, with a canary first and automatic rollback.</p>
            ) : (
              <ul className="divide-y divide-zinc-800/70">
                {[...active, ...recent].map((r) => (
                  <li key={r.id}>
                    <Link to={`/fleet/rollouts/${r.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 hover:bg-zinc-900/60">
                      <div className="min-w-0 flex-1 basis-56">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[13px] font-medium text-zinc-100">{r.name}</span>
                          <RolloutStatusBadge status={r.status} />
                        </div>
                        <p className="mt-0.5 truncate text-xs text-zinc-500">
                          {r.config.name} v{r.config.version}
                          {r.pausedReason && <span className="text-amber-300"> · {r.pausedReason}</span>}
                        </p>
                      </div>
                      <RolloutProgress rollout={r} className="w-56 max-w-full" />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>

          <SectionCard
            title="Versions"
            icon={<CircleArrowUp />}
            description="What every group of senders runs, against its upgrade target"
            actions={
              <ButtonLink size="xs" variant="ghost" to="/fleet/upgrades">
                Manage targets
              </ButtonLink>
            }
            bodyClassName="p-0"
          >
            {o.versions.length === 0 ? (
              <p className="px-4 py-6 text-center text-xs text-zinc-500">No sender has reported a version yet.</p>
            ) : (
              <ul className="divide-y divide-zinc-800/70">
                {o.versions.map((v) => (
                  <li key={v.key} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
                    <span className="w-52 shrink-0 truncate text-[13px] text-zinc-200" title={v.label}>
                      {v.label}
                    </span>
                    <span className="w-28 shrink-0 text-xs text-zinc-500">
                      {v.target ? (
                        <>
                          Target <span className="font-mono text-zinc-300">{v.target}</span>
                        </>
                      ) : (
                        'No target'
                      )}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
                      {v.running.map((r) => (
                        <span
                          key={r.version}
                          className={clsx(
                            'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] ring-1 ring-inset',
                            r.behind ? 'bg-amber-500/10 text-amber-200 ring-amber-500/25' : 'bg-zinc-800/70 text-zinc-300 ring-zinc-700/60',
                          )}
                          title={r.behind ? 'Behind the target' : undefined}
                        >
                          {r.version}
                          <span className="font-sans text-zinc-500">×{r.count}</span>
                        </span>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          <SectionCard title="Health" icon={<HeartPulse />}>
            <StackedBar className="h-2" segments={FLEET_HEALTH.map((h) => ({ key: h, n: o.health[h], cls: HEALTH_META[h].bar, label: FLEET_HEALTH_LABELS[h] }))} />
            <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5">
              {FLEET_HEALTH.map((h) => (
                <Link key={h} to={`/fleet/inventory?health=${h}`} className="flex items-center gap-2 text-xs text-zinc-400 hover:text-zinc-100">
                  <span className={clsx('size-2 rounded-full', HEALTH_META[h].dot)} />
                  {FLEET_HEALTH_LABELS[h]}
                  <span className="tabular ml-auto text-zinc-200">{o.health[h]}</span>
                </Link>
              ))}
            </div>
          </SectionCard>

          <SectionCard title="Configuration" icon={<GitCompare />}>
            <StackedBar
              className="h-2"
              segments={FLEET_CONFIG_STATES.map((s) => ({ key: s, n: o.configStates[s] ?? 0, cls: CONFIG_STATE_META[s].bar, label: FLEET_CONFIG_STATE_LABELS[s] }))}
            />
            <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5">
              {FLEET_CONFIG_STATES.filter((s) => (o.configStates[s] ?? 0) > 0 || ['applied', 'drifted', 'failed'].includes(s)).map((s) => (
                <Link key={s} to={`/fleet/inventory?configState=${s}`} className="flex items-center gap-2 text-xs text-zinc-400 hover:text-zinc-100">
                  <span className={clsx('size-2 rounded-full', CONFIG_STATE_META[s].bar)} />
                  {FLEET_CONFIG_STATE_LABELS[s]}
                  <span className="tabular ml-auto text-zinc-200">{o.configStates[s] ?? 0}</span>
                </Link>
              ))}
            </div>
          </SectionCard>

          <SectionCard title="Telemetry this hour" icon={<Activity />} description={`${o.signals.sending} sending · ${o.signals.quiet} quiet`}>
            <div className="grid grid-cols-4 gap-2 text-center">
              {(
                [
                  ['Spans', o.signals.spans],
                  ['Logs', o.signals.logs],
                  ['Metrics', o.signals.metrics],
                  ['Checks', o.signals.checks],
                ] as const
              ).map(([label, n]) => (
                <div key={label} className="rounded-lg bg-zinc-900/70 px-2 py-2">
                  <div className="tabular text-sm font-semibold text-zinc-100">{formatCompact(n)}</div>
                  <div className="text-[11px] text-zinc-500">{label}</div>
                </div>
              ))}
            </div>
          </SectionCard>

          <SectionCard title="Recent activity" icon={<Activity />}>
            <EventList events={o.events.slice(0, 12)} linkAgents />
          </SectionCard>
        </div>
      </div>
    </div>
  );
}
