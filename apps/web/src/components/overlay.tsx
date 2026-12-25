import { QueryClientContext } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { CircleCheck, CircleX, Info, Siren, TriangleAlert, X } from 'lucide-react';
import { useContext, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { confirmDialog, settleConfirm, usePendingConfirm } from '../lib/confirm';
import { useEscapeLayer } from '../lib/escape';
import { dismissToast, useToasts, type ToastKind } from '../lib/toast';
import { Input } from './form';
import { PANEL_CLASS, useAnchoredPanel, useBodyLock } from './panel';
import { Button } from './ui';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const traps: object[] = [];

/** While a dialog is open, Tab and Shift+Tab stay inside it (the newest one when they stack); on close, focus goes back where it was. */
export function useFocusTrap(active: boolean, panel: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!active) return;
    const token = {};
    traps.push(token);
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (e: KeyboardEvent) => {
      const root = panel.current;
      if (e.key !== 'Tab' || e.defaultPrevented || !root || traps[traps.length - 1] !== token) return;
      // Another modal layer, such as the command palette, keeps its own focus.
      const layer = document.activeElement?.closest('[aria-modal="true"]');
      if (layer && !layer.contains(root)) return;
      const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
      const first = items[0];
      const last = items[items.length - 1];
      const current = document.activeElement;
      const outside = !root.contains(current);
      if (!first || !last) {
        e.preventDefault();
        root.focus();
      } else if (e.shiftKey ? outside || current === first || current === root : outside || current === last) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      traps.splice(traps.indexOf(token), 1);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [active, panel]);
}

/** Focuses the element marked `data-autofocus` (or, with `fields`, the first field), else the panel itself. */
function useInitialFocus(active: boolean, panel: RefObject<HTMLElement | null>, fields: boolean) {
  useEffect(() => {
    if (!active) return;
    const t = setTimeout(() => {
      const root = panel.current;
      if (!root || root.contains(document.activeElement)) return;
      const el = root.querySelector<HTMLElement>(fields ? '[data-autofocus], input:not([type=hidden]):not([disabled]), textarea, select' : '[data-autofocus]');
      (el ?? root).focus();
    }, 20);
    return () => clearTimeout(t);
  }, [active, panel, fields]);
}

const LOOKUP_FIELD = /^(search|find|filter)/i;
type TextField = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/**
 * A stray click beside a dialog, or Escape, asks before throwing away text that was typed into it and
 * not saved. Its own Cancel and close buttons close at once: pressing those is a decision.
 */
function useCarefulClose(open: boolean, onClose: () => void, ask = true) {
  const mutations = useContext(QueryClientContext)?.getMutationCache();
  const before = useRef(new Map<TextField, string>());
  const typedAt = useRef(0);
  useEffect(() => {
    if (open) return;
    before.current.clear();
    typedAt.current = 0;
  }, [open]);

  const field = (e: SyntheticEvent<HTMLElement>): TextField | null => {
    const el = e.target;
    // React events also bubble up from dialogs opened by this one; those look after themselves.
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) || !e.currentTarget.contains(el)) return null;
    return LOOKUP_FIELD.test(el.getAttribute('aria-label') ?? el.getAttribute('placeholder') ?? '') ? null : el;
  };
  const close = async () => {
    const changed = typedAt.current > 0 && [...before.current].some(([el, text]) => el.isConnected && el.value !== text);
    const saved = mutations?.getAll().some((m) => m.state.status === 'success' && m.state.submittedAt >= typedAt.current);
    if (ask && changed && !saved && !(await confirmDialog({ title: 'Discard what you entered?', message: 'It has not been saved yet.', confirmLabel: 'Discard', cancelLabel: 'Keep editing', danger: true }))) return;
    onClose();
  };
  return {
    close: () => void close(),
    watch: {
      onFocus: (e: SyntheticEvent<HTMLElement>) => {
        const el = field(e);
        if (el && !before.current.has(el)) before.current.set(el, el.value);
      },
      onInput: (e: SyntheticEvent<HTMLElement>) => {
        const el = field(e);
        if (!el) return;
        if (!before.current.has(el)) before.current.set(el, '');
        typedAt.current = Date.now();
      },
    },
  };
}

