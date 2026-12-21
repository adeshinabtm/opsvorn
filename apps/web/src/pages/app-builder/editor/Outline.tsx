// The component tree: every component by grid, modals last. Clicking a row selects it on the canvas.
import { componentSpec, type AppComponent, type AppDefinition } from '@shared/appbuilder';
import { clsx } from 'clsx';
import { EyeOff, Layers } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { childrenOf, modalsOf, readingOrder } from '../runtime/layout';
import { ComponentIcon } from './Palette';

/** Scrolls the canvas to a component (after a selection from outside the canvas). */
export function revealComponent(id: string) {
  requestAnimationFrame(() => document.querySelector(`[data-design-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
}

export function Outline({ def, selected, onSelect }: { def: AppDefinition; selected: string | null; onSelect: (id: string) => void }) {
  const row = (c: AppComponent, depth: number) => (
    <button
      type="button"
      onClick={() => {
        onSelect(c.id);
        revealComponent(c.id);
      }}
      style={{ paddingLeft: 8 + depth * 14 }}
      className={clsx(
        'flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-xs transition-colors',
        selected === c.id ? 'bg-accent-500/15 text-accent-100' : 'text-zinc-300 hover:bg-zinc-800/60',
      )}
    >
      <ComponentIcon type={c.type} className="size-3.5 shrink-0 text-zinc-500" />
      <span className="min-w-0 flex-1 truncate font-mono">{c.id}</span>
      {c.slot && <span className="truncate text-[10px] text-zinc-500">{c.slot}</span>}
      {c.hidden && <EyeOff className="size-3 shrink-0 text-zinc-500" aria-label="Has a hidden rule" />}
    </button>
  );
  const tree = (parent: string, depth: number): ReactNode =>
    readingOrder(childrenOf(def, parent)).map((c) => (
      <Fragment key={c.id}>
        {row(c, depth)}
        {componentSpec(c.type)?.container && depth < 12 && tree(c.id, depth + 1)}
      </Fragment>
    ));
  const roots = readingOrder(childrenOf(def, null));
  const modals = modalsOf(def);
  if (!roots.length && !modals.length)
    return (
      <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-xs text-zinc-500">
        <Layers className="size-5 text-zinc-600" />
        No components yet
      </div>
    );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
      {roots.map((c) => (
        <Fragment key={c.id}>
          {row(c, 0)}
          {componentSpec(c.type)?.container && tree(c.id, 1)}
        </Fragment>
      ))}
      {modals.length > 0 && <div className="mt-3 mb-1 px-2 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">Modals</div>}
      {modals.map((m) => (
        <Fragment key={m.id}>
          {row(m, 0)}
          {tree(m.id, 1)}
        </Fragment>
      ))}
    </div>
  );
}
