import { clsx } from 'clsx';
import { ArrowRight, Biohazard, FileClock, Grid3x3, Package, Play, Plus, ShieldCheck, ShieldX, Siren, Telescope } from 'lucide-react';
import { Link } from 'react-router';
import { SIEM_SEVERITIES, type SiemSeverity } from '@shared/siem';
import { EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatCompact, formatNumber, countOf } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useMitreCoverage, useRunSiem, useSignalHistogram, useSignals, useSiemOverview } from './api';
import {
  EntityChip,
  MitreTag,
  SecurityHeader,
  SeverityBadge,
  SeverityDot,
  SEVERITY_STYLE,
  SEVERITIES_DESC,
  SignalHistogramChart,
  signalPath,
} from './common';

export default function SecurityOverview() {
  useDocumentTitle('Cloud SIEM');
  const range = useTimeRange('1d');
  const isAdmin = useCan('admin');
  const overview = useSiemOverview(range.from, range.to);
  const histogram = useSignalHistogram({ from: range.from, to: range.to }, range.step(72));
  const recent = useSignals({ from: range.from, to: range.to, status: ['open', 'under_review'] }, { sort: 'severity', limit: 8 });
  const mitre = useMitreCoverage(range.from, range.to);
  const run = useRunSiem();
  const rangeQs = range.preset ? `t=${range.preset}` : `from=${range.from}&to=${range.to}`;

  const o = overview.data;
  const total = o ? SIEM_SEVERITIES.reduce((n, s) => n + o.severityCounts[s], 0) : 0;
  const active = o ? o.statusCounts.open + o.statusCounts.under_review : 0;

  return (
    <div>
      <SecurityHeader
        tab="overview"
        actions={
          <>
            <TimeRangePicker value={range} />
            {isAdmin && (
              <Button size="sm" icon={<Play />} loading={run.isPending} onClick={() => run.mutate()} title="Evaluate every enabled rule now (rules also run every 30 seconds)">
                Run detection
              </Button>
            )}
          </>
        }
      />

      {overview.error && !o ? (
        <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      ) : !o ? (
        <LoadingState />
      ) : (
        <div className="flex flex-col gap-4">
          {o.rules.enabled === 0 && <Onboarding isAdmin={isAdmin} />}

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat
              label="Needs triage"
              value={formatNumber(active)}
              sub={`${formatNumber(o.statusCounts.open)} open · ${formatNumber(o.statusCounts.under_review)} under review`}
              icon={<Siren />}
              tone={active > 0 ? 'rose' : 'emerald'}
              to={`/security/signals?status=open,under_review&${rangeQs}`}
            />
            <Stat
              label="Critical & high"
              value={formatNumber(o.severityCounts.critical + o.severityCounts.high)}
              sub={`${formatNumber(o.severityCounts.critical)} critical · ${formatNumber(o.severityCounts.high)} high`}
              icon={<ShieldX />}
              tone={o.severityCounts.critical > 0 ? 'rose' : o.severityCounts.high > 0 ? 'amber' : 'neutral'}
              to={`/security/signals?severity=critical,high&${rangeQs}`}
            />
            <Stat label="Signals" value={formatNumber(total)} sub={`in the ${range.label.toLowerCase()}`} icon={<Siren />} to={`/security/signals?${rangeQs}`} />
            <Stat
              label="Detection rules"
              value={
                <span>
                  {formatNumber(o.rules.enabled)}
                  <span className="text-base font-normal text-zinc-500"> / {formatNumber(o.rules.total)}</span>
                </span>
              }
              sub={
                <span className={clsx(o.rules.failing > 0 && 'text-rose-300')}>
                  {o.rules.firing} firing{o.rules.failing > 0 ? ` · ${o.rules.failing} failing` : ''}
                </span>
              }
              icon={<ShieldCheck />}
              to="/security/rules"
            />
            <Stat
              label="ATT&CK coverage"
              value={
                mitre.data ? (
                  <span>
                    {mitre.data.coveredTechniques}
                    <span className="text-base font-normal text-zinc-500"> / {mitre.data.totalTechniques}</span>
                  </span>
                ) : (
                  '—'
                )
              }
              sub="techniques with an enabled rule"
              icon={<Grid3x3 />}
              to="/security/mitre"
            />
          </div>

          <SectionCard
            title="Signals over time"
            description="Stacked by severity. Drag across the chart to zoom."
            actions={<SeverityLegendCounts counts={o.severityCounts} rangeQs={rangeQs} />}
          >
            <SignalHistogramChart data={histogram.data} from={range.from} to={range.to} loading={histogram.isLoading} onZoom={range.setAbsolute} height={160} legend="none" />
          </SectionCard>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
            <SectionCard
              title="Needs triage"
              description="Open and under-review signals, most severe first"
              bodyClassName="p-0"
              actions={
                <ButtonLink to={`/security/signals?status=open,under_review&${rangeQs}`} size="xs" variant="ghost">
                  All signals <ArrowRight className="size-3" />
                </ButtonLink>
              }
            >
              {recent.data && recent.data.signals.length === 0 ? (
                <EmptyState
                  compact
                  icon={<ShieldCheck />}
                  title="Nothing to triage"
                  description={total > 0 ? 'Every signal in this range has been archived.' : 'No rule has fired in this time range.'}
                />
              ) : !recent.data ? (
                <LoadingState className="py-10" />
              ) : (
                <ul className="divide-y divide-zinc-800/60">
                  {recent.data.signals.map((s) => (
                    <li key={s.id}>
                      <Link to={signalPath(s.id)} className="flex min-w-0 items-center gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/25">
                        <SeverityBadge severity={s.severity} className="w-[4.5rem] justify-center" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium text-zinc-100">{s.title}</div>
                          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden">
                            {s.technique || s.tactic ? <MitreTag tactic={s.tactic} technique={s.technique} compact /> : null}
                            {s.entities.slice(0, 2).map((e) => (
                              <EntityChip key={`${e.type}:${e.value}`} type={e.type} value={e.value} link={false} />
                            ))}
                          </div>
                        </div>
                        <div className="hidden shrink-0 flex-col items-end gap-0.5 text-[11px] text-zinc-500 sm:flex">
                          <RelativeTime value={s.lastSeen} />
                          <span className="tabular">
                            {s.count > 1 ? countOf(s.count, 'detection') : `${formatCompact(s.matchCount)} log${s.matchCount === 1 ? '' : 's'}`}
                          </span>
                        </div>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </SectionCard>

            <div className="flex flex-col gap-4">
              <SectionCard title="Top rules" description="Most signals in this range" bodyClassName="p-0">
                {o.topRules.length === 0 ? (
                  <EmptyState compact title="No rule fired" description="Rules that create signals show up here." />
                ) : (
                  <ul className="flex flex-col py-1.5">
                    {o.topRules.slice(0, 6).map((r) => {
                      const max = o.topRules[0]?.count || 1;
                      return (
                        <li key={r.id ?? r.name}>
                          <Link
                            to={r.id ? `/security/signals?rule=${encodeURIComponent(r.id)}&${rangeQs}` : `/security/signals?q=${encodeURIComponent(r.name)}&${rangeQs}`}
                            className="group flex items-center gap-2.5 px-4 py-1.5 hover:bg-zinc-800/25"
                          >
                            <SeverityDot severity={r.severity} />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs text-zinc-200 group-hover:text-zinc-50">{r.name}</div>
                              <div className="mt-1 h-1 overflow-hidden rounded-full bg-zinc-800/80">
                                <div className="h-full rounded-full" style={{ width: `${Math.max(4, (r.count / max) * 100)}%`, background: SEVERITY_STYLE[r.severity].color, opacity: 0.7 }} />
                              </div>
                            </div>
                            <span className="tabular w-10 shrink-0 text-right text-xs text-zinc-400">{formatCompact(r.count)}</span>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </SectionCard>

              <SectionCard
                title="Riskiest entities"
                description="Users, IPs, hosts and resources with the most signals"
                bodyClassName="p-0"
                actions={
                  <ButtonLink to={`/security/entities?${rangeQs}`} size="xs" variant="ghost">
                    Investigator <ArrowRight className="size-3" />
                  </ButtonLink>
                }
              >
                {o.topEntities.length === 0 ? (
                  <EmptyState compact icon={<Telescope />} title="No entities yet" description="Entities found in signals show up here." />
                ) : (
                  <ul className="flex flex-col py-1.5">
                    {o.topEntities.slice(0, 6).map((e) => (
                      <li key={`${e.type}:${e.value}`} className="flex items-center gap-2.5 px-4 py-1.5">
                        <SeverityDot severity={e.maxSeverity} />
                        <div className="min-w-0 flex-1">
                          <EntityChip type={e.type} value={e.value} />
                        </div>
                        <span className="tabular shrink-0 text-[11px] text-zinc-500">
                          {e.open > 0 && <span className="text-rose-300">{e.open} open · </span>}
                          {e.signals} signal{e.signals === 1 ? '' : 's'}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </SectionCard>

              <ForwarderCard forwarder={o.forwarder} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SeverityLegendCounts({ counts, rangeQs }: { counts: Record<SiemSeverity, number>; rangeQs: string }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {SEVERITIES_DESC.map((s) => (
        <Link key={s} to={`/security/signals?severity=${s}&${rangeQs}`} className="flex items-center gap-1.5 text-[11px] text-zinc-500 hover:text-zinc-200">
          <SeverityDot severity={s} />
          {SEVERITY_STYLE[s].label}
          <span className="tabular font-medium text-zinc-300">{formatCompact(counts[s])}</span>
        </Link>
      ))}
    </div>
  );
}

function ForwarderCard({ forwarder }: { forwarder: { enabled: boolean; forwarded: number; lastRunAt: string | null; lastError: string | null } }) {
  return (
    <Card className="flex items-center gap-3 px-4 py-3">
      <div className={clsx('flex size-8 shrink-0 items-center justify-center rounded-md border', forwarder.enabled ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300' : 'border-zinc-800 bg-zinc-900 text-zinc-500')}>
        <FileClock className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-zinc-200">Opsvorn audit log {forwarder.enabled ? 'forwarded' : 'not forwarded'}</div>
        <div className={clsx('truncate text-[11px]', forwarder.lastError ? 'text-rose-300' : 'text-zinc-500')}>
          {forwarder.lastError
            ? forwarder.lastError
            : forwarder.enabled
              ? `${formatNumber(forwarder.forwarded)} audit events sent to Logs${forwarder.lastRunAt ? '' : ' · waiting for the first run'}`
              : 'Turn it on to detect suspicious changes made in Opsvorn itself'}
        </div>
      </div>
      <Link to="/security/settings" className="shrink-0 text-[11px] text-accent-300 hover:text-accent-200">
        Settings
      </Link>
    </Card>
  );
}

function Onboarding({ isAdmin }: { isAdmin: boolean }) {
  const steps = [
    { icon: Package, title: 'Enable content packs', text: 'Turn on the out-of-the-box rules for the log sources you send: CloudTrail, Kubernetes audit, Okta, Linux, web.', to: '/security/packs' },
    { icon: Biohazard, title: 'Add threat intel', text: 'Upload lists of known-bad IP addresses, networks and domains. Every log is matched against them.', to: '/security/intel' },
    { icon: Siren, title: 'Choose who gets paged', text: 'Pick the on-call service that critical signals page, and channels for the rest.', to: '/security/settings' },
  ];
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-zinc-800/70 px-5 py-4">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Turn on threat detection</h2>
          <p className="mt-1 max-w-2xl text-xs text-zinc-500">
            No detection rule is enabled. Rules evaluate your logs every 30 seconds and open security signals that page your on-call team.
          </p>
        </div>
        {isAdmin && (
          <ButtonLink to="/security/rules/new" size="sm" variant="primary" icon={<Plus />}>
            New rule
          </ButtonLink>
        )}
      </div>
      <div className="grid divide-y divide-zinc-800/70 md:grid-cols-3 md:divide-x md:divide-y-0">
        {steps.map((s, i) => (
          <Link key={s.title} to={s.to} className="group flex gap-3 px-5 py-4 transition-colors hover:bg-zinc-800/20">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-400 group-hover:text-zinc-100">
              <s.icon className="size-4" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-medium text-zinc-200">
                {i + 1}. {s.title}
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-zinc-500">{s.text}</p>
            </div>
          </Link>
        ))}
      </div>
    </Card>
  );
}

