// The notebook's table of contents: headings of text cells and titled cells, with the one in view
// highlighted as the page scrolls.
import { useEffect, useState } from 'react';
import clsx from 'clsx';
import { applyTitleVariables, type VariableValues } from '@shared/dashboards';
import type { OutlineEntry } from '@shared/notebooks';

/** Room for the app header and the notebook's sticky toolbar. */
export const SCROLL_OFFSET = 128;

/** The element an outline entry points at (titled cells anchor on their cell). */
export const outlineTarget = (e: OutlineEntry) => (e.index < 0 ? `cell-${e.cellId}` : e.id);

export function scrollToElement(id: string, smooth = true): boolean {
  const el = document.getElementById(id);
  if (!el) return false;
  window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY - SCROLL_OFFSET), behavior: smooth ? 'smooth' : 'auto' });
  return true;
}

/** The last of `ids` (in document order) whose element has scrolled up to the toolbar. */
export function useScrollSpy(ids: string[]): string | null {
  const [active, setActive] = useState<string | null>(null);
  const key = ids.join('\n');
  useEffect(() => {
    const list = key ? key.split('\n') : [];
    let frame = 0;
    const update = () => {
      frame = 0;
      let current: string | null = null;
      for (const id of list) {
        const el = document.getElementById(id);
        if (!el) continue;
        if (el.getBoundingClientRect().top - SCROLL_OFFSET > 24) break;
        current = id;
      }
      // At the very bottom the last entries may never reach the top.
      if (list.length && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) current = list[list.length - 1]!;
      setActive(current);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [key]);
  return active;
}

export function Outline({ entries, values, onGo }: { entries: OutlineEntry[]; values: VariableValues; onGo: (e: OutlineEntry) => void }) {
  const active = useScrollSpy(entries.map(outlineTarget));
  const top = Math.min(...entries.map((e) => e.level));
  return (
    <nav aria-label="Contents" className="flex flex-col">
      <div className="mb-2 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Contents</div>
      {entries.length ? (
        <ol className="flex flex-col border-l border-zinc-800">
          {entries.map((e) => {
            const on = outlineTarget(e) === active;
            return (
              <li key={`${e.cellId}:${e.id}`}>
                <button
                  type="button"
                  onClick={() => onGo(e)}
                  aria-current={on ? 'location' : undefined}
                  title={applyTitleVariables(e.text, values)}
                  style={{ paddingLeft: 10 + Math.max(0, e.level - top) * 12 }}
                  className={clsx(
                    '-ml-px block w-full cursor-pointer truncate border-l py-1 pr-2 text-left text-[12.5px] leading-5 transition-colors',
                    on ? 'border-accent-400 text-accent-200' : 'border-transparent text-zinc-400 hover:border-zinc-600 hover:text-zinc-100',
                    e.index < 0 && !on && 'text-zinc-500',
                  )}
                >
                  {applyTitleVariables(e.text, values)}
                </button>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="text-xs leading-relaxed text-zinc-600">Headings in text cells and titled graphs show up here.</p>
      )}
    </nav>
  );
}
