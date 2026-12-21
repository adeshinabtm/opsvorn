// Keyboard shortcuts: a registry (listed in the `?` sheet), one global key listener, `g`-style
// sequences and a hook for page-level shortcuts.
import { useEffect, useRef, useSyncExternalStore } from 'react';

export interface Shortcut {
  /** Stable id; registering the same id again replaces the shortcut. */
  id: string;
  /**
   * Keys: a single key ("?", "/", "j"), a chord with modifiers ("mod+k", "shift+d", "alt+n";
   * mod is ⌘ on macOS and Ctrl elsewhere), or a two-key sequence ("g m").
   */
  keys: string;
  description: string;
  /** Heading in the shortcuts sheet ("Navigation", "General", or a page name). */
  section?: string;
  run: (e: KeyboardEvent) => void;
  /** Ignores the key unless true (checked at key time). */
  when?: () => boolean;
  /** Also fires while typing in a field or while a dialog is open (modifier chords only). */
  global?: boolean;
  /** Hides the shortcut from the sheet. */
  hidden?: boolean;
}

const shortcuts = new Map<string, Shortcut>();
let snapshot: Shortcut[] = [];
const listeners = new Set<() => void>();

function emit() {
  snapshot = [...shortcuts.values()];
  for (const l of listeners) l();
}

/** Adds a shortcut (or replaces the one with the same id). Returns a function that removes it. */
export function registerShortcut(s: Shortcut | Shortcut[]): () => void {
  const list = Array.isArray(s) ? s : [s];
  for (const x of list) shortcuts.set(x.id, { ...x, keys: normalizeKeys(x.keys) });
  emit();
  return () => {
    let changed = false;
    for (const x of list) {
      if (shortcuts.get(x.id)?.run === x.run) {
        shortcuts.delete(x.id);
        changed = true;
      }
    }
    if (changed) emit();
  };
}

export function useShortcuts(): Shortcut[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => snapshot,
  );
}

/**
 * Binds a shortcut while the calling component is mounted, e.g. on a list page:
 * `useShortcut('n', 'New monitor', () => navigate('/monitors/new'), { section: 'Monitors' })`.
 */
export function useShortcut(
  keys: string,
  description: string,
  run: (e: KeyboardEvent) => void,
  opts: { section?: string; when?: () => boolean; global?: boolean; hidden?: boolean; enabled?: boolean } = {},
): void {
  const runRef = useRef(run);
  runRef.current = run;
  const whenRef = useRef(opts.when);
  whenRef.current = opts.when;
  const { section, global, hidden, enabled = true } = opts;
  useEffect(() => {
    if (!enabled) return;
    return registerShortcut({
      id: `hook:${section ?? ''}:${keys}`,
      keys,
      description,
      section,
      global,
      hidden,
      run: (e) => runRef.current(e),
      when: () => whenRef.current?.() ?? true,
    });
  }, [keys, description, section, global, hidden, enabled]);
}

// ------------------------------------------------------------------------------------- matching

export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

/** Lower-cases and orders modifiers so "Shift+Mod+K" and "mod+shift+k" are the same chord. */
function normalizeKeys(keys: string): string {
  return keys
    .trim()
    .split(/\s+/)
    .map((step) => {
      const parts = step === '+' ? ['+'] : step.split('+').map((p) => p.toLowerCase());
      const key = parts.pop() ?? '';
      const mods = ['mod', 'ctrl', 'alt', 'shift'].filter((m) => parts.includes(m));
      return [...mods, key].join('+');
    })
    .join(' ');
}

/** The chord of a key event, in the same form as `normalizeKeys`. */
function chordOf(e: KeyboardEvent): string {
  const mods: string[] = [];
  if (IS_MAC ? e.metaKey : e.ctrlKey) mods.push('mod');
  if (IS_MAC && e.ctrlKey) mods.push('ctrl');
  if (e.altKey) mods.push('alt');
  // Option on macOS turns letters into symbols ("alt+n" types "˜"): use the physical key instead.
  const physical = e.altKey ? /^(?:Key([A-Z])|Digit(\d))$/.exec(e.code) : null;
  const key = physical ? (physical[1] ?? physical[2]!).toLowerCase() : e.key.toLowerCase();
  // Shift is part of printable characters ("?" is shift+/); only named keys keep it.
  if (e.shiftKey && (e.key.length > 1 || /[a-z]/i.test(e.key))) mods.push('shift');
  return [...mods, key].join('+');
}

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
}

function dialogOpen(): boolean {
  return Boolean(document.querySelector('[aria-modal="true"]'));
}

/** Displayable labels of a key string: "g m" → ["G", "M"], "mod+k" → ["⌘", "K"]. */
export function keyLabels(keys: string): string[][] {
  const named: Record<string, string> = {
    mod: IS_MAC ? '⌘' : 'Ctrl',
    ctrl: IS_MAC ? '⌃' : 'Ctrl',
    alt: IS_MAC ? '⌥' : 'Alt',
    shift: IS_MAC ? '⇧' : 'Shift',
    enter: '↵',
    escape: 'Esc',
    arrowup: '↑',
    arrowdown: '↓',
    arrowleft: '←',
    arrowright: '→',
    backspace: '⌫',
    ' ': 'Space',
  };
  return normalizeKeys(keys)
    .split(' ')
    .map((step) => (step === '+' ? ['+'] : step.split('+').map((k) => named[k] ?? (k.length === 1 ? k.toUpperCase() : k[0]!.toUpperCase() + k.slice(1)))));
}

// ---------------------------------------------------------------------------------- the listener

const SEQUENCE_MS = 1200;

let pending: { key: string; at: number } | null = null;
const pendingListeners = new Set<() => void>();

function setPending(p: typeof pending) {
  pending = p;
  for (const l of pendingListeners) l();
}

/** The first key of a sequence in progress ("g"), for the hint shown while waiting for the next key. */
export function usePendingSequence(): string | null {
  return useSyncExternalStore(
    (l) => {
      pendingListeners.add(l);
      return () => pendingListeners.delete(l);
    },
    () => pending?.key ?? null,
  );
}

let timer: ReturnType<typeof setTimeout> | undefined;

function onKeyDown(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing || e.repeat) return;
  if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
  const chord = chordOf(e);
  const typing = isTyping(e.target);
  const blocked = typing || dialogOpen();
  const usable = (s: Shortcut) => (!blocked || (s.global && s.keys.includes('+'))) && (!s.when || s.when());

  if (pending) {
    const seq = `${pending.key} ${chord}`;
    clearTimeout(timer);
    setPending(null);
    const hit = snapshot.find((s) => s.keys === seq && usable(s));
    if (hit) {
      e.preventDefault();
      hit.run(e);
      return;
    }
    if (chord === 'escape') return;
  }

  const exact = snapshot.find((s) => s.keys === chord && usable(s));
  if (exact) {
    e.preventDefault();
    exact.run(e);
    return;
  }
  if (!blocked && snapshot.some((s) => s.keys.startsWith(`${chord} `) && (!s.when || s.when()))) {
    setPending({ key: chord, at: Date.now() });
    clearTimeout(timer);
    timer = setTimeout(() => setPending(null), SEQUENCE_MS);
  }
}

let installed = 0;

/** Installs the global key listener (once, however many hosts call it). Returns the uninstaller. */
export function installShortcutListener(): () => void {
  if (installed++ === 0) window.addEventListener('keydown', onKeyDown);
  return () => {
    if (--installed === 0) {
      window.removeEventListener('keydown', onKeyDown);
      clearTimeout(timer);
      setPending(null);
    }
  };
}
