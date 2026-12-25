import { clsx } from 'clsx';
import { CircleAlert, CircleCheck, CircleDashed, CircleX, Flame, Hand, LifeBuoy, ListTree, Radar, RotateCcw, ScrollText, ShieldCheck, Siren, TriangleAlert, Zap } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { Line, LineChart, ReferenceArea, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { faultSpec, type CheckState, type ChaosSample, type DetectionResult, type JournalEntry, type PhaseState, type RunEvent, type StepState } from '@shared/chaos';
import { DescriptionList, PageHeader, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { chaosApi, useRun, type RunDetail as Detail } from './api';
import { EnvBadge, formatSec, HALT_LABELS, KillSwitchBanner, PhaseBar, RunStatusBadge, VerdictBadge } from './common';

export function RunDetail() {
  const { id } = useParams();
  const q = useRun(id);
  useDocumentTitle(q.data ? `${q.data.name} run` : 'Chaos run');
  return <QueryState query={q}>{(r) => <RunBody r={r} />}</QueryState>;
}

/** Re-renders every second while `on`. */
function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [on]);
  return on ? now : Date.now();
}

function RunBody({ r }: { r: Detail }) {
  const canRun = useCan('responder');
  const isAdmin = useCan('admin');
  const now = useNow(r.live);
  const [halting, setHalting] = useState(false);
  const started = r.startedAt ? Date.parse(r.startedAt) : null;
  const elapsed = started ? ((r.endedAt ? Date.parse(r.endedAt) : now) - started) / 1000 : null;
  const recover = useAction(() => chaosApi.recover(r.id), { invalidate: [['chaos']], success: 'Rolled back and closed' });
  const injectPhase = r.phases.find((p) => p.phase === 'inject');

  return (
    <div>
      <PageHeader
        title={r.name}
        icon={<Zap />}
        back={{ to: `/chaos/experiments/${r.experimentId}`, label: 'Experiment' }}
        meta={
          <>
            <RunStatusBadge status={r.status} />
            {r.verdict && <VerdictBadge verdict={r.verdict} />}
            <EnvBadge env={r.environment} />
            {r.serviceName && <Badge tone="neutral">{r.serviceName}</Badge>}
            <span>
              {r.trigger === 'manual' ? `Started by ${r.triggeredByName ?? 'someone'}` : r.trigger === 'schedule' ? 'Scheduled' : 'Game day'}{' '}
              <RelativeTime value={r.startedAt ?? r.createdAt} />
            </span>
            {elapsed !== null && <span className="tabular">{formatSec(elapsed)}</span>}
            <span>v{r.experimentVersion}</span>
            {r.gamedayId && (
              <Link className="text-accent-300 hover:underline" to={`/chaos/gamedays/${r.gamedayId}`}>
                Game day
              </Link>
            )}
          </>
        }
        actions={
          <>
            {r.live && !r.driven && isAdmin && (
              <Button
                icon={<LifeBuoy />}
                loading={recover.isPending}
                onClick={async () => {
                  if (
                    await confirmDialog({
                      title: 'Recover this run?',
                      message: 'No process is driving it. Recovering replays its rollback journal, then closes the run as halted.',
                      confirmLabel: 'Roll back and close',
                    })
                  )
                    recover.mutate();
                }}
              >
                Recover
              </Button>
            )}
            {r.live && canRun && (
              <Button variant="danger" icon={<Hand />} onClick={() => setHalting(true)}>
                Halt and roll back
              </Button>
            )}
          </>
        }
      />
      <KillSwitchBanner />
      <HaltModal runId={r.id} open={halting} onClose={() => setHalting(false)} />

      {r.live && !r.driven && (
        <Banner tone="amber" icon={<TriangleAlert />} title="Nothing is driving this run">
          The process that started it stopped (a restart or another server instance). Its faults expire with their leases; an admin can recover it now to roll back immediately.
        </Banner>
      )}
      {r.haltedBy && (
        <Banner tone={r.haltedBy === 'guardrail' || r.haltedBy === 'incident' ? 'rose' : 'amber'} icon={<Hand />} title={HALT_LABELS[r.haltedBy] ?? r.haltedBy}>
          {r.haltReason}
        </Banner>
      )}

      <div className="mb-5 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3">
        <PhaseBar phases={r.phases} />
        <PhaseTimes phases={r.phases} now={now} />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1fr_400px]">
        <div className="flex min-w-0 flex-col gap-5">
          <ChecksCard checks={r.checks} samples={r.samples} inject={injectPhase} live={r.live} />
          <StepsCard steps={r.steps} />
          <EventsCard events={r.events} steps={r.steps} />
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <FindingsCard r={r} />
          <DetectionsCard detections={r.detections} faultStartedAt={r.faultStartedAt} />
          <JournalCard journal={r.journal} />
          <TargetsCard r={r} />
        </div>
      </div>
    </div>
  );
}

