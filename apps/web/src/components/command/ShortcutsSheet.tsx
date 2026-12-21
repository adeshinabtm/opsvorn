// The `?` keyboard shortcuts sheet, the key-cap renderer shared with the palette, and the hint shown
// while a `g` sequence waits for its second key.
import { clsx } from 'clsx';
import { Keyboard } from 'lucide-react';
import { Fragment, useSyncExternalStore } from 'react';
import { Modal } from '../overlay';
import { keyLabels, usePendingSequence, useShortcuts, type Shortcut } from './shortcuts';

let sheetOpen = false;
const listeners = new Set<() => void>();

function setSheet(open: boolean) {
  sheetOpen = open;
  for (const l of listeners) l();
}

export const openShortcutsSheet = () => setSheet(true);
export const closeShortcutsSheet = () => setSheet(false);

function useSheetOpen(): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => sheetOpen,
  );
}

/** Key caps for a shortcut: "g m" → G then M, "mod+k" → ⌘ K. */
export function Keys({ keys, className, size = 'md' }: { keys: string; className?: string; size?: 'sm' | 'md' }) {
  const steps = keyLabels(keys);
  return (
    <span className={clsx('inline-flex shrink-0 items-center gap-1', className)} aria-label={keys}>
      {steps.map((step, i) => (
        <Fragment key={i}>
          {i > 0 && <span className="text-[10px] text-zinc-600">then</span>}
          {step.map((k, j) => (
            <kbd
              key={j}
              className={clsx(
                'inline-flex items-center justify-center rounded border border-zinc-700 bg-zinc-800 font-mono text-zinc-300',
                size === 'sm' ? 'h-4 min-w-4 px-1 text-[9px]' : 'h-5 min-w-5 px-1 text-[10px]',
              )}
            >
              {k}
            </kbd>
          ))}
        </Fragment>
      ))}
    </span>
  );
}

const SECTION_ORDER = ['General', 'Navigation'];

/** Visible shortcuts grouped by section, General and Navigation first. */
export function shortcutSections(list: Shortcut[]): Array<[string, Shortcut[]]> {
  const by = new Map<string, Shortcut[]>();
  for (const s of list) {
    if (s.hidden) continue;
    const key = s.section ?? 'General';
    by.set(key, [...(by.get(key) ?? []), s]);
  }
  const rank = (name: string) => {
    const i = SECTION_ORDER.indexOf(name);
    return i === -1 ? SECTION_ORDER.length : i;
  };
  return [...by.entries()].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
}

export function ShortcutsSheet() {
  const open = useSheetOpen();
  const all = useShortcuts();
  if (!open) return null;
  const groups = shortcutSections(all);
  return (
    <Modal
      open
      onClose={closeShortcutsSheet}
      title="Keyboard shortcuts"
      description="Shortcuts work anywhere outside text fields. Pages can add their own; they appear here while the page is open."
      icon={<Keyboard />}
      size="xl"
    >
      <div className="grid max-h-[65vh] gap-x-10 gap-y-6 overflow-y-auto pr-1 sm:grid-cols-2" data-testid="shortcuts-sheet">
        {groups.map(([section, items]) => (
          <section key={section}>
            <h3 className="mb-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">{section}</h3>
            <ul className="divide-y divide-zinc-800/70">
              {items.map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-4 py-1.5 text-[13px] text-zinc-300">
                  <span className="min-w-0 truncate">{s.description}</span>
                  <Keys keys={s.keys} />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Modal>
  );
}

/** A small pill listing the possible second keys while a sequence such as `g` is pending. */
export function SequenceHint() {
  const pending = usePendingSequence();
  const all = useShortcuts();
  if (!pending) return null;
  const next = all.filter((s) => !s.hidden && s.keys.startsWith(`${pending} `)).slice(0, 16);
  if (!next.length) return null;
  return (
    <div
      role="status"
      className="pointer-events-none fixed bottom-5 left-1/2 z-[60] w-max max-w-[min(92vw,720px)] -translate-x-1/2 animate-pop-in rounded-xl border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 shadow-2xl shadow-black/60 backdrop-blur"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-zinc-400">
        <Keys keys={pending} size="sm" />
        <span className="text-zinc-600">then</span>
        {next.map((s) => (
          <span key={s.id} className="inline-flex items-center gap-1">
            <Keys keys={s.keys.slice(pending.length + 1)} size="sm" />
            <span className="text-zinc-300">{s.description.replace(/^Go to /, '')}</span>
          </span>
        ))}
      </div>
    </div>
  );
}
