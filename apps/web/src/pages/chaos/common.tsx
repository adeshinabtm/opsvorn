import { clsx } from 'clsx';
import { Bomb, CircleCheck, CircleDashed, CircleX, Flame, Gauge, LibraryBig, ListChecks, LoaderCircle, OctagonX, Power, Settings2, ShieldAlert, Siren, Swords } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { NavLink } from 'react-router';
import { PHASE_LABELS, RUN_PHASES, type ChaosEnvironment, type FaultSpec, type PhaseState } from '@shared/chaos';
import { Field, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { RelativeTime } from '../../components/data';
import { useCan } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { chaosApi, useChaosOverview, type RunStatus, type Verdict } from './api';

/** "1m 40s", "45s", "2h 5m". */
export function formatSec(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s / 60}m`;
  const m = Math.floor((s % 3600) / 60);
  return m ? `${Math.floor(s / 3600)}h ${m}m` : `${Math.floor(s / 3600)}h`;
}

export const newId = (prefix: string) => `${prefix}${Math.random().toString(36).slice(2, 8)}`;

const NAV = [
  { to: '/chaos', label: 'Experiments', icon: Bomb, end: true },
  { to: '/chaos/runs', label: 'Runs', icon: ListChecks },
  { to: '/chaos/drills', label: 'Fire drills', icon: Siren },
  { to: '/chaos/gamedays', label: 'Game days', icon: Swords },
  { to: '/chaos/score', label: 'Resilience', icon: Gauge },
  { to: '/chaos/faults', label: 'Fault library', icon: LibraryBig },
  { to: '/chaos/setup', label: 'Setup', icon: Settings2 },
];

export function ChaosNav() {
  return (
    <nav className="mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Chaos sections">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.end}
          className={({ isActive }) =>
            clsx(
              'relative -mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors [&_svg]:size-3.5',
              isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )
          }
        >
          <n.icon />
          {n.label}
        </NavLink>
      ))}
    </nav>
  );
}

/** Red banner while the kill switch is engaged; admins can disengage it here. */
export function KillSwitchBanner() {
  const overview = useChaosOverview();
  const isAdmin = useCan('admin');
  const ks = overview.data?.killSwitch;
  const disengage = useAction(() => chaosApi.killSwitch(false, ''), { invalidate: [['chaos']], success: 'Kill switch disengaged: chaos can run again' });
  if (!ks?.engaged) return null;
  return (
    <div className="mb-5 flex flex-wrap items-center gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3" role="alert">
      <OctagonX className="size-5 shrink-0 text-rose-300" />
      <div className="min-w-0 flex-1 text-[13px]">
        <div className="font-semibold text-rose-200">Kill switch engaged: no experiment or drill can start</div>
        <div className="mt-0.5 text-xs text-rose-200/70">
          {ks.source === 'env' ? (
            <>Forced by VIGIL_CHAOS_DISABLED on the server.</>
          ) : (
            <>
              {ks.byName ?? 'Someone'} engaged it <RelativeTime value={ks.at} />
              {ks.reason ? `: “${ks.reason}”` : '.'}
            </>
          )}
        </div>
      </div>
      {isAdmin && ks.source !== 'env' && (
        <Button size="sm" variant="secondary" icon={<Power />} loading={disengage.isPending} onClick={() => disengage.mutate()}>
          Disengage
        </Button>
      )}
    </div>
  );
}

/** The big red button: halts every run and drill and blocks new ones. */
export function KillSwitchButton() {
  const canRun = useCan('responder');
  const overview = useChaosOverview();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const engage = useAction(() => chaosApi.killSwitch(true, reason), {
    invalidate: [['chaos']],
    success: (r) => `Kill switch engaged: halted ${r.halted} run${r.halted === 1 ? '' : 's'}, stopped ${r.drills} drill${r.drills === 1 ? '' : 's'}`,
    onSuccess: () => setOpen(false),
  });
  if (!canRun || overview.data?.killSwitch.engaged) return null;
  return (
    <>
      <Button variant="danger" icon={<OctagonX />} onClick={() => setOpen(true)}>
        Kill switch
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Engage the chaos kill switch?"
        icon={<OctagonX className="text-rose-300" />}
        description="Every running experiment halts and rolls back, running fire drills stop, and nothing new can start until an admin disengages it."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="danger" icon={<OctagonX />} loading={engage.isPending} onClick={() => engage.mutate()}>
              Stop all chaos
            </Button>
          </>
        }
      >
        <Field label="Reason" hint="Shown to everyone on the chaos pages and recorded in the audit log.">
          <Textarea rows={2} value={reason} maxLength={500} placeholder="Customer-facing incident in progress" onChange={(e) => setReason(e.target.value)} />
        </Field>
      </Modal>
    </>
  );
}

const VERDICT: Record<Verdict, { label: string; tone: BadgeTone; icon: ReactNode }> = {
  held: { label: 'Hypothesis held', tone: 'emerald', icon: <CircleCheck /> },
  failed: { label: 'Failed', tone: 'rose', icon: <CircleX /> },
  inconclusive: { label: 'Inconclusive', tone: 'amber', icon: <CircleDashed /> },
};

export function VerdictBadge({ verdict, short }: { verdict: Verdict | string | null | undefined; short?: boolean }) {
  const v = verdict ? VERDICT[verdict as Verdict] : null;
  if (!v) return <span className="text-xs text-zinc-600">—</span>;
  return (
    <Badge tone={v.tone} icon={v.icon}>
      {short && verdict === 'held' ? 'Held' : v.label}
    </Badge>
  );
}

const STATUS: Record<RunStatus, { label: string; tone: BadgeTone }> = {
  queued: { label: 'Queued', tone: 'slate' },
  running: { label: 'Running', tone: 'sky' },
  completed: { label: 'Completed', tone: 'neutral' },
  halted: { label: 'Halted', tone: 'orange' },
  failed: { label: 'Errored', tone: 'rose' },
  cancelled: { label: 'Cancelled', tone: 'slate' },
};

export function RunStatusBadge({ status }: { status: RunStatus | string }) {
  const s = STATUS[status as RunStatus] ?? { label: status, tone: 'neutral' as const };
  return (
    <Badge tone={s.tone} icon={status === 'running' ? <LoaderCircle className="animate-spin" /> : undefined}>
      {s.label}
    </Badge>
  );
}

const ENV_TONE: Record<ChaosEnvironment, BadgeTone> = { development: 'slate', staging: 'sky', production: 'rose' };
export function EnvBadge({ env }: { env: ChaosEnvironment | string }) {
  return <Badge tone={ENV_TONE[env as ChaosEnvironment] ?? 'neutral'}>{env}</Badge>;
}

const RISK_TONE: Record<FaultSpec['risk'], BadgeTone> = { low: 'emerald', medium: 'amber', high: 'rose' };
export function RiskBadge({ risk }: { risk: FaultSpec['risk'] }) {
  return (
    <Badge tone={RISK_TONE[risk]} icon={risk === 'high' ? <Flame /> : risk === 'medium' ? <ShieldAlert /> : undefined}>
      {risk} risk
    </Badge>
  );
}

export const HALT_LABELS: Record<string, string> = {
  guardrail: 'Guardrail',
  incident: 'Incident declared',
  kill_switch: 'Kill switch',
  manual: 'Halted by hand',
  shutdown: 'Server shutdown',
  lease: 'Runner lease lost',
  error: 'Error',
  deadline: 'Deadline',
  precheck: 'Pre-check failed',
};

/** Five phase pills: pre-check → inject → observe → rollback → post-check. */
export function PhaseBar({ phases, compact }: { phases: PhaseState[]; compact?: boolean }) {
  return (
    <ol className="flex w-full items-stretch gap-1" aria-label="Run phases">
      {RUN_PHASES.map((p) => {
        const st = phases.find((x) => x.phase === p);
        const status = st?.status ?? 'pending';
        return (
          <li
            key={p}
            title={st?.message ?? undefined}
            className={clsx(
              'flex min-w-0 flex-1 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium',
              compact ? 'h-6' : 'h-8',
              status === 'passed' && 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
              status === 'running' && 'border-sky-500/40 bg-sky-500/10 text-sky-200',
              status === 'failed' && 'border-rose-500/40 bg-rose-500/10 text-rose-300',
              status === 'skipped' && 'border-zinc-800 bg-zinc-900/40 text-zinc-600 line-through',
              status === 'pending' && 'border-zinc-800 bg-zinc-900/40 text-zinc-500',
            )}
          >
            {status === 'running' ? (
              <LoaderCircle className="size-3 shrink-0 animate-spin" />
            ) : status === 'passed' ? (
              <CircleCheck className="size-3 shrink-0" />
            ) : status === 'failed' ? (
              <CircleX className="size-3 shrink-0" />
            ) : (
              <CircleDashed className="size-3 shrink-0" />
            )}
            <span className="truncate">{PHASE_LABELS[p]}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** Five dots with the current phase lit, for list rows (summaries carry only the phase name). */
export function PhaseBarMini({ phase }: { phase: string }) {
  const at = RUN_PHASES.indexOf(phase as (typeof RUN_PHASES)[number]);
  return (
    <span className="flex items-center gap-1.5 text-xs text-zinc-400" title={`Phase: ${PHASE_LABELS[phase as keyof typeof PHASE_LABELS] ?? phase}`}>
      <span className="flex gap-0.5">
        {RUN_PHASES.map((p, i) => (
          <span key={p} className={clsx('h-1.5 w-3 rounded-full', i < at ? 'bg-emerald-500/70' : i === at ? 'animate-pulse bg-sky-400' : 'bg-zinc-700')} />
        ))}
      </span>
      {PHASE_LABELS[phase as keyof typeof PHASE_LABELS] ?? phase}
    </span>
  );
}

/** Coloured letter grade for a resilience score. */
export function GradeBadge({ grade, score }: { grade: string | null; score: number | null }) {
  const tone = grade === 'A' ? 'emerald' : grade === 'B' ? 'sky' : grade === 'C' ? 'amber' : grade ? 'rose' : 'neutral';
  const ring = {
    emerald: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
    sky: 'border-sky-500/40 bg-sky-500/10 text-sky-300',
    amber: 'border-amber-500/40 bg-amber-500/10 text-amber-300',
    rose: 'border-rose-500/40 bg-rose-500/10 text-rose-300',
    neutral: 'border-zinc-700 bg-zinc-900 text-zinc-500',
  }[tone];
  return (
    <div className={clsx('flex size-11 shrink-0 flex-col items-center justify-center rounded-lg border leading-none', ring)} title={score === null ? 'No data yet' : `Score ${score}/100`}>
      <span className="text-base font-bold">{grade ?? '–'}</span>
      <span className="tabular mt-0.5 text-[10px] opacity-80">{score ?? '—'}</span>
    </div>
  );
}

/** A labelled meter (0..1). */
export function Meter({ value, tone = 'accent' }: { value: number | null; tone?: 'accent' | 'emerald' | 'amber' | 'rose' }) {
  const bar = { accent: 'bg-accent-500', emerald: 'bg-emerald-500', amber: 'bg-amber-500', rose: 'bg-rose-500' }[tone];
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
      {value !== null && <div className={clsx('h-full rounded-full', bar)} style={{ width: `${Math.max(2, Math.min(100, value * 100))}%` }} />}
    </div>
  );
}

export const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`);
