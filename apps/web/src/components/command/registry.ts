// The command palette's commands registry and open state. Any module can register commands (globally
// at import time, or while a page is mounted with `useRegisterCommands`); the palette lists them
// under "Pages & commands" and in `>` mode.
import type { LucideIcon } from 'lucide-react';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { hasRole } from '../../lib/auth';
import type { Role } from '../../lib/types';

export interface CommandScope {
  pathname: string;
  search: string;
  role: Role;
}

/** What a running command can do. */
export interface CommandRunContext extends CommandScope {
  /** In-app navigation (absolute URLs open a new tab). */
  navigate(to: string, opts?: { newTab?: boolean; replace?: boolean }): void;
  /** Opens a sub-list in the palette, such as the time ranges. */
  push(page: CommandPage): void;
  /** Opens one of the modals hosted next to the palette. */
  openModal(name: PaletteModal): void;
  /** Closes the palette (done automatically after `run` unless it returns a page or `keepOpen`). */
  close(): void;
}

export interface Command {
  /** Stable id; registering the same id again replaces the command. */
  id: string;
  title: string;
  subtitle?: string;
  /** Group heading in `>` mode ("Navigation", "Create", "Actions"…). */
  section?: string;
  /** Extra words the command matches on. */
  keywords?: string[];
  icon?: LucideIcon;
  /** Keys shown next to the command, as written for `registerShortcut` ("g m", "mod+k"). */
  shortcut?: string;
  /** Navigation target: commands with `href` need no `run`. */
  href?: string;
  /** Returning a page opens it inside the palette. */
  run?: (ctx: CommandRunContext) => void | CommandPage | Promise<void>;
  /** Minimum role (viewer < responder < admin < owner). */
  role?: Role;
  /** Hides the command unless true (e.g. only on some routes). */
  when?: (scope: CommandScope) => boolean;
  /** Suggested first when the palette opens empty on a page where this is true. */
  contextual?: (scope: CommandScope) => boolean;
  /** Ranks the command above others that match equally well (default 0). */
  priority?: number;
  /** Keeps the palette open after `run`. */
  keepOpen?: boolean;
}

/** A nested list inside the palette (Backspace or Escape goes back). */
export interface CommandPage {
  id: string;
  title: string;
  placeholder?: string;
  commands: Command[];
}

export type PaletteModal = 'declare-incident' | 'page-someone' | 'save-view';

// -------------------------------------------------------------------------------------- registry

const commands = new Map<string, Command>();
let snapshot: Command[] = [];
const listeners = new Set<() => void>();

function emit() {
  snapshot = [...commands.values()];
  for (const l of listeners) l();
}

/** Adds commands (or replaces those with the same id). Returns a function that removes them. */
export function registerCommand(cmd: Command | Command[]): () => void {
  const list = Array.isArray(cmd) ? cmd : [cmd];
  for (const c of list) commands.set(c.id, c);
  emit();
  return () => {
    let changed = false;
    for (const c of list) {
      if (commands.get(c.id) === c) {
        commands.delete(c.id);
        changed = true;
      }
    }
    if (changed) emit();
  };
}

export function unregisterCommand(id: string): void {
  if (commands.delete(id)) emit();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Every registered command (re-renders when the registry changes). */
export function useCommands(): Command[] {
  return useSyncExternalStore(subscribe, () => snapshot);
}

/**
 * Registers commands while a component is mounted, e.g. page-specific actions:
 * `useRegisterCommands(() => [{ id: 'logs.live', title: 'Toggle live tail', run: toggle }], [toggle])`.
 */
export function useRegisterCommands(factory: () => Command[], deps: readonly unknown[]): void {
  const ref = useRef(factory);
  ref.current = factory;
  useEffect(() => registerCommand(ref.current()), deps);
}

// ------------------------------------------------------------------------------------ matching

export function roleAllows(role: Role, min: Role | undefined): boolean {
  return !min || hasRole({ role }, min);
}

/** Commands usable in the current scope. */
export function availableCommands(all: Command[], scope: CommandScope): Command[] {
  return all.filter((c) => roleAllows(scope.role, c.role) && (!c.when || c.when(scope)));
}

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');

/** Whether the letters of `needle` appear in order in `hay` ("mntr" ~ "monitors"). */
function subsequence(needle: string, hay: string): boolean {
  let i = 0;
  for (const ch of hay) if (ch === needle[i] && ++i === needle.length) return true;
  return needle.length === 0;
}

/**
 * How well a command matches typed text (0 = no match). Every word must match the title, subtitle,
 * keywords or section; a title prefix scores highest.
 */
export function scoreCommand(cmd: Command, text: string): number {
  const words = norm(text).split(/\s+/).filter(Boolean);
  if (!words.length) return 1 + (cmd.priority ?? 0) / 100;
  const title = norm(cmd.title);
  const titleWords = title.split(/[^a-z0-9]+/).filter(Boolean);
  const rest = norm([cmd.subtitle ?? '', ...(cmd.keywords ?? []), cmd.section ?? ''].join(' '));
  let score = 0;
  for (const [i, w] of words.entries()) {
    if (i === 0 && title.startsWith(w)) score += 4;
    else if (titleWords.some((t) => t.startsWith(w))) score += 3;
    else if (title.includes(w)) score += 2;
    else if (rest.split(/[^a-z0-9]+/).some((t) => t.startsWith(w))) score += 1.5;
    else if (rest.includes(w)) score += 1;
    else if (w.length >= 3 && subsequence(w, title.replace(/[^a-z0-9]/g, ''))) score += 0.6;
    else return 0;
  }
  if (title === words.join(' ')) score += 2;
  return score / words.length + (cmd.priority ?? 0) / 100;
}

/** Commands matching `text`, best first. */
export function matchCommands(list: Command[], text: string, limit = 50): Command[] {
  const scored: Array<[Command, number]> = [];
  for (const c of list) {
    const s = scoreCommand(c, text);
    if (s > 0) scored.push([c, s]);
  }
  scored.sort((a, b) => b[1] - a[1] || a[0].title.localeCompare(b[0].title));
  return scored.slice(0, limit).map(([c]) => c);
}

// ---------------------------------------------------------------------------------- open state

export interface PaletteState {
  open: boolean;
  /** Initial text when opened (e.g. "> " for commands). */
  query: string;
  /** Bumped on every open so the palette resets its input. */
  session: number;
  modal: PaletteModal | null;
}

let state: PaletteState = { open: false, query: '', session: 0, modal: null };
const stateListeners = new Set<() => void>();

function setState(patch: Partial<PaletteState>) {
  state = { ...state, ...patch };
  for (const l of stateListeners) l();
}

/** Opens the palette, optionally prefilled ("> " lists commands, "@" people…). */
export function openPalette(query = ''): void {
  setState({ open: true, query, session: state.session + 1 });
}

export function closePalette(): void {
  if (state.open) setState({ open: false });
}

export function togglePalette(query = ''): void {
  if (state.open) closePalette();
  else openPalette(query);
}

export function openPaletteModal(modal: PaletteModal | null): void {
  setState({ modal, open: modal ? false : state.open });
}

export function usePaletteState(): PaletteState {
  return useSyncExternalStore(
    (l) => {
      stateListeners.add(l);
      return () => stateListeners.delete(l);
    },
    () => state,
  );
}