function Banner({ tone, icon, title, children }: { tone: 'amber' | 'rose'; icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div
      className={clsx(
        'mb-4 flex items-start gap-3 rounded-xl border px-4 py-3 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0',
        tone === 'rose' ? 'border-rose-500/30 bg-rose-500/[0.07] text-rose-200' : 'border-amber-500/30 bg-amber-500/[0.06] text-amber-200',
      )}
    >
      {icon}
      <div className="min-w-0">
        <div className="text-[13px] font-medium">{title}</div>
        {children && <div className="mt-0.5 text-xs opacity-80">{children}</div>}
      </div>
    </div>
  );
}

function PhaseTimes({ phases, now }: { phases: PhaseState[]; now: number }) {
  return (
    <div className="mt-2 grid grid-cols-5 gap-1 text-center text-[11px] text-zinc-500">
      {['precheck', 'inject', 'observe', 'rollback', 'postcheck'].map((name) => {
        const p = phases.find((x) => x.phase === name);
        const s = p?.startedAt ? Date.parse(p.startedAt) : null;
        const e = p?.endedAt ? Date.parse(p.endedAt) : p?.status === 'running' ? now : null;
        return (
          <div key={name} className="truncate" title={p?.message}>
            {s !== null && e !== null ? formatSec((e - s) / 1000) : p?.status === 'skipped' ? 'skipped' : ''}
            {p?.message && <span className="block truncate text-zinc-600">{p.message}</span>}
          </div>
        );
      })}
    </div>
  );
}

function HaltModal({ runId, open, onClose }: { runId: string; open: boolean; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const halt = useAction(() => chaosApi.halt(runId, reason.trim()), {
    invalidate: [['chaos']],
    success: 'Halting: rolling back now',
    onSuccess: () => {
      setReason('');
      onClose();
    },
  });
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Halt this run"
      description="Every active fault is reverted right away and the run ends as inconclusive."
      icon={<Hand />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" icon={<Hand />} loading={halt.isPending} onClick={() => halt.mutate()}>
            Halt and roll back
          </Button>
        </>
      }
    >
      <Field label="Why?" hint="Shown on the run and in the after-action report.">
        <Textarea autoFocus rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Customers are seeing errors on checkout" />
      </Field>
    </Modal>
  );
}

// ---------------------------------------------------------------- guardrails

