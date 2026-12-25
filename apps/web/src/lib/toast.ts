import { useSyncExternalStore } from 'react';

export type ToastKind = 'success' | 'error' | 'info' | 'alert';

export interface Toast {
  id: number;
  kind: ToastKind;
  title: string;
  description?: string;
  href?: string;
  duration: number;
}

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function push(kind: ToastKind, title: string, opts: { description?: string; href?: string; duration?: number } = {}) {
  const t: Toast = { id: nextId++, kind, title, description: opts.description, href: opts.href, duration: opts.duration ?? (kind === 'error' ? 7000 : 4000) };
  // Pressing a button again after the same problem renews the message instead of piling up copies.
  toasts = [...toasts.filter((o) => o.kind !== t.kind || o.title !== t.title || o.description !== t.description).slice(-4), t];
  emit();
  if (t.duration > 0) setTimeout(() => dismissToast(t.id), t.duration);
  return t.id;
}

export function dismissToast(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export const toast = {
  success: (title: string, opts?: { description?: string; href?: string; duration?: number }) => push('success', title, opts),
  error: (title: string, opts?: { description?: string; href?: string; duration?: number }) => push('error', title, opts),
  info: (title: string, opts?: { description?: string; href?: string; duration?: number }) => push('info', title, opts),
  alert: (title: string, opts?: { description?: string; href?: string; duration?: number }) => push('alert', title, { duration: 8000, ...opts }),
};

export function useToasts(): Toast[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => toasts,
  );
}
