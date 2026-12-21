import { clsx } from 'clsx';
import { ChevronDown, ChevronRight, Hourglass, Sparkles } from 'lucide-react';
import { useState } from 'react';
import type { RpaRunStep } from '@shared/rpa';
import { formatMs } from '../../lib/format';
import { STEP_STATUS_META, Screenshot, ValueText } from './parts';
import { stepIcon } from './designer/meta';

const HIDDEN_DETAIL = new Set(['continued', 'paused']);
const WAITING_META = { label: 'Waiting for an approval', icon: Hourglass, text: 'text-amber-300', ring: 'ring-amber-500/40 bg-amber-500/10' };

/** A run's step records, in order, with nesting, loop iterations, self-healing and screenshots. */
export function StepTimeline({
  steps,
  selectedStepId,
  onSelect,
  errorStepId,
  dense,
  waiting,
}: {
  steps: RpaRunStep[];
  selectedStepId?: string | null;
  onSelect?: (step: RpaRunStep) => void;
  errorStepId?: string | null;
  dense?: boolean;
  /** The run is paused for an approval: the steps that stopped for it show as waiting rather than succeeded. */
  waiting?: boolean;
}) {
  const [open, setOpen] = useState<Set<number>>(() => new Set(steps.filter((s) => s.status === 'failed').map((s) => s.seq)));
  const toggle = (seq: number) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });

  if (!steps.length) return <p className="px-1 py-4 text-sm text-zinc-500">No steps recorded yet.</p>;
  const lastSegment = steps[steps.length - 1].segment;

  return (
    <ol className="flex flex-col">
      {steps.map((s, i) => {
        const paused = Boolean(waiting) && s.segment === lastSegment && s.detail?.paused === true;
        const meta = paused ? WAITING_META : STEP_STATUS_META[s.status];
        const StatusIcon = meta.icon;
        const TypeIcon = stepIcon(s.type);
        const expanded = open.has(s.seq);
        const prev = steps[i - 1];
        const detail = Object.entries(s.detail ?? {}).filter(([k, v]) => !HIDDEN_DETAIL.has(k) && v !== null && v !== undefined && v !== '');
        const expandable = detail.length > 0 || Boolean(s.screenshot) || Boolean(s.error);
        const selected = selectedStepId === s.stepId;
        return (
          <li key={s.seq} data-seq={s.seq} className="scroll-mt-24">
            {prev && prev.segment !== s.segment && (
              <div className="my-2 flex items-center gap-2 text-[11px] font-medium tracking-wide text-amber-300/90 uppercase">
                <span className="h-px flex-1 bg-amber-500/25" />
                Resumed after approval
                <span className="h-px flex-1 bg-amber-500/25" />
              </div>
            )}
            <div
              className={clsx(
                'group relative flex gap-2.5 rounded-lg px-2 transition-colors',
                dense ? 'py-1' : 'py-1.5',
                selected ? 'bg-accent-500/10' : 'hover:bg-zinc-900/70',
                s.stepId === errorStepId && s.status === 'failed' && 'bg-rose-500/5',
              )}
              style={{ paddingLeft: `${8 + Math.min(s.depth, 6) * 16}px` }}
            >
              <span className={clsx('mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full ring-1', meta.ring, meta.text)} title={meta.label}>
                <StatusIcon className={clsx('size-3', s.status === 'running' && 'animate-spin')} />
              </span>
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => {
                    if (expandable) toggle(s.seq);
                    onSelect?.(s);
                  }}
                  className="flex w-full cursor-pointer items-center gap-1.5 text-left"
                >
                  {expandable ? (
                    expanded ? <ChevronDown className="size-3 shrink-0 text-zinc-500" /> : <ChevronRight className="size-3 shrink-0 text-zinc-500" />
                  ) : (
                    <span className="size-3 shrink-0" />
                  )}
                  <TypeIcon className="size-3.5 shrink-0 text-zinc-500" />
                  <span className={clsx('truncate text-[13px]', s.status === 'skipped' ? 'text-zinc-500' : 'text-zinc-100')}>{s.label}</span>
                  {s.iteration !== null && <span className="shrink-0 rounded bg-zinc-800 px-1 font-mono text-[10px] text-zinc-400">#{s.iteration + 1}</span>}
                  {s.healed && (
                    <span className="flex shrink-0 items-center gap-0.5 rounded bg-violet-500/15 px-1 text-[10px] text-violet-200" title={`Self-healed: matched with ${s.strategy}`}>
                      <Sparkles className="size-2.5" />
                      healed
                    </span>
                  )}
                  <span className={clsx('tabular ml-auto shrink-0 pl-2 text-[11px]', paused ? 'text-amber-300/90' : 'text-zinc-500')}>
                    {paused ? 'waiting' : s.durationMs !== null ? formatMs(s.durationMs) : s.status === 'running' ? '…' : ''}
                  </span>
                </button>
                {s.error && !expanded && <p className="mt-0.5 line-clamp-2 pl-[18px] text-xs text-rose-300/90">{s.error}</p>}
                {expanded && (
                  <div className="mt-1.5 mb-1 flex flex-col gap-2 pl-[18px]">
                    {s.error && <p className="rounded-md bg-rose-500/10 px-2.5 py-1.5 text-xs leading-relaxed whitespace-pre-wrap text-rose-200 ring-1 ring-rose-500/25">{s.error}</p>}
                    {(detail.length > 0 || s.strategy) && (
                      <dl className="grid grid-cols-[minmax(4.5rem,auto)_1fr] gap-x-3 gap-y-1 text-xs">
                        {s.strategy && (
                          <div className="contents">
                            <dt className="font-mono text-zinc-500">selector</dt>
                            <dd className={s.healed ? 'text-violet-200' : 'text-zinc-300'}>{s.strategy}</dd>
                          </div>
                        )}
                        {detail.map(([k, v]) => (
                          <div key={k} className="contents">
                            <dt className="font-mono text-zinc-500">{k}</dt>
                            <dd className="min-w-0 text-xs">
                              <ValueText value={v} />
                            </dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    {s.screenshot && <Screenshot name={s.screenshot} alt={`${s.label}: screenshot`} className={dense ? 'h-36 w-full max-w-sm' : 'h-48 w-full max-w-md'} />}
                  </div>
                )}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
