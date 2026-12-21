import { clsx } from 'clsx';
import { ArrowUpDown, Minus, Pencil, Plus } from 'lucide-react';
import type { RpaDiffEntry } from '@shared/rpa';

const KIND = {
  added: { label: 'Added', icon: Plus, cls: 'text-emerald-300 bg-emerald-500/10 ring-emerald-500/25' },
  removed: { label: 'Removed', icon: Minus, cls: 'text-rose-300 bg-rose-500/10 ring-rose-500/25' },
  changed: { label: 'Changed', icon: Pencil, cls: 'text-amber-200 bg-amber-500/10 ring-amber-500/25' },
  moved: { label: 'Moved', icon: ArrowUpDown, cls: 'text-sky-300 bg-sky-500/10 ring-sky-500/25' },
} as const;

/** What changed between two versions of a bot, one line per step (or input/output). */
export function DiffList({ changes, empty = 'No differences.', onStep }: { changes: RpaDiffEntry[]; empty?: string; onStep?: (stepId: string) => void }) {
  if (!changes.length) return <p className="text-sm text-zinc-500">{empty}</p>;
  return (
    <ul className="flex flex-col gap-1">
      {changes.map((c, i) => {
        const k = KIND[c.kind];
        const Icon = k.icon;
        const clickable = Boolean(onStep && c.stepId && c.kind !== 'removed');
        return (
          <li key={i} className="flex items-start gap-2 text-[13px]">
            <span className={clsx('mt-0.5 flex size-4 shrink-0 items-center justify-center rounded ring-1', k.cls)} title={k.label}>
              <Icon className="size-2.5" />
            </span>
            <div className="min-w-0">
              {clickable ? (
                <button type="button" className="cursor-pointer text-left text-zinc-100 hover:text-accent-200" onClick={() => onStep!(c.stepId!)}>
                  {c.label}
                </button>
              ) : (
                <span className={c.kind === 'removed' ? 'text-zinc-400 line-through decoration-zinc-600' : 'text-zinc-100'}>{c.label}</span>
              )}
              {c.fields && c.fields.length > 0 && <span className="ml-1.5 text-xs text-zinc-500">{c.fields.join(', ')}</span>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
