// Editor keyboard shortcuts: undo and redo, save, delete, duplicate, nudge and resize the selection.
import type { AppLayout } from '@shared/appbuilder';
import { useEffect, useRef } from 'react';
import { typingTarget } from './dnd';
import type { EditorState } from './useEditor';

export interface ShortcutActions {
  remove: (ids: string[]) => void;
  duplicate: (ids: string[]) => void;
  nudge: (id: string, delta: Partial<AppLayout>) => void;
}

const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

export function useShortcuts(ed: EditorState, designing: boolean, actions: ShortcutActions) {
  const live = useRef({ ed, designing, actions });
  useEffect(() => {
    live.current = { ed, designing, actions };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { ed, designing, actions } = live.current;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && key === 's') {
        e.preventDefault();
        void ed.flush();
        return;
      }
      if (e.defaultPrevented || typingTarget(e.target)) return;
      if (mod && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) ed.redo();
        else ed.undo();
        return;
      }
      if (mod && key === 'y') {
        e.preventDefault();
        ed.redo();
        return;
      }
      const sel = ed.selected ? ed.def.components.find((c) => c.id === ed.selected) : undefined;
      if (!designing || !sel) return;
      if (mod && key === 'd') {
        e.preventDefault();
        actions.duplicate([sel.id]);
      } else if (!mod && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault();
        actions.remove([sel.id]);
      } else if (!mod && e.key === 'Escape') {
        ed.select(sel.parent ?? null);
      } else if (!mod && !e.altKey && ARROWS[e.key]) {
        e.preventDefault();
        const [dx, dy] = ARROWS[e.key]!;
        actions.nudge(sel.id, e.shiftKey ? { w: dx, h: dy } : { x: dx, y: dy });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
