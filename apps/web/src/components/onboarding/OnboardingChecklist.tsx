// The getting-started checklist on Overview. Progress comes from real data (a step is done once the
// thing exists), skipping and hiding are per person, and the next step is highlighted.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowRight, Check, ChevronDown, ListChecks, Minus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { searchApi, useOnboarding, type OnboardingState, type OnboardingStep } from '../command/api';
import { openPalette, usePaletteState } from '../command/registry';
import { Button, ButtonLink, Card, IconButton } from '../ui';
import { errorMessage } from '../../lib/api';
import { toast } from '../../lib/toast';

const KEY = ['search-onboarding'];

/** `welcome` introduces the product above the steps, for a workspace that has nothing to show yet. */
export function OnboardingChecklist({ welcome = false }: { welcome?: boolean }) {
  const onboarding = useOnboarding();
  const qc = useQueryClient();
  const [showDone, setShowDone] = useState(false);
  const paletteOpen = usePaletteState().open;
  const wasOpen = useRef(paletteOpen);
  // The palette step completes with a palette search: re-check once the palette closes.
  useEffect(() => {
    if (wasOpen.current && !paletteOpen) void qc.invalidateQueries({ queryKey: KEY });
    wasOpen.current = paletteOpen;
  }, [paletteOpen, qc]);
  const apply = (s: OnboardingState) => qc.setQueryData(KEY, s);
  const skip = useMutation({
    mutationFn: ({ step, skip }: { step: string; skip: boolean }) => searchApi.skipOnboardingStep(step, skip),
    onSuccess: apply,
    onError: (err) => toast.error('Could not update the checklist', { description: errorMessage(err) }),
  });
  const dismiss = useMutation({
    mutationFn: () => searchApi.dismissOnboarding(true),
    onSuccess: (s) => {
      apply(s);
      toast.info('Checklist hidden', { description: 'Bring it back from the command palette: “Show the getting-started checklist”.' });
    },
    onError: (err) => toast.error('Could not hide the checklist', { description: errorMessage(err) }),
  });

  const s = onboarding.data;
  if (!s?.visible) return null;
  const skipped = s.steps.filter((x) => x.skipped && !x.optional).length;
  const next = s.steps.find((x) => !x.done && !x.skipped);
  const open = s.steps.filter((x) => !x.done);
  const done = s.steps.filter((x) => x.done);
  const pct = Math.round((s.completed / Math.max(1, s.total)) * 100);

  return (
    <Card className="overflow-hidden" data-testid="onboarding-checklist">
      <div
        className={clsx(
          'relative flex items-start gap-3 overflow-hidden border-b border-zinc-800/70',
          welcome ? 'bg-gradient-to-br from-accent-500/15 via-accent-500/[0.04] to-transparent px-4 py-5 sm:px-6 sm:py-7' : 'px-4 py-3',
        )}
      >
        {!welcome && (
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-accent-500/30 bg-accent-500/10 text-accent-300">
            <ListChecks className="size-4" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h2 className={clsx('font-semibold text-zinc-100', welcome ? 'text-xl tracking-tight' : 'text-sm')}>{welcome ? 'Welcome to Opsvorn' : 'Get started with Opsvorn'}</h2>
          {welcome && (
            <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-zinc-400">
              Watch your services from multiple locations, page the right person when something breaks, and keep customers informed.
            </p>
          )}
          <p className={clsx('text-xs text-zinc-500', welcome ? 'mt-4' : 'mt-0.5')}>
            {s.completed} of {s.total} done{skipped ? `, ${skipped} skipped` : ''}. Steps tick themselves off as you set things up.
          </p>
          <div
            className="mt-2 h-1.5 max-w-md overflow-hidden rounded-full bg-zinc-800"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={s.total}
            aria-valuenow={s.completed}
            aria-label="Setup progress"
          >
            <div className="h-full rounded-full bg-accent-500 transition-[width] duration-500" style={{ width: `${pct}%` }} />
          </div>
        </div>
        <IconButton label="Hide the checklist" size="sm" onClick={() => dismiss.mutate()} disabled={dismiss.isPending}>
          <X />
        </IconButton>
      </div>
      <ul className="divide-y divide-zinc-800/60">
        {open.map((step) => (
          <StepRow
            key={step.id}
            step={step}
            next={step.id === next?.id}
            busy={skip.isPending && skip.variables?.step === step.id}
            onSkip={(value) => skip.mutate({ step: step.id, skip: value })}
          />
        ))}
        {done.length > 0 && (
          <li>
            <button
              type="button"
              onClick={() => setShowDone((v) => !v)}
              className="flex w-full cursor-pointer items-center gap-2 px-4 py-2 text-left text-xs text-zinc-500 hover:bg-zinc-800/20 hover:text-zinc-300"
              aria-expanded={showDone}
            >
              <ChevronDown className={clsx('size-3.5 transition-transform', !showDone && '-rotate-90')} />
              {done.length} completed
            </button>
          </li>
        )}
        {showDone && done.map((step) => <StepRow key={step.id} step={step} next={false} busy={false} />)}
      </ul>
    </Card>
  );
}

function StepRow({ step, next, busy, onSkip }: { step: OnboardingStep; next: boolean; busy: boolean; onSkip?: (skip: boolean) => void }) {
  const state = step.done ? 'done' : step.skipped ? 'skipped' : 'open';
  return (
    <li className={clsx('flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3', next && 'bg-accent-500/[0.04]')} data-testid={`onboarding-step-${step.id}`} data-state={state}>
      <span
        className={clsx(
          'flex size-5 shrink-0 items-center justify-center rounded-full border',
          step.done ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' : step.skipped ? 'border-zinc-700 text-zinc-600' : next ? 'border-accent-400/60' : 'border-zinc-700',
        )}
        role="img"
        aria-label={step.done ? 'Done' : step.skipped ? 'Skipped' : 'To do'}
      >
        {step.done ? <Check className="size-3" /> : step.skipped ? <Minus className="size-3" /> : null}
      </span>
      <div className="min-w-0 flex-1 basis-52">
        <p className={clsx('text-[13px] font-medium', state === 'open' ? 'text-zinc-100' : 'text-zinc-500', step.done && 'line-through decoration-zinc-600')}>
          {step.title}
          {step.optional && <span className="ml-1.5 text-xs font-normal text-zinc-500">Optional</span>}
        </p>
        {!step.done && <p className="text-xs leading-relaxed text-zinc-500">{step.description}</p>}
      </div>
      {onSkip && !step.done && (
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {step.skipped ? (
            <Button size="xs" variant="ghost" loading={busy} onClick={() => onSkip(false)}>
              Undo skip
            </Button>
          ) : (
            <>
              <Button size="xs" variant="ghost" loading={busy} onClick={() => onSkip(true)}>
                Skip
              </Button>
              {step.id === 'palette' ? (
                <Button size="xs" variant={next ? 'primary' : 'secondary'} onClick={() => openPalette()}>
                  {step.cta} <ArrowRight className="size-3" />
                </Button>
              ) : (
                <ButtonLink to={step.href} size="xs" variant={next ? 'primary' : 'secondary'}>
                  {step.cta} <ArrowRight className="size-3" />
                </ButtonLink>
              )}
            </>
          )}
        </div>
      )}
    </li>
  );
}
