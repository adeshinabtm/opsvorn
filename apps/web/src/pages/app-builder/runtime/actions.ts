// Event actions: what buttons, tables, forms and query callbacks do. Values are `{{ }}` templates
// rendered at the moment each step runs, so a step sees what the steps before it changed.
import { renderDeep, renderText, truthy, type Scope } from '@shared/appbuilder-expr';
import type { AppEventAction } from '@shared/appbuilder';
import { errorMessage } from '../../../lib/api';
import { toast } from '../../../lib/toast';
import type { AppRuntime } from './store';

/** Runs that trigger runs can loop; stop after this many levels. */
const MAX_CHAIN = 8;

/** Resolves a link: same-origin paths stay in Opsvorn, other links must be http(s). */
export function safeUrl(raw: unknown): { href: string; external: boolean } | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(s, window.location.origin);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.origin === window.location.origin) return { href: `${u.pathname}${u.search}${u.hash}`, external: false };
  // Relative input must never leave the site (`//evil.example`, `/\evil.example`).
  if (!/^https?:\/\//i.test(s)) return null;
  return { href: u.toString(), external: true };
}

function withParams(path: string, params: unknown): string {
  if (!params || typeof params !== 'object') return path;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const s = qs.toString();
  return s ? `${path}${path.includes('?') ? '&' : '?'}${s}` : path;
}

const TOASTS = { info: toast.info, success: toast.success, warning: toast.alert, danger: toast.error } as const;

async function runAction(rt: AppRuntime, a: AppEventAction, locals: Scope, depth: number): Promise<void> {
  const scope = () => ({ ...rt.scope(), ...locals });
  switch (a.type) {
    case 'run': {
      const ok = await rt.runQuery(a.query, { locals, depth: depth + 1, manual: true });
      if (ok === true) await runActions(rt, a.onSuccess, locals, depth + 1);
      else if (ok === false) await runActions(rt, a.onFailure, locals, depth + 1);
      return;
    }
    case 'refresh':
      await Promise.all((a.queries ?? []).map((q) => rt.runQuery(q, { locals, depth: depth + 1, manual: true })));
      return;
    case 'setState':
      rt.setState(a.key, renderDeep(a.value, scope()));
      return;
    case 'setValue':
      rt.setValue(a.component, renderDeep(a.value, scope()));
      return;
    case 'toast': {
      const message = renderText(a.message ?? '', scope());
      (TOASTS[a.tone ?? 'info'] ?? toast.info)(message || 'Done');
      return;
    }
    case 'openModal':
    case 'closeModal':
      rt.setModal(a.modal, a.type === 'openModal');
      return;
    case 'resetForm':
      rt.resetForm(a.form);
      return;
    case 'navigate': {
      const s = scope();
      const path = a.app ? `/app-builder/apps/${encodeURIComponent(renderText(a.app, s))}` : renderText(a.path ?? '', s);
      const target = safeUrl(path);
      if (!target || target.external) throw new Error('Apps can only navigate to Opsvorn pages');
      rt.env.navigate(withParams(target.href, renderDeep(a.params ?? {}, s)));
      return;
    }
    case 'openUrl': {
      const target = safeUrl(renderText(a.url ?? '', scope()));
      if (!target) throw new Error('Only http(s) links and Opsvorn pages can be opened');
      if (a.newTab) window.open(target.href, '_blank', 'noopener,noreferrer');
      else if (target.external) window.location.assign(target.href);
      else rt.env.navigate(target.href);
      return;
    }
    case 'copy': {
      const text = renderText(a.text ?? '', scope());
      await navigator.clipboard.writeText(text);
      toast.success('Copied to the clipboard');
      return;
    }
  }
}

/** Runs a handler's steps in order. A step that fails stops the handler. */
export async function runActions(rt: AppRuntime, actions: AppEventAction[] | undefined, locals: Scope, depth = 0): Promise<void> {
  if (!actions?.length) return;
  if (depth > MAX_CHAIN) {
    toast.error('Stopped actions that kept triggering each other');
    return;
  }
  for (const a of actions) {
    if (rt.disposed) return;
    try {
      if (typeof a.when === 'string' && a.when.trim() && !truthy(renderDeep(a.when, { ...rt.scope(), ...locals }))) continue;
      await runAction(rt, a, locals, depth);
    } catch (err) {
      toast.error(`The ${a.type} step failed`, { description: errorMessage(err) });
      return;
    }
  }
}
