import { Bomb, CalendarClock, CirclePlay, FlaskConical, Plus, Radar, ShieldCheck, Siren, Swords } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { faultSpec } from '@shared/chaos';
import { EmptyState, PageHeader, QueryState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { useChaosOverview, useExperiments, useScores, type Experiment } from './api';
import { ChaosNav, EnvBadge, formatSec, KillSwitchBanner, KillSwitchButton, PhaseBarMini, RunStatusBadge, VerdictBadge } from './common';

export function ChaosHeader({ title, description, actions }: { title: string; description: string; actions?: React.ReactNode }) {
  return (
    <>
      <PageHeader
        title={title}
        description={description}
        icon={<Bomb />}
        actions={
          <>
            {actions}
            <KillSwitchButton />
          </>
        }
      />
      <KillSwitchBanner />
      <ChaosNav />
    </>
  );
}

function LiveRuns() {
  const overview = useChaosOverview();
  const live = overview.data?.liveRuns ?? [];
  const drills = overview.data?.runningDrills ?? [];
  const gamedays = overview.data?.runningGamedays ?? [];
  if (!live.length && !drills.length && !gamedays.length) return null;
  return (
    <Card className="mb-5 border-sky-500/30 bg-sky-500/[0.04]">
      <div className="flex items-center gap-2 border-b border-zinc-800/80 px-4 py-2.5 text-[13px] font-medium text-sky-200">
        <span className="relative flex size-2">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-sky-400 opacity-75" />
          <span className="relative inline-flex size-2 rounded-full bg-sky-400" />
        </span>
        Chaos in progress
      </div>
      <ul className="divide-y divide-zinc-800/70">
        {live.map((r) => (
          <li key={r.id}>
            <Link to={`/chaos/runs/${r.id}`} className="flex items-center gap-3 px-4 py-2.5 text-[13px] hover:bg-zinc-800/30">
              <FlaskConical className="size-4 shrink-0 text-zinc-500" />
              <span className="min-w-0 flex-1 truncate font-medium text-zinc-100">{r.name}</span>
              <PhaseBarMini phase={r.phase} />
              {r.activeFaults > 0 && <Badge tone="orange">{r.activeFaults} active fault{r.activeFaults === 1 ? '' : 's'}</Badge>}
              {r.checksFailing > 0 && <Badge tone="rose">{r.checksFailing} guardrail{r.checksFailing === 1 ? '' : 's'} failing</Badge>}
              <RunStatusBadge status={r.status} />
            </Link>
          </li>
        ))}
        {drills.map((d) => (
          <li key={d.id}>
            <Link to={`/chaos/drill-runs/${d.id}`} className="flex items-center gap-3 px-4 py-2.5 text-[13px] hover:bg-zinc-800/30">
              <Siren className="size-4 shrink-0 text-zinc-500" />
              <span className="min-w-0 flex-1 truncate font-medium text-zinc-100">Fire drill paging now</span>
              <span className="text-xs text-zinc-500">
                started <RelativeTime value={d.startedAt} />
              </span>
              <Badge tone="sky">Waiting for ack</Badge>
            </Link>
          </li>
        ))}
        {gamedays.map((g) => (
          <li key={g.id}>
            <Link to={`/chaos/gamedays/${g.id}`} className="flex items-center gap-3 px-4 py-2.5 text-[13px] hover:bg-zinc-800/30">
              <Swords className="size-4 shrink-0 text-zinc-500" />
              <span className="min-w-0 flex-1 truncate font-medium text-zinc-100">{g.name}</span>
              <Badge tone="violet">Game day running</Badge>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Stats({ experiments }: { experiments: Experiment[] }) {
  const scores = useScores();
  const s = useMemo(() => {
    const ran = experiments.filter((e) => e.lastVerdict);
    const held = ran.filter((e) => e.lastVerdict === 'held').length;
    const scheduled = experiments.filter((e) => e.scheduleEnabled && e.nextRunAt).length;
    return { total: experiments.length, held, failed: ran.filter((e) => e.lastVerdict === 'failed').length, ran: ran.length, scheduled };
  }, [experiments]);
  const worst = scores.data?.find((x) => x.score !== null);
  const scored = (scores.data ?? []).filter((x) => x.score !== null);
  const avg = scored.length ? Math.round(scored.reduce((a, x) => a + (x.score ?? 0), 0) / scored.length) : null;
  const coverage = useMemo(() => {
    const rows = scores.data ?? [];
    const expected = rows.reduce((a, r) => a + r.detection.expected, 0);
    const fired = rows.reduce((a, r) => a + r.detection.fired, 0);
    return expected ? Math.round((fired / expected) * 100) : null;
  }, [scores.data]);
  return (
    <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat label="Experiments" value={s.total} sub={`${s.scheduled} scheduled`} icon={<FlaskConical />} />
      <Stat label="Hypotheses holding" value={s.ran ? `${s.held}/${s.ran}` : '—'} sub={s.failed ? `${s.failed} failing on the last run` : 'by last run'} icon={<ShieldCheck />} tone={s.failed ? 'rose' : s.ran ? 'emerald' : undefined} />
      <Stat label="Detection coverage" value={coverage === null ? '—' : `${coverage}%`} sub="expected alerts that fired, 90 days" icon={<Radar />} tone={coverage === null ? undefined : coverage >= 90 ? 'emerald' : coverage >= 70 ? 'amber' : 'rose'} to="/chaos/score" />
      <Stat
        label="Resilience score"
        value={avg === null ? '—' : avg}
        sub={worst ? `weakest: ${worst.serviceName} (${worst.grade})` : 'run experiments and drills to score'}
        icon={<CirclePlay />}
        to="/chaos/score"
      />
    </div>
  );
}

const VERDICT_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'failed', label: 'Failing' },
  { value: 'held', label: 'Holding' },
  { value: 'never', label: 'Never run' },
];

export function ExperimentList() {
  useDocumentTitle('Chaos experiments');
  const q = useExperiments();
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [verdict, setVerdict] = useState('all');
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (q.data ?? []).filter((e) => {
      if (needle && !`${e.name} ${e.serviceName ?? ''} ${e.team} ${e.tags.join(' ')}`.toLowerCase().includes(needle)) return false;
      if (verdict === 'never') return !e.lastRunAt;
      if (verdict !== 'all') return e.lastVerdict === verdict;
      return true;
    });
  }, [q.data, search, verdict]);

  return (
    <div>
      <ChaosHeader
        title="Chaos engineering"
        description="Inject bounded faults, check the steady state holds, and prove the right monitor fires and pages."
        actions={
          canEdit && (
            <ButtonLink to="/chaos/experiments/new" variant="primary" icon={<Plus />}>
              New experiment
            </ButtonLink>
          )
        }
      />
      <LiveRuns />
      <QueryState query={q}>
        {(experiments) =>
          experiments.length === 0 ? (
            <EmptyState
              icon={<Bomb />}
              title="No experiments yet"
              description="An experiment states a hypothesis (“checkout survives +300 ms on payments”), injects a fault into chosen targets, watches guardrails, and checks the alerts you expect actually fire and page."
              action={
                canEdit && (
                  <ButtonLink to="/chaos/experiments/new" variant="primary" icon={<Plus />}>
                    Design your first experiment
                  </ButtonLink>
                )
              }
            />
          ) : (
            <>
              <Stats experiments={experiments} />
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <SearchInput value={search} onChange={setSearch} placeholder="Search experiments, services, tags…" className="sm:w-72" />
                <SegmentedControl value={verdict} onChange={setVerdict} options={VERDICT_FILTERS} />
              </div>
              <Card className="overflow-hidden">
                <Table>
                  <THead>
                    <TH>Experiment</TH>
                    <TH>Faults</TH>
                    <TH>Environment</TH>
                    <TH>Last run</TH>
                    <TH>Result</TH>
                    <TH>Next scheduled</TH>
                  </THead>
                  <tbody>
                    {rows.map((e) => (
                      <TR key={e.id} onClick={() => navigate(`/chaos/experiments/${e.id}`)}>
                        <TD>
                          <div className="font-medium text-zinc-100">{e.name}</div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-zinc-500">
                            {e.serviceName && <span>{e.serviceName}</span>}
                            {e.serviceName && <span className="text-zinc-700">·</span>}
                            <span>{formatSec(e.plannedSec)} planned</span>
                            {e.approvedVersion === e.version && (
                              <Badge tone="emerald" className="!py-0">
                                approved v{e.version}
                              </Badge>
                            )}
                          </div>
                        </TD>
                        <TD>
                          <div className="flex max-w-xs flex-wrap gap-1">
                            {[...new Set(e.faults)].slice(0, 3).map((f) => (
                              <Badge key={f} tone="neutral">
                                {faultSpec(f)?.name ?? f}
                              </Badge>
                            ))}
                            {new Set(e.faults).size > 3 && <Badge tone="neutral">+{new Set(e.faults).size - 3}</Badge>}
                            {e.faults.length === 0 && <span className="text-xs text-zinc-600">No faults</span>}
                          </div>
                        </TD>
                        <TD>
                          <EnvBadge env={e.environment} />
                        </TD>
                        <TD>
                          {e.lastRunAt ? (
                            <div className="flex items-center gap-2">
                              {e.lastStatus && e.lastStatus !== 'completed' && <RunStatusBadge status={e.lastStatus} />}
                              <RelativeTime value={e.lastRunAt} className="text-xs text-zinc-400" />
                            </div>
                          ) : (
                            <span className="text-xs text-zinc-600">Never</span>
                          )}
                        </TD>
                        <TD>
                          <VerdictBadge verdict={e.lastVerdict} />
                        </TD>
                        <TD>
                          {e.scheduleEnabled && e.nextRunAt ? (
                            <span className="flex items-center gap-1.5 text-xs text-zinc-400">
                              <CalendarClock className="size-3.5 text-zinc-500" />
                              <RelativeTime value={e.nextRunAt} />
                            </span>
                          ) : (
                            <span className="text-xs text-zinc-600">—</span>
                          )}
                        </TD>
                      </TR>
                    ))}
                    {rows.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-4 py-10 text-center text-[13px] text-zinc-500">
                          No experiments match.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </Table>
              </Card>
            </>
          )
        }
      </QueryState>
    </div>
  );
}
