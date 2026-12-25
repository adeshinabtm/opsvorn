// Shared by the pages that keep an unsaved draft of widgets: dashboards and powerpacks.
import { useContext, useEffect, useRef } from 'react';
import { UNSAFE_NavigationContext, type Navigator as RouterNavigator } from 'react-router';
import { confirmDialog } from '../../lib/confirm';

/** JSON with sorted keys, so semantically equal drafts compare equal. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

/**
 * While `active`, asks before in-app navigation leaves this page (other paths; search-parameter
 * changes such as the time range pass) and before the tab is closed or reloaded. The router is a
 * BrowserRouter, which has no blocker API, so this wraps its navigator. Browser back is not caught.
 */
export function useLeaveGuard(active: boolean, noun: string) {
  const { navigator } = useContext(UNSAFE_NavigationContext);
  useEffect(() => {
    if (!active) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    const nav = navigator as RouterNavigator;
    const { push, replace } = nav;
    let asking = false;
    const guard =
      (go: RouterNavigator['push']): RouterNavigator['push'] =>
      (to, state, opts) => {
        const target = typeof to === 'string' ? new URL(to, window.location.href).pathname : (to.pathname ?? window.location.pathname);
        if (target === window.location.pathname) return go(to, state, opts);
        if (asking) return;
        asking = true;
        void confirmDialog({
          title: 'Leave without saving?',
          message: `Your changes to this ${noun} have not been saved and will be lost.`,
          confirmLabel: 'Leave page',
          cancelLabel: 'Keep editing',
          danger: true,
        }).then((ok) => {
          asking = false;
          if (!ok) return;
          nav.push = push;
          nav.replace = replace;
          go(to, state, opts);
        });
      };
    nav.push = guard(push);
    nav.replace = guard(replace);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      nav.push = push;
      nav.replace = replace;
    };
  }, [active, navigator, noun]);
}

/** ⌘S or Ctrl+S saves while `active`; `save` is null where it can't be used. */
export function useSaveShortcut(active: boolean, save: (() => void) | null) {
  const latest = useRef(save);
  latest.current = save;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        latest.current?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);
}
