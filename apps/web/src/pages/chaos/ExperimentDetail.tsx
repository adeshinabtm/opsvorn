import { clsx } from 'clsx';
import { CalendarClock, CircleCheck, CircleX, Copy, EllipsisVertical, FlaskConical, Pencil, Play, Radar, ShieldCheck, Stamp, Trash2, TriangleAlert, Wand2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { faultSpec, stagesOf, type ChaosCheck, type ChaosDetection, type DryRunResult } from '@shared/chaos';
import { DescriptionList, PageHeader, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Menu, type MenuItem } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime } from '../../lib/format';
import { useAction, useDocumentTitle, useMonitors, useServices, useSlos } from '../../lib/hooks';
import { KIND_META } from './Builder';
import { chaosApi, useExperiment, type ExperimentDetail as Detail, type RunSummary } from './api';
import { EnvBadge, formatSec, KillSwitchBanner, RiskBadge, RunStatusBadge, VerdictBadge } from './common';

export function ExperimentDetail() {
  const { id } = useParams();
  const q = useExperiment(id);
  useDocumentTitle(q.data?.name ?? 'Experiment');
  return <QueryState query={q}>{(e) => <DetailBody e={e} />}</QueryState>;
}

function DetailBody({ e }: { e: Detail }) {
  const navigate = useNavigate();
  const user = useUser();
  const canEdit = useCan('responder');
  const isAdmin = useCan('admin');
  const [params, setParams] = useSearchParams();
  const [dry, setDry] = useState<DryRunResult | null>(null);
  const approved = e.approvedVersion === e.version;
  const live = e.runs.find((r) => r.status === 'queued' || r.status === 'running');

  const dryRun = useAction(() => chaosApi.dryRun(e.id), { onSuccess: setDry });
  const auto = useRef(false);
  useEffect(() => {
    if (params.get('dryrun') && !auto.current && canEdit) {
      auto.current = true;
      dryRun.mutate();
      setParams({}, { replace: true });
    }
  }, [params, canEdit, dryRun, setParams]);

  const run = useAction(
    async () => {
      if (e.environment === 'production') {
        const ok = await confirmDialog({
          title: `Run “${e.name}” in production?`,
          message: `This injects real faults into production targets for up to ${formatSec(e.plannedSec)}. Guardrails halt it and roll back if the steady state breaks.`,
          confirmLabel: 'Start the experiment',
          danger: true,
          typeToConfirm: 'production',
        });
        if (!ok) return null;
      }
      return chaosApi.run(e.id);
    },
    {
      invalidate: [['chaos']],
      onSuccess: (r) => r && navigate(`/chaos/runs/${r.id}`),
    },
  );
  const approve = useAction(() => chaosApi.approve(e.id, e.version), { invalidate: [['chaos']], success: `Version ${e.version} approved` });
  const clone = useAction(() => chaosApi.cloneExperiment(e.id), { invalidate: [['chaos', 'experiments']], success: 'Experiment cloned', onSuccess: (c) => navigate(`/chaos/experiments/${c.id}/edit`) });
  const remove = useAction(() => chaosApi.deleteExperiment(e.id), { invalidate: [['chaos']], success: 'Experiment deleted', onSuccess: () => navigate('/chaos') });

  const blocking = e.problems.filter((p) => p.code !== 'running');
  const selfApproval = e.updatedByName !== null && e.updatedByName === user.name && !isAdmin;
  const menu: MenuItem[] = [
    { label: 'Clone', icon: <Copy />, onClick: () => clone.mutate() },
    'divider',
    {
      label: 'Delete',
      icon: <Trash2 />,
      danger: true,
      disabled: Boolean(live),
      onClick: async () => {
        if (await confirmDialog({ title: `Delete “${e.name}”?`, message: 'Its run history is deleted too.', confirmLabel: 'Delete', danger: true })) remove.mutate();
      },
    },
  ];

  return (
    <div>
      <PageHeader
        title={e.name}
        description={e.hypothesis || undefined}
        icon={<FlaskConical />}
        back={{ to: '/chaos', label: 'Chaos experiments' }}
        meta={
          <>
            <EnvBadge env={e.environment} />
            {e.serviceName && <Badge tone="neutral">{e.serviceName}</Badge>}
            <span>v{e.version}</span>
            {e.approvalRequired &&
              (approved ? (
                <Badge tone="emerald" icon={<Stamp />}>
                  Approved by {e.approvedByName ?? 'someone'}
                </Badge>
              ) : (
                <Badge tone="amber" icon={<Stamp />}>
                  Needs approval
                </Badge>
              ))}
            {e.scheduleEnabled && e.nextRunAt && (
              <span className="flex items-center gap-1">
                <CalendarClock className="size-3.5" /> next <RelativeTime value={e.nextRunAt} />
              </span>
            )}
            <span>{formatSec(e.plannedSec)} planned</span>
          </>
        }
        actions={
          canEdit && (
            <>
              {e.approvalRequired && !approved && (
                <Button icon={<Stamp />} loading={approve.isPending} disabled={selfApproval} title={selfApproval ? 'Someone other than the last editor must approve' : undefined} onClick={() => approve.mutate()}>
                  Approve v{e.version}
                </Button>
              )}
              <Button icon={<Wand2 />} loading={dryRun.isPending} onClick={() => dryRun.mutate()}>
                Dry run
              </Button>
              <Button variant="secondary" icon={<Pencil />} onClick={() => navigate(`/chaos/experiments/${e.id}/edit`)}>
                Edit
              </Button>
              {live ? (
                <Button variant="primary" icon={<Radar />} onClick={() => navigate(`/chaos/runs/${live.id}`)}>
                  Watch live run
                </Button>
              ) : (
                <Button variant="primary" icon={<Play />} loading={run.isPending} disabled={blocking.length > 0} title={blocking[0]?.message} onClick={() => run.mutate()}>
                  Run experiment
                </Button>
              )}
              <Menu
                items={menu}
                trigger={({ toggle }) => (
                  <IconButton label="More actions" variant="secondary" onClick={toggle}>
                    <EllipsisVertical />
                  </IconButton>
                )}
              />
            </>
          )
        }
      />
      <KillSwitchBanner />

      {blocking.length > 0 && (
        <div className="mb-5 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-4 py-3">
          <div className="mb-1 flex items-center gap-2 text-[13px] font-medium text-amber-200">
            <TriangleAlert className="size-4" /> This experiment cannot start right now
          </div>
          <ul className="ml-6 list-disc text-xs text-amber-100/80">
            {blocking.map((p) => (
              <li key={p.code + p.message}>{p.message}</li>
            ))}
          </ul>
        </div>
      )}

      {dry && <DryRunPanel result={dry} onClose={() => setDry(null)} />}

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1fr_380px]">
        <div className="flex min-w-0 flex-col gap-5">
          <RunsCard runs={e.runs} />
          <PlanCard e={e} />
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <GuardrailsCard checks={e.definition.checks} haltOnFailure={e.definition.stop.haltOnCheckFailure} incident={e.definition.stop.incidentSeverity} />
          <DetectionsCard detections={e.definition.detections} />
          <SectionCard title="Details">
            <DescriptionList
              items={[
                ['Team', e.team || '—'],
                ['Tags', e.tags.length ? e.tags.join(', ') : '—'],
                [
                  'Blast radius',
                  `≤ ${e.definition.blastRadius.maxTargets} target${e.definition.blastRadius.maxTargets === 1 ? '' : 's'} and ≤ ${e.definition.blastRadius.maxPercent}% of matches per target`,
                ],
                e.definition.blastRadius.window && [
                  'Window',
                  `${e.definition.blastRadius.window.days.map((d) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]).join(', ')} ${e.definition.blastRadius.window.startHour}:00–${e.definition.blastRadius.window.endHour}:00 ${e.definition.blastRadius.window.timezone}`,
                ],
                ['Schedule', e.scheduleEnabled && e.scheduleCron ? `${e.scheduleCron} (${e.scheduleTimezone})` : 'Manual'],
                ['Created by', e.createdByName ?? '—'],
                ['Last edited', <span key="u">{e.updatedByName ?? '—'} · <RelativeTime value={e.updatedAt} /></span>],
                e.approvedAt && ['Approved', `v${e.approvedVersion} by ${e.approvedByName ?? '—'} on ${formatDateTime(e.approvedAt)}`],
              ]}
            />
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

function RunsCard({ runs }: { runs: RunSummary[] }) {
  const navigate = useNavigate();
  return (
    <SectionCard
      title="Runs"
      description={runs.length ? <VerdictStrip runs={runs} /> : 'No runs yet. Dry run first to see exactly what would happen.'}
      bodyClassName="p-0"
    >
      {runs.length === 0 ? (
        <div className="px-4 py-8 text-center text-[13px] text-zinc-500">Nothing has run yet.</div>
      ) : (
        <Table>
          <THead>
            <TH>Started</TH>
            <TH>Status</TH>
            <TH>Result</TH>
            <TH>Findings</TH>
            <TH>Duration</TH>
            <TH>Trigger</TH>
          </THead>
          <tbody>
            {runs.map((r) => (
              <TR key={r.id} onClick={() => navigate(`/chaos/runs/${r.id}`)}>
                <TD>
                  <RelativeTime value={r.startedAt ?? r.createdAt} className="text-zinc-300" />
                </TD>
                <TD>
                  <RunStatusBadge status={r.status} />
                </TD>
                <TD>
                  <VerdictBadge verdict={r.verdict} short />
                </TD>
                <TD>
                  <FindingCount findings={r.findings} />
                </TD>
                <TD className="tabular text-xs text-zinc-400">{r.startedAt ? formatSec(((r.endedAt ? Date.parse(r.endedAt) : Date.now()) - Date.parse(r.startedAt)) / 1000) : '—'}</TD>
                <TD className="text-xs text-zinc-500">{r.trigger}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}

export function FindingCount({ findings }: { findings: RunSummary['findings'] }) {
  const crit = findings.filter((f) => f.severity === 'critical').length;
  const warn = findings.filter((f) => f.severity === 'warning').length;
  if (!crit && !warn) return <span className="text-xs text-zinc-600">None</span>;
  return (
    <span className="flex gap-1">
      {crit > 0 && <Badge tone="rose">{crit} critical</Badge>}
      {warn > 0 && <Badge tone="amber">{warn} warning{warn === 1 ? '' : 's'}</Badge>}
    </span>
  );
}

/** Last results as coloured squares, oldest left. */
function VerdictStrip({ runs }: { runs: RunSummary[] }) {
  const recent = [...runs].slice(0, 20).reverse();
  return (
    <span className="mt-1 flex items-center gap-0.5">
      {recent.map((r) => (
        <Link
          key={r.id}
          to={`/chaos/runs/${r.id}`}
          title={`${r.verdict ?? r.status} · ${r.startedAt ? formatDateTime(r.startedAt) : ''}`}
          className={clsx(
            'h-3 w-2 rounded-[2px]',
            r.verdict === 'held' ? 'bg-emerald-500/80' : r.verdict === 'failed' ? 'bg-rose-500/80' : r.verdict === 'inconclusive' ? 'bg-amber-500/70' : 'bg-sky-500/70',
          )}
        />
      ))}
    </span>
  );
}

function PlanCard({ e }: { e: Detail }) {
  const def = e.definition;
  const stages = stagesOf(def.steps);
  return (
    <SectionCard title="Plan" description={`${def.targets.length} target${def.targets.length === 1 ? '' : 's'} · ${stages.length} stage${stages.length === 1 ? '' : 's'} · observe ${formatSec(def.observeSec)} · recovery ${formatSec(def.recoverySec)}`}>
      <ol className="flex flex-col gap-3">
        {stages.map((stage, i) => (
          <li key={i} className="flex gap-3">
            <span className="tabular mt-0.5 flex size-5 shrink-0 items-center justify-center rounded bg-zinc-800 text-[11px] text-zinc-400">{i + 1}</span>
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              {stage.map((s) => {
                if (s.kind === 'wait') return <div key={s.id} className="text-[13px] text-zinc-400">Pause {formatSec(s.durationSec)}</div>;
                const spec = faultSpec(s.fault);
                const t = def.targets.find((x) => x.id === s.targetId);
                const K = t ? KIND_META[t.selector.kind] : null;
                const params = Object.entries(s.params).filter(([, v]) => v !== '' && v !== null && v !== undefined);
                return (
                  <div key={s.id} className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-medium text-zinc-100">{s.name || spec?.name || s.fault}</span>
                      {spec && <RiskBadge risk={spec.risk} />}
                      <span className="text-xs text-zinc-500">
                        {spec?.oneShot ? 'then watch' : 'for'} {formatSec(s.durationSec)}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
                      {t && K && (
                        <span className="flex items-center gap-1">
                          <K.icon className="size-3.5" /> {t.name}
                        </span>
                      )}
                      {params.map(([k, v]) => {
                        const p = spec?.params.find((x) => x.key === k);
                        return (
                          <span key={k} className="font-mono text-[11px] text-zinc-400">
                            {p?.label ?? k}: {String(v)}
                            {p?.unit && typeof v === 'number' ? ` ${v === 1 ? p.unit.replace(/^(pod|process)e?s$/, '$1') : p.unit}` : ''}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </li>
        ))}
        {stages.length === 0 && <li className="text-[13px] text-zinc-500">No steps.</li>}
      </ol>
    </SectionCard>
  );
}

export function useCheckLabel() {
  const monitors = useMonitors();
  const slos = useSlos();
  const services = useServices();
  return {
    check: (c: ChaosCheck) =>
      c.kind === 'monitor'
        ? `${monitors.data?.find((m) => m.id === c.monitorId)?.name ?? 'Monitor'} stays up`
        : c.kind === 'slo'
          ? `${slos.data?.find((s) => s.id === c.sloId)?.name ?? 'SLO'} burn < ${c.maxBurnRate}× (${c.window ?? '5m'})`
          : `${c.name}: ${c.reducer === 'overall' ? '' : `${c.reducer} `}${c.op} ${c.threshold}`,
    detection: (d: ChaosDetection) =>
      d.kind === 'monitor'
        ? `${monitors.data?.find((m) => m.id === d.monitorId)?.name ?? 'Monitor'} fires`
        : `An alert opens on ${services.data?.find((s) => s.id === d.serviceId)?.name ?? 'the service'}`,
  };
}

function GuardrailsCard({ checks, haltOnFailure, incident }: { checks: ChaosCheck[]; haltOnFailure: boolean; incident: string | null }) {
  const label = useCheckLabel();
  return (
    <SectionCard title="Guardrails" icon={<ShieldCheck />} description={haltOnFailure ? 'A failing guardrail halts the run and rolls back.' : 'Failures are recorded; the run continues.'}>
      <ul className="flex flex-col gap-1.5 text-[13px]">
        {checks.map((c) => (
          <li key={c.id} className="flex items-center gap-2 text-zinc-300">
            <CircleCheck className="size-3.5 shrink-0 text-emerald-400/70" />
            {label.check(c)}
          </li>
        ))}
        {incident && (
          <li className="flex items-center gap-2 text-zinc-300">
            <CircleCheck className="size-3.5 shrink-0 text-emerald-400/70" />
            No {incident} or worse incident is declared
          </li>
        )}
        {checks.length === 0 && !incident && <li className="text-xs text-amber-300/90">No guardrails configured.</li>}
      </ul>
    </SectionCard>
  );
}

function DetectionsCard({ detections }: { detections: ChaosDetection[] }) {
  const label = useCheckLabel();
  return (
    <SectionCard title="Expected detections" icon={<Radar />} description="Each must fire in time or the run reports a detection gap.">
      <ul className="flex flex-col gap-1.5 text-[13px]">
        {detections.map((d) => (
          <li key={d.id} className="flex items-center gap-2 text-zinc-300">
            <Radar className="size-3.5 shrink-0 text-accent-300/80" />
            <span className="min-w-0 flex-1">
              {label.detection(d)} within {formatSec(d.withinSec)}
              {d.requirePage && <span className="text-zinc-500"> and pages someone</span>}
            </span>
          </li>
        ))}
        {detections.length === 0 && <li className="text-xs text-zinc-500">None. Add one to test your alerting, not just your system.</li>}
      </ul>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- dry run

function DryRunPanel({ result, onClose }: { result: DryRunResult; onClose: () => void }) {
  const label = useCheckLabel();
  // Each target lists its own warnings below.
  const warnings = result.warnings.filter((w) => !result.targets.some((t) => t.warnings.some((x) => w.endsWith(x))));
  return (
    <Card className={clsx('mb-5 overflow-hidden', result.ok ? 'border-emerald-500/30' : 'border-amber-500/40')}>
      <div className={clsx('flex items-center gap-2 px-4 py-3', result.ok ? 'bg-emerald-500/[0.06]' : 'bg-amber-500/[0.06]')}>
        {result.ok ? <CircleCheck className="size-4 text-emerald-300" /> : <TriangleAlert className="size-4 text-amber-300" />}
        <span className="text-[13px] font-semibold text-zinc-100">Dry run: {result.ok ? 'ready to run' : 'would not start'}</span>
        <span className="text-xs text-zinc-500">· nothing was injected · up to {formatSec(result.plannedSec)}</span>
        <span className="flex-1" />
        <IconButton label="Close dry run" size="sm" onClick={onClose}>
          <X />
        </IconButton>
      </div>
      <div className="grid grid-cols-1 gap-5 p-4 lg:grid-cols-2">
        <div className="flex flex-col gap-4">
          {(result.problems.length > 0 || warnings.length > 0) && (
            <div className="flex flex-col gap-1 text-xs">
              {result.problems.map((p) => (
                <div key={p.code + p.message} className="flex items-start gap-1.5 text-rose-300">
                  <CircleX className="mt-px size-3.5 shrink-0" /> {p.message}
                </div>
              ))}
              {warnings.map((w) => (
                <div key={w} className="flex items-start gap-1.5 text-amber-300">
                  <TriangleAlert className="mt-px size-3.5 shrink-0" /> {w}
                </div>
              ))}
            </div>
          )}
          <div>
            <h4 className="mb-2 text-xs font-medium text-zinc-400">Targets it would hit</h4>
            <ul className="flex flex-col gap-2">
              {result.targets.map((t) => (
                <li key={t.targetId} className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-zinc-200">{t.name}</span>
                    <span className="text-zinc-500">
                      {t.selected.length} of {t.matched} matched
                    </span>
                  </div>
                  {t.error && <div className="mt-1 text-rose-300">{t.error}</div>}
                  {t.warnings.map((w) => (
                    <div key={w} className="mt-1 text-amber-300">
                      {w}
                    </div>
                  ))}
                  {t.selected.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {t.selected.map((s) => (
                        <span key={s.id} className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
                          {s.label}
                        </span>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </div>
        <div className="flex flex-col gap-4">
          <div>
            <h4 className="mb-2 text-xs font-medium text-zinc-400">Steady state right now</h4>
            <ul className="flex flex-col gap-1 text-xs">
              {result.checks.map((c) => (
                <li key={c.checkId} className="flex items-center gap-2">
                  {c.ok === false ? <CircleX className="size-3.5 text-rose-400" /> : c.ok ? <CircleCheck className="size-3.5 text-emerald-400" /> : <span className="size-3.5 rounded-full border border-zinc-600" />}
                  <span className="text-zinc-300">{c.label}</span>
                  <span className="text-zinc-500">{c.message}</span>
                </li>
              ))}
              {result.checks.length === 0 && <li className="text-zinc-500">No guardrails.</li>}
            </ul>
          </div>
          <div>
            <h4 className="mb-2 text-xs font-medium text-zinc-400">Timeline</h4>
            <ol className="flex flex-col gap-1 text-xs">
              {result.stages.map((s) => (
                <li key={s.index} className="flex gap-2">
                  <span className="tabular w-14 shrink-0 text-zinc-500">+{formatSec(s.startSec)}</span>
                  <span className="text-zinc-300">
                    {s.steps.map((st) => `${st.name}${st.kind === 'fault' ? ` → ${st.targets} target${st.targets === 1 ? '' : 's'}${st.where === 'runner' ? ' from a private location' : ''}` : ''}`).join(' + ')} for {formatSec(s.durationSec)}
                  </span>
                </li>
              ))}
            </ol>
          </div>
          {result.detections.length > 0 && (
            <div>
              <h4 className="mb-2 text-xs font-medium text-zinc-400">Would expect</h4>
              <ul className="flex flex-col gap-1 text-xs text-zinc-300">
                {result.detections.map((d) => (
                  <li key={d.detectionId} className="flex items-center gap-2">
                    <Radar className="size-3.5 text-accent-300/80" />{' '}
                    {d.label || `${label.detection({ id: d.detectionId, kind: d.kind, withinSec: d.withinSec } as ChaosDetection)} within ${formatSec(d.withinSec)}`}
                    {d.requirePage && ' + page'}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex flex-wrap gap-2 text-xs">
            <Badge tone={result.approval.required ? (result.approval.approved ? 'emerald' : 'amber') : 'neutral'}>
              {result.approval.required ? (result.approval.approved ? `v${result.approval.version} approved` : `v${result.approval.version} needs approval`) : 'No approval needed'}
            </Badge>
            <Badge tone={result.window.open ? 'neutral' : 'amber'}>{result.window.description ? `${result.window.open ? 'Inside' : 'Outside'} window: ${result.window.description}` : 'Any time'}</Badge>
            {result.killSwitch.engaged && <Badge tone="rose">Kill switch engaged</Badge>}
          </div>
        </div>
      </div>
    </Card>
  );
}