const MODAL_SIZES = { sm: 'max-w-md', md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-4xl', full: 'max-w-6xl' } as const;

export function Modal({
  open,
  onClose,
  title,
  description,
  icon,
  children,
  footer,
  size = 'md',
  dismissable = true,
  askBeforeClosing = true,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof MODAL_SIZES;
  dismissable?: boolean;
  /** Turn off where `onClose` asks by itself. */
  askBeforeClosing?: boolean;
}) {
  const { close, watch } = useCarefulClose(open, onClose, askBeforeClosing);
  useBodyLock(open);
  useEscapeLayer(open, dismissable ? close : null);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(open, panel);
  useInitialFocus(open, panel, true);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4 sm:pt-[8vh]" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="fixed inset-0 animate-fade-in bg-black/65 backdrop-blur-[2px]" onClick={dismissable ? close : undefined} />
      <div
        ref={panel}
        tabIndex={-1}
        {...watch}
        className={clsx(
          'relative z-10 flex w-full animate-pop-in flex-col rounded-xl border border-zinc-700/70 bg-zinc-900 shadow-2xl shadow-black/70 outline-none',
          MODAL_SIZES[size],
        )}
      >
        <div className="flex items-start gap-3 px-5 pt-4 pb-3">
          {icon && <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-300 [&_svg]:size-4">{icon}</div>}
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-[15px] font-semibold text-zinc-50">
              {title}
            </h2>
            {description && <p className="mt-1 text-xs leading-relaxed text-zinc-400">{description}</p>}
          </div>
          {dismissable && (
            <button type="button" aria-label="Close" onClick={onClose} className="-mt-0.5 -mr-1 cursor-pointer rounded-md p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
              <X className="size-4" />
            </button>
          )}
        </div>
        {children && <div className="min-h-0 px-5 pb-4">{children}</div>}
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 rounded-b-xl border-t border-zinc-800 bg-zinc-950/40 px-5 py-3">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

const DRAWER_SIZES = { md: 'max-w-xl', lg: 'max-w-3xl', xl: 'max-w-5xl' } as const;

export function Drawer({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = 'md',
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof DRAWER_SIZES;
}) {
  const { close, watch } = useCarefulClose(open, onClose);
  useBodyLock(open);
  useEscapeLayer(open, close);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(open, panel);
  useInitialFocus(open, panel, false);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="fixed inset-0 animate-fade-in bg-black/60" onClick={close} />
      <div
        ref={panel}
        tabIndex={-1}
        {...watch}
        className={clsx('relative z-10 flex h-full w-full animate-slide-in-right flex-col border-l border-zinc-800 bg-zinc-900 shadow-2xl outline-none', DRAWER_SIZES[size])}
      >
        <div className="flex items-start gap-3 border-b border-zinc-800 px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-[15px] font-semibold text-zinc-50">
              {title}
            </h2>
            {description && <p className="mt-1 text-xs text-zinc-400">{description}</p>}
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className="cursor-pointer rounded-md p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
            <X className="size-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex items-center justify-end gap-2 border-t border-zinc-800 bg-zinc-950/40 px-5 py-3">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export type MenuItem =
  | { label: ReactNode; icon?: ReactNode; onClick?: () => void; href?: string; danger?: boolean; disabled?: boolean; hint?: string }
  | 'divider';

/** Focus goes back to the button that opened a panel when the panel closes from the keyboard or a choice in it. */
const focusTrigger = (root: HTMLElement | null) => root?.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true });

export function Menu({
  trigger,
  items,
  align = 'right',
  width = 'w-52',
  header,
}: {
  trigger: (props: { open: boolean; toggle: () => void }) => ReactNode;
  items: MenuItem[];
  align?: 'left' | 'right';
  width?: string;
  header?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const panel = useAnchoredPanel(open, { align });
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);
  const dismiss = () => {
    setOpen(false);
    focusTrigger(root.current);
  };
  useEscapeLayer(open, dismiss);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!open || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || (e.target as HTMLElement).matches('input, textarea, select')) return;
    const choices = [...(root.current?.querySelectorAll<HTMLElement>('[role=menuitem]:not(:disabled)') ?? [])];
    if (!choices.length) return;
    e.preventDefault();
    const at = choices.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? choices.length - 1 : e.key === 'ArrowDown' ? (at + 1) % choices.length : (at < 1 ? choices.length : at) - 1;
    choices[next]!.focus();
  };
  return (
    <div ref={root} className="relative inline-flex" onKeyDown={onKeyDown}>
      {trigger({ open, toggle: () => setOpen((o) => !o) })}
      {open && (
        <div ref={panel} role="menu" className={clsx(PANEL_CLASS, 'p-1', width)}>
          {header}
          {items.map((item, i) => {
            if (item === 'divider') return <div key={i} className="my-1 h-px bg-zinc-800" />;
            const cls = clsx(
              'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors [&_svg]:size-3.5 [&_svg]:shrink-0',
              item.disabled ? 'pointer-events-none opacity-40' : item.danger ? 'text-rose-300 hover:bg-rose-500/10 focus-visible:bg-rose-500/10' : 'text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 focus-visible:bg-zinc-800 focus-visible:text-zinc-100',
            );
            const content = (
              <>
                {item.icon}
                <span className="flex-1 truncate">{item.label}</span>
                {item.hint && <span className="text-[11px] text-zinc-500">{item.hint}</span>}
              </>
            );
            return item.href && !item.disabled ? (
              <Link key={i} role="menuitem" to={item.href} className={cls} onClick={() => setOpen(false)}>
                {content}
              </Link>
            ) : (
              <button
                key={i}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                className={cls}
                onClick={() => {
                  // Focus the trigger first, so a dialog this item opens returns focus there.
                  dismiss();
                  item.onClick?.();
                }}
              >
                {content}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** A click-to-open panel anchored below its trigger; closes on outside click or Escape. */
export function Popover({
  trigger,
  children,
  align = 'left',
  side,
  width = 'w-72',
  className,
}: {
  trigger: (props: { open: boolean; toggle: () => void }) => ReactNode;
  children: ReactNode | ((close: () => void) => ReactNode);
  align?: 'left' | 'right';
  side?: 'below' | 'right';
  width?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const panel = useAnchoredPanel(open, { align, side });
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);
  const dismiss = () => {
    setOpen(false);
    focusTrigger(root.current);
  };
  useEscapeLayer(open, dismiss);
  const close = () => setOpen(false);
  return (
    <div ref={root} className="relative inline-flex">
      {trigger({ open, toggle: () => setOpen((o) => !o) })}
      {open && (
        <div ref={panel} role="dialog" className={clsx(PANEL_CLASS, !/(^|\s)p-/.test(className ?? '') && 'p-3', width, className)}>
          {typeof children === 'function' ? children(close) : children}
        </div>
      )}
    </div>
  );
}

const TOAST_ICON: Record<ToastKind, ReactNode> = {
  success: <CircleCheck className="size-4 text-emerald-400" />,
  error: <CircleX className="size-4 text-rose-400" />,
  info: <Info className="size-4 text-sky-400" />,
  alert: <Siren className="size-4 text-rose-400" />,
};

export function ToastHost() {
  const toasts = useToasts();
  return (
    <div data-toasts className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-[min(380px,calc(100vw-2rem))] flex-col gap-2" aria-live="polite">
      {toasts.map((t) => {
        const body = (
          <>
            <div className="mt-0.5">{TOAST_ICON[t.kind]}</div>
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-zinc-100">{t.title}</div>
              {t.description && <div className="mt-0.5 line-clamp-3 text-xs break-words text-zinc-400">{t.description}</div>}
            </div>
          </>
        );
        return (
          <div
            key={t.id}
            className={clsx(
              'pointer-events-auto relative flex animate-toast-in items-start gap-2.5 rounded-lg border bg-zinc-900/95 py-3 pr-8 pl-3 shadow-2xl shadow-black/60 backdrop-blur',
              t.kind === 'alert' ? 'border-rose-500/40' : t.kind === 'error' ? 'border-rose-500/25' : 'border-zinc-700/80',
            )}
          >
            {t.href ? (
              <Link to={t.href} className="flex min-w-0 flex-1 items-start gap-2.5" onClick={() => dismissToast(t.id)}>
                {body}
              </Link>
            ) : (
              body
            )}
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => dismissToast(t.id)}
              className="absolute top-2 right-2 cursor-pointer rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
            >
              <X className="size-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function ConfirmHost() {
  const pending = usePendingConfirm();
  const [typed, setTyped] = useState('');
  useEffect(() => setTyped(''), [pending]);
  if (!pending) return null;
  const blocked = Boolean(pending.typeToConfirm) && typed !== pending.typeToConfirm;
  return (
    <Modal
      open
      size="sm"
      askBeforeClosing={false}
      onClose={() => settleConfirm(false)}
      title={pending.title}
      icon={pending.danger ? <TriangleAlert className="text-rose-400" /> : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={() => settleConfirm(false)}>
            {pending.cancelLabel ?? 'Cancel'}
          </Button>
          <Button variant={pending.danger ? 'danger' : 'primary'} disabled={blocked} onClick={() => settleConfirm(true)} data-autofocus={!pending.typeToConfirm || undefined}>
            {pending.confirmLabel ?? 'Confirm'}
          </Button>
        </>
      }
    >
      {pending.message && <p className="text-[13px] leading-relaxed text-zinc-400">{pending.message}</p>}
      {pending.typeToConfirm && (
        <form
          className="mt-3 flex flex-col gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!blocked) settleConfirm(true);
          }}
        >
          <label className="text-xs text-zinc-400">
            Type <span className="font-mono text-zinc-200">{pending.typeToConfirm}</span> to confirm
          </label>
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        </form>
      )}
    </Modal>
  );
}
