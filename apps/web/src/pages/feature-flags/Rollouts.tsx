import { clsx } from 'clsx';
import { Check, ChevronsRight, Pause, Play, Plus, Rocket, ShieldCheck, SkipForward, Trash2, Undo2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import {
  DEFAULT_GUARD,
  DEFAULT_ROLLOUT_STEPS,
  describeServe,
  getServe,
  type FlagDetail,
  type FlagEnvironment,
  type FlagGuard,
  type FlagRolloutInfo,
  type RolloutStep,
} from '@shared/flags';
import { EmptyState, RelativeTime, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { formatDateTime, formatDuration, pluralize, relativeTime } from '../../lib/format';
import { useAction, useChannels, useMonitors, useSlos } from '../../lib/hooks';
import { flagsApi, FLAGS, useFlagRollouts, type RolloutAction } from './api';
import { VariationSelect } from './editors';
import { EnvName, RolloutStatusBadge, stableJson, VariationChip } from './parts';

const isActive = (r: FlagRolloutInfo) => r.status === 'running' || r.status === 'paused';

export function FlagRollouts({ flag, env, environments, canEdit, isAdmin }: { flag: FlagDetail; env: FlagEnvironment; environments: FlagEnvironment[]; canEdit: boolean; isAdmin: boolean }) {
  const rollouts = useFlagRollouts(flag.key);
  const active = rollouts.data?.find((r) => r.envKey === env.key && isActive(r));
  const past = (rollouts.data ?? []).filter((r) => !isActive(r) || r.envKey !== env.key);
  return (
    <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_380px]">
      <div className="min-w-0 space-y-4">
        {active ? (
          <RolloutCard rollout={active} env={env} isAdmin={isAdmin} canEdit={canEdit} target={ruleLabel(flag, env.key, active.ruleId)} variations={flag.variations} />
        ) : canEdit ? (
          <StartRollout flag={flag} env={env} isAdmin={isAdmin} />
        ) : (
          <Card className="p-5">
            <EmptyState compact icon={<Rocket />} title={`No rollout in progress in ${env.name}`} description="Responders can start a progressive rollout that ramps a variation up step by step." />
          </Card>
        )}
        <SectionCard title="Rollout history" description="Every progressive rollout of this flag, in all environments." bodyClassName="p-0">
          {past.length === 0 ? (
            <p className="px-4 py-5 text-xs text-zinc-500">{rollouts.isLoading ? 'Loading…' : 'No other rollouts yet.'}</p>
          ) : (
            <ul className="divide-y divide-zinc-800/70">
              {past.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-[13px]">
                  <RolloutStatusBadge status={r.status} />
                  <span className="text-zinc-200">
                    <VariationChip variations={flag.variations} variation={r.variation} /> <span className="text-zinc-500">over</span>{' '}
                    <VariationChip variations={flag.variations} variation={r.baseline} />
                  </span>
                  <EnvName env={environments.find((e) => e.key === r.envKey)} className="text-xs text-zinc-400" />
                  <span className="text-xs text-zinc-500">{ruleLabel(flag, r.envKey, r.ruleId)}</span>
                  <span className="tabular text-xs text-zinc-500">reached {r.percent}%</span>
                  <span className="ml-auto text-xs text-zinc-500">
                    {r.startedBy ? `${r.startedBy.name} · ` : ''}
                    <RelativeTime value={r.createdAt} />
                  </span>
                  {r.reason && <p className="w-full text-xs text-zinc-500">{r.reason}</p>}
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>
      <GuardEditor flag={flag} canEdit={canEdit} />
    </div>
  );
}

function ruleLabel(flag: FlagDetail, envKey: string, ruleId: string | null): string {
  if (!ruleId) return 'Default rule';
  const rules = flag.envs[envKey]?.config.rules ?? [];
  const i = rules.findIndex((r) => r.id === ruleId);
  return i < 0 ? 'A removed rule' : rules[i]!.name || `Rule ${i + 1}`;
}

// ---------------------------------------------------------------------------------- active rollout

/** An active (or finished) rollout with its step ladder, actions and event log. */
export function RolloutCard({
  rollout: r,
  env,
  isAdmin,
  canEdit,
  target,
  variations,
  title,
}: {
  rollout: FlagRolloutInfo;
  env: FlagEnvironment | undefined;
  isAdmin: boolean;
  canEdit: boolean;
  target?: string;
  variations?: FlagDetail['variations'];
  title?: React.ReactNode;
}) {
  const [asking, setAsking] = useState<'pause' | 'rollback' | null>(null);
  const act = useAction(({ action, reason }: { action: RolloutAction; reason?: string }) => flagsApi.rolloutAction(r.id, action, reason), {
    invalidate: [FLAGS],
    success: (res) => (res.status === 'completed' ? `Rolled ${res.variation} out to everyone` : res.status === 'rolled_back' ? 'Rolled back' : res.status === 'paused' ? 'Paused' : `Now at ${res.percent}%`),
    onSuccess: () => setAsking(null),
  });
  const forward = !env?.requireApproval || isAdmin;
  const running = r.status === 'running';
  const paused = r.status === 'paused';
  const chip = (v: string) => (variations ? <VariationChip variations={variations} variation={v} /> : <span className="font-mono text-zinc-100">{v}</span>);
  return (
    <Card className={clsx('overflow-hidden', running && 'border-accent-500/30')}>
      <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/70 px-4 py-3">
        <span className={clsx('flex size-8 items-center justify-center rounded-lg', running ? 'bg-accent-500/15 text-accent-300' : 'bg-zinc-800 text-zinc-400')}>
          <Rocket className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-zinc-100">
            {title ?? 'Rolling out'} {chip(r.variation)} <span className="font-normal text-zinc-500">over</span> {chip(r.baseline)}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-zinc-500">
            {env && <EnvName env={env} />}
            {target && <span>· {target}</span>}
            <span>
              · started {relativeTime(r.createdAt)}
              {r.startedBy ? ` by ${r.startedBy.name}` : ''}
            </span>
          </div>
        </div>
        <RolloutStatusBadge status={r.status} />
      </div>
      <div className="px-4 py-4">
        <div className="mb-1.5 flex items-end justify-between">
          <span className="tabular text-2xl font-semibold text-zinc-50">{r.percent}%</span>
          <span className="text-xs text-zinc-500">
            {running && r.nextStepAt ? (
              <>
                Next step <RelativeTime value={r.nextStepAt} /> ({formatDateTime(r.nextStepAt)})
              </>
            ) : paused ? (
              'Paused: no automatic steps'
            ) : r.finishedAt ? (
              `Finished ${relativeTime(r.finishedAt)}`
            ) : null}
          </span>
        </div>
        <div className="h-2 overflow-hidden rounded-full bg-zinc-800">
          <div className={clsx('h-full rounded-full transition-all', paused ? 'bg-amber-400' : r.status === 'rolled_back' ? 'bg-rose-500' : 'bg-accent-500')} style={{ width: `${r.percent}%` }} />
        </div>
        <StepLadder steps={r.steps} current={r.currentStep} done={r.status === 'completed'} />
        {r.reason && (paused || r.status === 'rolled_back' || r.status === 'cancelled') && (
          <p className={clsx('mt-3 rounded-lg px-3 py-2 text-xs', paused ? 'bg-amber-500/10 text-amber-200' : 'bg-rose-500/10 text-rose-200')}>{r.reason}</p>
        )}
        {canEdit && isActive(r) && (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {running && (
              <Button size="sm" variant="secondary" icon={<Pause />} onClick={() => setAsking('pause')}>
                Pause
              </Button>
            )}
            {paused && (
              <Button size="sm" icon={<Play />} disabled={!forward} loading={act.isPending} onClick={() => act.mutate({ action: 'resume' })}>
                Resume
              </Button>
            )}
            {running && r.currentStep < r.steps.length - 1 && (
              <Button size="sm" variant="secondary" icon={<SkipForward />} disabled={!forward} loading={act.isPending} onClick={() => act.mutate({ action: 'advance' })}>
                Next step now
              </Button>
            )}
            <Button size="sm" variant="secondary" icon={<ChevronsRight />} disabled={!forward} loading={act.isPending} onClick={() => act.mutate({ action: 'complete' })}>
              Complete (100%)
            </Button>
            <Button size="sm" variant="danger" icon={<Undo2 />} className="ml-auto" onClick={() => setAsking('rollback')}>
              Roll back
            </Button>
            {!forward && <p className="w-full text-xs text-zinc-500">{env?.name} requires approval, so only admins can move this rollout forward. Anyone can pause or roll back.</p>}
          </div>
        )}
        {r.events.length > 0 && (
          <details className="group mt-4 border-t border-zinc-800/70 pt-3">
            <summary className="cursor-pointer text-xs text-zinc-500 select-none hover:text-zinc-300">Activity ({r.events.length})</summary>
            <ol className="mt-2 space-y-1.5">
              {[...r.events].reverse().map((e, i) => (
                <li key={i} className="flex gap-3 text-xs">
                  <span className="tabular w-28 shrink-0 text-zinc-500">{formatDateTime(e.at)}</span>
                  <span className={clsx('flex-1', e.type === 'guard' || e.type === 'rolled_back' ? 'text-rose-300' : 'text-zinc-300')}>{e.message}</span>
                  {e.actor && <span className="shrink-0 text-zinc-500">{e.actor}</span>}
                </li>
              ))}
            </ol>
          </details>
        )}
      </div>
      {asking && (
        <ReasonModal
          action={asking}
          pending={act.isPending}
          onClose={() => setAsking(null)}
          onConfirm={(reason) => act.mutate({ action: asking, reason })}
          baseline={r.baseline}
        />
      )}
    </Card>
  );
}

function StepLadder({ steps, current, done }: { steps: RolloutStep[]; current: number; done: boolean }) {
  return (
    <ol className="mt-3 flex items-start">
      {steps.map((s, i) => {
        const reached = i < current || (i === current && done) || i === current;
        const now = i === current && !done;
        return (
          <li key={i} className="flex min-w-0 flex-1 flex-col items-center text-center">
            <div className="flex w-full items-center">
              <span className={clsx('h-px flex-1', i === 0 ? 'bg-transparent' : reached ? 'bg-accent-500/60' : 'bg-zinc-800')} />
              <span
                className={clsx(
                  'flex size-5 shrink-0 items-center justify-center rounded-full border text-[10px]',
                  now ? 'border-accent-400 bg-accent-500/20 text-accent-200' : reached ? 'border-accent-500/60 bg-accent-500/60 text-white' : 'border-zinc-700 bg-zinc-900 text-zinc-500',
                )}
              >
                {reached && !now ? <Check className="size-3" /> : i + 1}
              </span>
              <span className={clsx('h-px flex-1', i === steps.length - 1 ? 'bg-transparent' : i < current ? 'bg-accent-500/60' : 'bg-zinc-800')} />
            </div>
            <span className={clsx('tabular mt-1 text-xs', now ? 'font-semibold text-zinc-100' : 'text-zinc-400')}>{s.percent}%</span>
            <span className="text-[10px] text-zinc-600">{i === steps.length - 1 ? 'final' : s.minutes ? `hold ${formatDuration(s.minutes * 60)}` : 'manual'}</span>
          </li>
        );
      })}
    </ol>
  );
}

function ReasonModal({ action, pending, baseline, onClose, onConfirm }: { action: 'pause' | 'rollback'; pending: boolean; baseline: string; onClose: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState('');
  return (
    <Modal
      open
      onClose={onClose}
      title={action === 'pause' ? 'Pause the rollout' : 'Roll back'}
      description={action === 'pause' ? 'It holds at the current percentage until someone resumes it.' : `Everyone this rollout covers gets ${baseline} again, right away.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant={action === 'pause' ? 'primary' : 'danger'} loading={pending} onClick={() => onConfirm(reason.trim())}>
            {action === 'pause' ? 'Pause' : 'Roll back'}
          </Button>
        </>
      }
    >
      <Field label="Reason" hint="Shown in the rollout's activity and the flag history.">
        <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} placeholder={action === 'pause' ? 'Waiting on the payments team…' : 'Checkout errors went up…'} autoFocus />
      </Field>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------- start

const PRESETS: Record<string, { label: string; steps: RolloutStep[] }> = {
  standard: { label: 'Standard', steps: DEFAULT_ROLLOUT_STEPS },
  quick: {
    label: 'Quick',
    steps: [
      { percent: 10, minutes: 15 },
      { percent: 50, minutes: 30 },
      { percent: 100, minutes: 0 },
    ],
  },
  cautious: {
    label: 'Cautious',
    steps: [
      { percent: 0.5, minutes: 240 },
      { percent: 2, minutes: 480 },
      { percent: 10, minutes: 1440 },
      { percent: 25, minutes: 1440 },
      { percent: 50, minutes: 1440 },
      { percent: 100, minutes: 0 },
    ],
  },
};

function stepsError(steps: RolloutStep[]): string | null {
  if (!steps.length || steps.length > 10) return 'Use 1 to 10 steps';
  let prev = 0;
  for (const s of steps) {
    if (!(s.percent > prev) || s.percent > 100) return 'Percentages must increase, from above 0 up to 100';
    if (s.minutes < 0 || s.minutes > 10_080) return 'Each step holds for up to a week (10080 minutes)';
    prev = s.percent;
  }
  return null;
}

function StartRollout({ flag, env, isAdmin }: { flag: FlagDetail; env: FlagEnvironment; isAdmin: boolean }) {
  const cfg = flag.envs[env.key]!.config;
  const [ruleId, setRuleId] = useState('');
  const serve = getServe(cfg, ruleId || null) ?? cfg.fallthrough;
  const others = flag.variations.filter((v) => v.key !== flag.defaultOnVariation);
  const [variation, setVariation] = useState(flag.defaultOnVariation);
  const current = serve.variation;
  const [baseline, setBaseline] = useState(current && current !== flag.defaultOnVariation ? current : (others[0]?.key ?? cfg.offVariation));
  const [preset, setPreset] = useState('standard');
  const [steps, setSteps] = useState<RolloutStep[]>(DEFAULT_ROLLOUT_STEPS);
  const [bucketBy, setBucketBy] = useState('');
  const [comment, setComment] = useState('');
  const blocked = env.requireApproval && !isAdmin;
  const error = variation === baseline ? 'Pick a baseline different from the variation you roll out' : stepsError(steps);
  const total = steps.slice(0, -1).reduce((s, x) => s + x.minutes, 0);
  const start = useAction(
    () =>
      flagsApi.startRollout(flag.key, {
        envKey: env.key,
        ruleId: ruleId || null,
        variation,
        baseline,
        steps,
        bucketBy: bucketBy.trim() || undefined,
        comment: comment.trim() || undefined,
      }),
    { invalidate: [FLAGS], success: (r) => `Rollout started at ${r.percent}%` },
  );
  const setStep = (i: number, patch: Partial<RolloutStep>) => {
    setPreset('custom');
    setSteps((list) => list.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  };
  return (
    <SectionCard icon={<Rocket />} title={`Start a progressive rollout in ${env.name}`} description="Opsvorn raises the share step by step and checks the release guard before every step.">
      <div className="space-y-4">
        <FormGrid cols={3}>
          <Field label="Rule">
            <Select
              value={ruleId}
              onChange={(e) => {
                setRuleId(e.target.value);
                const s = getServe(cfg, e.target.value || null);
                if (s?.variation && s.variation !== variation) setBaseline(s.variation);
              }}
              options={[{ value: '', label: 'Default rule' }, ...cfg.rules.map((r, i) => ({ value: r.id, label: r.name || `Rule ${i + 1}` }))]}
            />
          </Field>
          <Field label="Roll out">
            <VariationSelect variations={flag.variations} value={variation} onChange={setVariation} className="w-full" />
          </Field>
          <Field label="Everyone else keeps">
            <VariationSelect variations={flag.variations} value={baseline} onChange={setBaseline} className="w-full" />
          </Field>
        </FormGrid>
        <p className="-mt-1 text-xs text-zinc-500">
          Currently serves <span className="text-zinc-300">{describeServe(serve)}</span>
          {!flag.envs[env.key]!.enabled && <> · the flag is off in {env.name} and turns on when the rollout starts</>}
        </p>
        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-zinc-300">Steps</span>
            <SegmentedControl
              size="sm"
              value={preset}
              onChange={(p) => {
                setPreset(p);
                if (PRESETS[p]) setSteps(PRESETS[p].steps);
              }}
              options={[...Object.entries(PRESETS).map(([value, p]) => ({ value, label: p.label })), { value: 'custom', label: 'Custom' }]}
            />
          </div>
          <div className="space-y-1.5 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
            {steps.map((s, i) => (
              <div key={i} className="flex items-center gap-2 text-[13px]">
                <span className="tabular w-5 text-right text-xs text-zinc-500">{i + 1}</span>
                <NumberInput inputSize="sm" className="w-28" value={s.percent} onChange={(v) => setStep(i, { percent: v ?? 0 })} min={0.001} max={100} step={0.5} suffix="%" />
                <span className="text-xs text-zinc-500">{i === steps.length - 1 ? 'final step' : 'then hold for'}</span>
                {i < steps.length - 1 && <NumberInput inputSize="sm" className="w-28" value={s.minutes} onChange={(v) => setStep(i, { minutes: Math.round(v ?? 0) })} min={0} max={10_080} suffix="min" />}
                {i < steps.length - 1 && s.minutes === 0 && <span className="text-[11px] text-zinc-500">waits for someone to advance</span>}
                {steps.length > 1 && (
                  <IconButton
                    label="Remove step"
                    size="sm"
                    className="ml-auto"
                    onClick={() => {
                      setPreset('custom');
                      setSteps((list) => list.filter((_, j) => j !== i));
                    }}
                  >
                    <Trash2 />
                  </IconButton>
                )}
              </div>
            ))}
            <div className="flex items-center justify-between pt-1">
              <Button
                size="xs"
                variant="ghost"
                icon={<Plus />}
                disabled={steps.length >= 10}
                onClick={() => {
                  setPreset('custom');
                  setSteps((list) => {
                    const last = list[list.length - 1];
                    const prev = list[list.length - 2]?.percent ?? 0;
                    const mid = Math.round(((prev + (last?.percent ?? 100)) / 2) * 10) / 10;
                    return [...list.slice(0, -1), { percent: mid, minutes: 60 }, ...(last ? [last] : [{ percent: 100, minutes: 0 }])];
                  });
                }}
              >
                Add step
              </Button>
              <span className="text-xs text-zinc-500">{total ? `About ${formatDuration(total * 60)} to reach ${steps[steps.length - 1]?.percent ?? 100}%` : 'Advances by hand'}</span>
            </div>
          </div>
        </div>
        <FormGrid cols={2}>
          <Field label="Bucket by" hint="The attribute that keeps each unit on the same side; the targeting key by default.">
            <Input mono value={bucketBy} onChange={(e) => setBucketBy(e.target.value)} placeholder="targetingKey" />
          </Field>
          <Field label="Comment">
            <Input value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Why now?" maxLength={2000} />
          </Field>
        </FormGrid>
        <div className="flex flex-wrap items-center gap-3 border-t border-zinc-800/70 pt-4">
          <p className={clsx('flex-1 text-xs', error || blocked ? 'text-amber-300' : 'text-zinc-500')}>
            {blocked ? `${env.name} requires approval, so only admins can start rollouts here.` : (error ?? `Starts at ${steps[0]?.percent}% right away.`)}
          </p>
          <Button icon={<Rocket />} disabled={!!error || blocked} loading={start.isPending} onClick={() => start.mutate()}>
            Start rollout
          </Button>
        </div>
      </div>
    </SectionCard>
  );
}

// ---------------------------------------------------------------------------------- guard

function GuardEditor({ flag, canEdit }: { flag: FlagDetail; canEdit: boolean }) {
  const monitors = useMonitors();
  const slos = useSlos();
  const channels = useChannels();
  const [guard, setGuard] = useState<FlagGuard>(flag.guard);
  const [base, setBase] = useState(flag.guard);
  if (stableJson(base) !== stableJson(flag.guard)) {
    setBase(flag.guard);
    setGuard(flag.guard);
  }
  const dirty = stableJson(guard) !== stableJson(flag.guard);
  const set = (patch: Partial<FlagGuard>) => setGuard((g) => ({ ...g, ...patch }));
  const save = useAction(() => flagsApi.update(flag.key, { guard }), { invalidate: [FLAGS], success: 'Release guard saved' });
  const armed = guard.monitorIds.length + guard.sloIds.length + (guard.errorRateDelta !== null ? 1 : 0);
  return (
    <SectionCard
      icon={<ShieldCheck />}
      title="Release guard"
      description="Watched during every rollout of this flag. When it trips, Opsvorn pauses or rolls back and tells people."
      actions={<Badge tone={armed ? 'emerald' : 'neutral'}>{armed ? `${pluralize(armed, 'check')}` : 'Off'}</Badge>}
    >
      <div className="space-y-4">
        <Field label="Monitors" hint="Trips when one goes down. A monitor already down blocks starting.">
          <MultiSelect
            options={(monitors.data ?? []).map((m) => ({ value: m.id, label: m.name, hint: m.serviceName ?? undefined }))}
            value={guard.monitorIds}
            onChange={(monitorIds) => set({ monitorIds })}
            placeholder="Choose monitors…"
            emptyText="No monitors yet"
            disabled={!canEdit}
          />
        </Field>
        <Field label="SLOs" hint="Trips when a burn-rate alert opens.">
          <MultiSelect
            options={(slos.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            value={guard.sloIds}
            onChange={(sloIds) => set({ sloIds })}
            placeholder="Choose SLOs…"
            emptyText="No SLOs yet"
            disabled={!canEdit}
          />
        </Field>
        <div>
          <Toggle
            checked={guard.errorRateDelta !== null}
            onChange={(on) => set({ errorRateDelta: on ? (DEFAULT_GUARD.errorRateDelta ?? 2) : null })}
            disabled={!canEdit}
            label="Compare error rates in traces"
            description={`Uses spans tagged feature_flag.${flag.key} to compare the new variation with the baseline.`}
          />
          {guard.errorRateDelta !== null && (
            <div className="mt-3 ml-11 space-y-2 text-xs text-zinc-400">
              <label className="flex items-center gap-2">
                Trip at
                <NumberInput
                  inputSize="sm"
                  className="w-28 shrink-0"
                  value={guard.errorRateDelta}
                  onChange={(v) => set({ errorRateDelta: v ?? 2 })}
                  min={0.1}
                  max={100}
                  step={0.5}
                  suffix="pts"
                  disabled={!canEdit}
                />
                above the baseline
              </label>
              <label className="flex items-center gap-2">
                once each side has
                <NumberInput
                  inputSize="sm"
                  className="w-32 shrink-0"
                  value={guard.minSamples}
                  onChange={(v) => set({ minSamples: Math.max(1, Math.round(v ?? 50)) })}
                  min={1}
                  step={10}
                  suffix="spans"
                  disabled={!canEdit}
                />
              </label>
            </div>
          )}
        </div>
        <Field label="When it trips">
          <SegmentedControl
            className="self-start"
            size="sm"
            value={guard.action}
            onChange={(action) => canEdit && set({ action })}
            options={[
              { value: 'rollback', label: 'Roll back' },
              { value: 'pause', label: 'Pause' },
            ]}
          />
        </Field>
        <Field
          label="Tell"
          hint={
            <>
              Notification channels are managed in{' '}
              <Link to="/channels" className="text-accent-300 hover:underline">
                Channels
              </Link>
              .
            </>
          }
        >
          <MultiSelect
            options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
            value={guard.channelIds}
            onChange={(channelIds) => set({ channelIds })}
            placeholder="Choose channels…"
            emptyText="No channels yet"
            disabled={!canEdit}
          />
        </Field>
        <Toggle
          checked={guard.page}
          onChange={(page) => set({ page })}
          disabled={!canEdit || !flag.serviceId}
          label="Page the service's on-call"
          description={flag.serviceId ? 'Opens an alert on the flag’s service, which follows its escalation policy.' : 'Set a service in Settings to page its on-call.'}
        />
        {canEdit && dirty && (
          <div className="flex justify-end gap-2 border-t border-zinc-800/70 pt-3">
            <Button size="sm" variant="ghost" onClick={() => setGuard(flag.guard)}>
              Discard
            </Button>
            <Button size="sm" loading={save.isPending} onClick={() => save.mutate()}>
              Save guard
            </Button>
          </div>
        )}
      </div>
    </SectionCard>
  );
}