function ChecksCard({ checks, samples, inject, live }: { checks: CheckState[]; samples: ChaosSample[]; inject: PhaseState | undefined; live: boolean }) {
  const failing = checks.filter((c) => c.ok === false).length;
  const breached = live ? 0 : checks.filter((c) => samples.some((s) => s.bad?.includes(c.checkId))).length;
  const plural = checks.length === 1 ? '' : 's';
  return (
    <SectionCard
      title="Steady state"
      icon={<ShieldCheck />}
      description={
        checks.length === 0
          ? 'No guardrails: only a person or the kill switch can stop this run.'
          : failing
            ? `${failing} of ${checks.length} guardrail${plural} failing`
            : breached
              ? `${breached} of ${checks.length} guardrail${plural} breached during the run, then recovered`
              : `${checks.length} guardrail${plural} ${live ? 'holding' : 'held'}`
      }
      bodyClassName="p-0"
    >
      {checks.length > 0 && (
        <ul className="divide-y divide-zinc-800/70">
          {checks.map((c) => (
            <CheckRow key={c.checkId} check={c} samples={samples} inject={inject} live={live} />
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function CheckRow({ check, samples, inject, live }: { check: CheckState; samples: ChaosSample[]; inject: PhaseState | undefined; live: boolean }) {
  const data = useMemo(
    () => samples.map((s) => ({ t: s.t, v: s.v[check.checkId] ?? null, bad: s.bad?.includes(check.checkId) ? (s.v[check.checkId] ?? 0) : null })),
    [samples, check.checkId],
  );
  const hasValues = data.some((d) => d.v !== null);
  const recovered = !live && check.ok === true && data.some((d) => d.bad !== null);
  const x1 = inject?.startedAt ? Date.parse(inject.startedAt) : null;
  const x2 = inject?.endedAt ? Date.parse(inject.endedAt) : data.length ? data[data.length - 1]!.t : null;
  return (
    <li className="flex items-center gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {check.ok === false ? (
            <CircleX className="size-4 shrink-0 text-rose-400" />
          ) : recovered ? (
            <CircleAlert className="size-4 shrink-0 text-amber-400" aria-label="Breached during the run, then recovered" />
          ) : check.ok ? (
            <CircleCheck className="size-4 shrink-0 text-emerald-400" />
          ) : (
            <CircleDashed className="size-4 shrink-0 text-zinc-500" />
          )}
          <span className="truncate text-[13px] font-medium text-zinc-200">{check.label}</span>
        </div>
        <div className="mt-0.5 truncate pl-6 text-xs text-zinc-500">
          {check.value !== null && check.kind !== 'monitor' && (
            <span className="tabular mr-2 text-zinc-300">
              {Number.isInteger(check.value) ? check.value : check.value.toFixed(2)}
              {check.unit ? ` ${check.unit}` : ''}
            </span>
          )}
          {check.message}
          {check.failures > 0 && <span className="text-rose-300"> · {check.failures} failed reading{check.failures === 1 ? '' : 's'}</span>}
        </div>
      </div>
      <div className="h-12 w-56 shrink-0" aria-label={`${check.label} over the run`}>
        {hasValues ? (
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <LineChart data={data} margin={{ top: 4, right: 2, bottom: 4, left: 2 }}>
              <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} hide />
              <YAxis hide domain={['auto', 'auto']} />
              {x1 !== null && x2 !== null && <ReferenceArea x1={x1} x2={x2} fill="#f43f5e" fillOpacity={0.07} ifOverflow="hidden" />}
              <Tooltip
                isAnimationActive={false}
                cursor={{ stroke: 'var(--color-zinc-600)' }}
                content={(p) => {
                  const row = p.payload?.[0]?.payload as { t: number; v: number | null; bad: number | null } | undefined;
                  if (!p.active || !row) return null;
                  return (
                    <div className="rounded-md border border-zinc-700 bg-zinc-900/95 px-2 py-1 text-[11px] text-zinc-300 shadow-xl">
                      {formatDateTime(row.t, { second: '2-digit' })}: <span className="tabular font-medium text-zinc-100">{row.v ?? 'no data'}</span>
                      {row.bad !== null && <span className="text-rose-300"> failing</span>}
                    </div>
                  );
                }}
              />
              <Line type="monotone" dataKey="v" stroke="#818cf8" strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls />
              <Line type="monotone" dataKey="bad" stroke="transparent" dot={{ r: 2.5, fill: '#f43f5e', stroke: 'none' }} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        ) : (
          <div className="flex h-full items-center justify-center text-[11px] text-zinc-600">{samples.length ? 'No numeric readings' : 'No readings yet'}</div>
        )}
      </div>
    </li>
  );
}

// ---------------------------------------------------------------- steps

const STEP_TONE: Record<StepState['status'], BadgeTone> = {
  pending: 'neutral',
  queued: 'neutral',
  running: 'sky',
  reverting: 'amber',
  completed: 'emerald',
  reverted: 'emerald',
  failed: 'rose',
  skipped: 'neutral',
  cancelled: 'neutral',
};

function StepsCard({ steps }: { steps: StepState[] }) {
  return (
    <SectionCard title="Faults" icon={<Flame />} bodyClassName="p-0">
      <Table>
        <THead>
          <TH>Step</TH>
          <TH>Status</TH>
          <TH>Targets</TH>
          <TH>Ran</TH>
          <TH>Effect</TH>
        </THead>
        <tbody>
          {steps.map((s) => {
            const spec = s.fault ? faultSpec(s.fault) : undefined;
            const stats = Object.entries(s.stats ?? {}).filter(([, v]) => typeof v === 'number' || typeof v === 'string');
            return (
              <TR key={s.stepId}>
                <TD>
                  <div className="text-[13px] text-zinc-200">{s.name}</div>
                  <div className="text-[11px] text-zinc-500">
                    Stage {s.stage + 1}
                    {spec ? ` · ${spec.name}` : s.kind === 'wait' ? ' · pause' : ''}
                  </div>
                  {s.error && <div className="mt-0.5 text-[11px] text-rose-300">{s.error}</div>}
                </TD>
                <TD>
                  <Badge tone={STEP_TONE[s.status]}>{s.status}</Badge>
                </TD>
                <TD className="max-w-60">
                  <div className="flex flex-wrap gap-1">
                    {s.targets.slice(0, 6).map((t) => (
                      <span key={t.id} className="truncate rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300" title={t.locationId ? `on ${t.locationId}` : undefined}>
                        {t.label}
                      </span>
                    ))}
                    {s.targets.length > 6 && <span className="text-[11px] text-zinc-500">+{s.targets.length - 6}</span>}
                    {s.targets.length === 0 && <span className="text-xs text-zinc-600">—</span>}
                  </div>
                </TD>
                <TD className="tabular text-xs text-zinc-400">
                  {s.startedAt ? formatSec(((s.endedAt ? Date.parse(s.endedAt) : Date.now()) - Date.parse(s.startedAt)) / 1000) : '—'}
                  {s.revertedAt && !spec?.oneShot && <div className="text-[11px] text-emerald-400/80">reverted</div>}
                </TD>
                <TD className="text-[11px] text-zinc-400">
                  {stats.length
                    ? stats.slice(0, 4).map(([k, v]) => (
                        <div key={k}>
                          <span className="text-zinc-500">{k.replace(/([A-Z])/g, ' $1').toLowerCase()}:</span> <span className="tabular text-zinc-300">{String(v)}</span>
                        </div>
                      ))
                    : '—'}
                </TD>
              </TR>
            );
          })}
        </tbody>
      </Table>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- detections and findings

const DETECTION: Record<DetectionResult['status'], { label: string; tone: BadgeTone }> = {
  pending: { label: 'Watching', tone: 'sky' },
  fired: { label: 'Fired', tone: 'emerald' },
  late: { label: 'Fired late', tone: 'amber' },
  missed: { label: 'Missed', tone: 'rose' },
};

function DetectionsCard({ detections, faultStartedAt }: { detections: DetectionResult[]; faultStartedAt: string | null }) {
  return (
    <SectionCard title="Did we notice?" icon={<Radar />} description={faultStartedAt ? `Measured from the first fault at ${formatDateTime(faultStartedAt, { second: '2-digit' })}` : 'Measured from the first fault'}>
      {detections.length === 0 ? (
        <p className="text-xs text-zinc-500">This experiment expects no detections, so it can't find monitoring gaps.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {detections.map((d) => (
            <li key={d.detectionId} className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{d.label}</span>
                <Badge tone={DETECTION[d.status].tone}>{DETECTION[d.status].label}</Badge>
              </div>
              <div className="mt-1.5 grid grid-cols-3 gap-2 text-[11px]">
                <Metric label="Detect" value={d.ttdSec} target={d.withinSec} />
                <Metric label="Page" value={d.ttpSec} target={d.requirePage ? d.withinSec : null} muted={!d.requirePage} />
                <div>
                  <div className="text-zinc-500">Alert</div>
                  {d.alertId ? (
                    <Link to={`/alerts/${d.alertId}`} className="text-accent-300 hover:underline">
                      #{d.alertId}
                    </Link>
                  ) : (
                    <span className="text-zinc-600">—</span>
                  )}
                  {d.ackedAt && <span className="ml-1 text-emerald-400/90">acked</span>}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function Metric({ label, value, target, muted }: { label: string; value: number | null; target: number | null; muted?: boolean }) {
  return (
    <div>
      <div className="text-zinc-500">{label}</div>
      <div className={clsx('tabular', value === null ? 'text-zinc-600' : target !== null && value > target ? 'text-amber-300' : muted ? 'text-zinc-400' : 'text-zinc-100')}>
        {value === null ? '—' : formatSec(value)}
        {target !== null && <span className="text-zinc-600"> / {formatSec(target)}</span>}
      </div>
    </div>
  );
}

function FindingsCard({ r }: { r: Detail }) {
  const icon = { critical: <CircleAlert className="size-4 text-rose-400" />, warning: <TriangleAlert className="size-4 text-amber-400" />, info: <Siren className="size-4 text-sky-400" /> };
  if (r.findings.length === 0 && r.live) return null;
  return (
    <SectionCard title="Findings" icon={<ListTree />}>
      {r.findings.length === 0 ? (
        <p className="flex items-center gap-2 text-[13px] text-emerald-300/90">
          <CircleCheck className="size-4" /> No problems found. The system and its alerting behaved as expected.
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {r.findings.map((f, i) => (
            <li key={i} className="flex gap-2.5">
              <span className="mt-0.5 shrink-0">{icon[f.severity]}</span>
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-zinc-200">{f.title}</div>
                <div className="text-xs text-zinc-400">{f.detail}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

// ---------------------------------------------------------------- journal, targets, events

const JOURNAL_TONE: Record<JournalEntry['status'], BadgeTone> = { applied: 'amber', reverted: 'emerald', revert_failed: 'rose', irreversible: 'neutral' };

function JournalCard({ journal }: { journal: JournalEntry[] }) {
  return (
    <SectionCard title="Rollback journal" icon={<RotateCcw />} description="Every change the run made and how it was undone.">
      {journal.length === 0 ? (
        <p className="text-xs text-zinc-500">No changes recorded.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {journal.map((j) => (
            <li key={j.id} className="text-xs">
              <div className="flex items-start gap-2">
                <span className="min-w-0 flex-1 text-zinc-300">{j.description}</span>
                <Badge tone={JOURNAL_TONE[j.status]}>{j.status.replace('_', ' ')}</Badge>
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                {formatDateTime(j.at, { second: '2-digit' })}
                {j.location ? ` · on ${j.location}` : ''}
                {j.revertedAt ? ` · undone ${formatDateTime(j.revertedAt, { second: '2-digit' })}` : ''}
              </div>
              {j.error && <div className="mt-0.5 text-[11px] text-rose-300">{j.error}</div>}
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function TargetsCard({ r }: { r: Detail }) {
  if (!r.plan.targets.length) return null;
  return (
    <SectionCard title="Targets">
      <DescriptionList
        items={r.plan.targets.map((t) => [
          t.name,
          <span key={t.targetId} className="text-xs">
            {t.selected.length} of {t.matched} matched
            {t.excluded > 0 && <span className="text-zinc-500"> ({t.excluded} spared by the blast radius)</span>}
            {t.error && <span className="block text-rose-300">{t.error}</span>}
          </span>,
        ])}
      />
    </SectionCard>
  );
}

function EventsCard({ events, steps }: { events: RunEvent[]; steps: StepState[] }) {
  const names = new Map(steps.map((s) => [s.stepId, s.name]));
  return (
    <SectionCard title="Event log" icon={<ScrollText />} bodyClassName="p-0">
      <ol className="max-h-96 overflow-y-auto py-1 font-mono text-[11.5px]">
        {[...events].reverse().map((e, i) => (
          <li key={i} className="flex gap-3 px-4 py-1 hover:bg-zinc-800/30">
            <span className="tabular shrink-0 text-zinc-500">{formatDateTime(e.t, { second: '2-digit', month: undefined, day: undefined })}</span>
            <span className={clsx('min-w-0 flex-1', e.level === 'error' ? 'text-rose-300' : e.level === 'warn' ? 'text-amber-300' : 'text-zinc-300')}>
              {e.stepId && names.get(e.stepId) && <span className="text-zinc-500">[{names.get(e.stepId)}] </span>}
              {e.message}
            </span>
          </li>
        ))}
      </ol>
    </SectionCard>
  );
}
