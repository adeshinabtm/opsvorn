import { clsx } from 'clsx';
import { useMemo, useState } from 'react';
import { RPA_STEP_GROUPS, RPA_STEPS, type RpaStepDef, type RpaStepType } from '@shared/rpa';
import { SearchInput } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { GROUP_META, stepIcon } from './meta';

/** Picks a step type to add, grouped by kind, with search. */
export function StepPalette({ open, onClose, onPick, apiOnly }: { open: boolean; onClose: () => void; onPick: (type: RpaStepType) => void; apiOnly?: boolean }) {
  const [q, setQ] = useState('');
  const matches = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return RPA_STEPS.filter((d) => !needle || `${d.label} ${d.type} ${d.description} ${GROUP_META[d.group].label}`.toLowerCase().includes(needle));
  }, [q]);
  const pick = (d: RpaStepDef) => {
    onPick(d.type);
    setQ('');
    onClose();
  };

  return (
    <Modal open={open} onClose={onClose} title="Add a step" description="Steps run top to bottom; drag them in the tree to reorder or nest them in blocks." size="xl">
      <div className="flex flex-col gap-4">
        <SearchInput
          value={q}
          onChange={setQ}
          placeholder="Search steps: click, table, http, approval…"
          className="sm:w-full"
          autoFocus
        />
        <div
          className="flex max-h-[60vh] flex-col gap-5 overflow-y-auto pr-1"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && matches[0] && (e.target as HTMLElement).tagName === 'INPUT') pick(matches[0]);
          }}
        >
          {RPA_STEP_GROUPS.map((g) => {
            const items = matches.filter((d) => d.group === g);
            if (!items.length) return null;
            const meta = GROUP_META[g];
            const GroupIcon = meta.icon;
            return (
              <section key={g}>
                <div className="mb-2 flex items-center gap-2">
                  <GroupIcon className={clsx('size-4', meta.tone.split(' ')[0])} />
                  <h4 className="text-xs font-semibold tracking-wide text-zinc-300 uppercase">{meta.label}</h4>
                  <span className="text-xs text-zinc-500">{meta.description}</span>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {items.map((d) => {
                    const Icon = stepIcon(d.type);
                    const dimmed = apiOnly && d.browser;
                    return (
                      <button
                        key={d.type}
                        type="button"
                        onClick={() => pick(d)}
                        className={clsx(
                          'flex cursor-pointer items-start gap-2.5 rounded-lg border border-zinc-800 bg-zinc-900/40 p-2.5 text-left transition-colors hover:border-zinc-600 hover:bg-zinc-800/60 focus-visible:ring-2 focus-visible:ring-accent-500/60 focus-visible:outline-none',
                          dimmed && 'opacity-70',
                        )}
                      >
                        <span className={clsx('flex size-7 shrink-0 items-center justify-center rounded-md ring-1', meta.tone)}>
                          <Icon className="size-3.5" />
                        </span>
                        <span className="min-w-0">
                          <span className="block text-[13px] font-medium text-zinc-100">{d.label}</span>
                          <span className="line-clamp-2 block text-xs leading-snug text-zinc-400">{d.description}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            );
          })}
          {matches.length === 0 && <p className="py-8 text-center text-sm text-zinc-500">No step matches “{q}”.</p>}
        </div>
        {apiOnly && <p className="text-xs text-zinc-500">This bot has no browser steps yet, so it runs without a browser (fast and light). Adding a browser step makes it a browser bot.</p>}
      </div>
    </Modal>
  );
}
