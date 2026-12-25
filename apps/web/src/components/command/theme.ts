import { useSyncExternalStore } from 'react';

export type ThemePref = 'dark' | 'light' | 'system';
export type Theme = 'dark' | 'light';

const KEY = 'opsvorn.theme';
const DARK_MEDIA = '(prefers-color-scheme: dark)';

function readPref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'dark' || v === 'system' ? v : 'light';
  } catch {
    return 'light';
  }
}

let pref: ThemePref = typeof window === 'undefined' ? 'light' : readPref();
const listeners = new Set<() => void>();

export function resolveTheme(p: ThemePref = pref): Theme {
  if (p !== 'system') return p;
  return typeof window !== 'undefined' && window.matchMedia?.(DARK_MEDIA).matches ? 'dark' : 'light';
}

function apply() {
  const theme = resolveTheme();
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.classList.toggle('dark', theme === 'dark');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#f7f7f9' : '#131218');
  for (const listener of listeners) listener();
}

export function setThemePref(next: ThemePref): void {
  pref = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* private mode */
  }
  apply();
}

/** Switches between dark and light (from system, to the opposite of what is shown). */
export function toggleTheme(): Theme {
  const next: Theme = resolveTheme() === 'dark' ? 'light' : 'dark';
  setThemePref(next);
  return next;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useThemePref(): ThemePref {
  return useSyncExternalStore(subscribe, () => pref, () => 'light');
}

export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, resolveTheme, () => 'light');
}

let started = false;

/** Applies the saved theme and follows the OS setting when the preference is "system". */
export function initTheme(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  apply();
  window.matchMedia?.(DARK_MEDIA).addEventListener?.('change', () => {
    if (pref === 'system') apply();
  });
  window.addEventListener('storage', (e) => {
    if (e.key === KEY || e.key === null) {
      pref = readPref();
      apply();
    }
  });
}
