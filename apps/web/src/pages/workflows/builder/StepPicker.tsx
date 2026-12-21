import clsx from 'clsx';
import { LayoutGrid, Plug, ShieldAlert, Split } from 'lucide-react';
import { useMemo, useState } from 'react';
import { ACTION_GROUPS, ACTIONS, CONNECTION_INFO, CONTROL_STEPS, type ActionGroup, type StepKind } from '@shared/workflows';
import { SearchInput } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { categoryLabel } from '../../../lib/format';
import { groupIcon, StepGlyph } from '../common';

type Category = 'all' | 'flow' | ActionGroup;

interface PickItem {
  key: string;
  kind: StepKind;
  action?: string;
  label: string;
  description: string;
  category: Exclude<Category, 'all'>;
  risky?: boolean;
  connection?: string;
}

/** The catalog of steps to add: flow control plus every action, searchable and grouped. */
export function StepPicker({ open, onClose, onPick, isAdmin, where }: { open: boolean; onClose: () => void; onPick: (kind: StepKind, action?: string) => void; isAdmin: boolean; where?: string }) {
  const [q, setQ] = useState('');
  const [cat, setCat] = useState<Category>('all');

  const items = useMemo<PickItem[]>(
    () => [
      ...CONTROL_STEPS.filter((c) => isAdmin || !c.admin).map((c) => ({ key: c.kind, kind: c.kind, label: c.label, description: c.description, category: 'flow' as const })),
      ...ACTIONS.map((a) => ({
        key: a.type,
        kind: 'action' as const,
        action: a.type,
        label: a.label,
        description: a.description,
        category: a.group,
        risky: a.risky,
        connection: a.connection ? `${CONNECTION_INFO[a.connection].label}${a.connectionOptional ? ' (optional)' : ''}` : undefined,
      })),
    ],
    [isAdmin],
  );

  const needle = q.trim().toLowerCase();
  const matches = items.filter((i) => (needle ? `${i.label} ${i.description} ${i.action ?? i.kind} ${categoryLabel(i.category)}`.toLowerCase().includes(needle) : cat === 'all' || i.category === cat));
  const sections: Array<{ title: string; items: PickItem[] }> = needle
    ? [{ title: `${matches.length} match${matches.length === 1 ? '' : 'es'}`, items: matches }]
    : (['flow', ...ACTION_GROUPS] as const)
        .filter((c) => cat === 'all' || c === cat)
        .map((c) => ({ title: c === 'flow' ? 'Flow control' : categoryLabel(c), items: matches.filter((i) => i.category === c) }))
        .filter((s) => s.items.length);

  const counts = (c: Category) => (c === 'all' ? items.length : items.filter((i) => i.category === c).length);
  const nav: Array<{ value: Category; label: string; icon: typeof Split }> = [
    { value: 'all', label: 'Everything', icon: LayoutGrid },
    { value: 'flow', label: 'Flow control', icon: Split },
    ...ACTION_GROUPS.map((g) => ({ value: g as Category, label: categoryLabel(g), icon: groupIcon(g) })),
  ];

  const pick = (i: PickItem) => {
    onPick(i.kind, i.action);
    onClose();
  };

  return (
    <Modal open={open} onClose={onClose} size="xl" title="Add a step" description={where}>
      <div className="grid h-[min(62vh,560px)] grid-cols-[11rem_minmax(0,1fr)] gap-4">
        <nav className="flex flex-col gap-0.5 overflow-y-auto border-r border-zinc-800 pr-3">
          {nav.map((n) => {
            const Icon = n.icon;
            const active = !needle && cat === n.value;
            return (
              <button
                key={n.value}
                type="button"
                onClick={() => {
                  setCat(n.value);
                  setQ('');
                }}
                className={clsx(
                  'flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors',
                  active ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200',
                )}
              >
                <Icon className="size-3.5 shrink-0" />
                <span className="flex-1 truncate">{n.label}</span>
                <span className="tabular text-[10px] text-zinc-600">{counts(n.value)}</span>
              </button>
            );
          })}
        </nav>
        <div className="flex min-h-0 flex-col gap-3">
          <SearchInput value={q} onChange={setQ} placeholder="Search actions: restart, notify, scale, GitHub…" autoFocus className="sm:w-full!" />
          <div className="min-h-0 flex-1 overflow-y-auto pr-1">
            {sections.map((s) => (
              <section key={s.title} className="mb-4">
                <h3 className="mb-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">{s.title}</h3>
                <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                  {s.items.map((i) => (
                    <button
                      key={i.key}
                      type="button"
                      onClick={() => pick(i)}
                      className="group flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-zinc-800/60"
                    >
                      <StepGlyph kind={i.kind} action={i.action} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-[13px] font-medium text-zinc-100">{i.label}</div>
                        <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-zinc-500">{i.description}</p>
                        {(i.risky || i.connection) && (
                          <div className="mt-1.5 flex flex-wrap gap-1.5 text-[10px]">
                            {i.connection && (
                              <span className="inline-flex items-center gap-1 rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-400">
                                <Plug className="size-3" />
                                {i.connection}
                              </span>
                            )}
                            {i.risky && (
                              <span className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-300">
                                <ShieldAlert className="size-3" />
                                Changes systems
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            ))}
            {!sections.length && <p className="py-16 text-center text-sm text-zinc-500">No step matches “{q}”.</p>}
          </div>
        </div>
      </div>
    </Modal>
  );
}
