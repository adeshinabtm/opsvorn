import { clsx } from 'clsx';
import { CircleCheck, CircleX, Info, Siren, TriangleAlert, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { settleConfirm, usePendingConfirm } from '../lib/confirm';
import { dismissToast, useToasts, type ToastKind } from '../lib/toast';
import { Input } from './form';
import { Button } from './ui';

let openOverlays = 0;
export function useBodyLock(active: boolean) {
  useEffect(() => {
    if (!active) return;
    openOverlays++;
    document.body.style.overflow = 'hidden';
    return () => {
      openOverlays--;
      if (openOverlays <= 0) document.body.style.overflow = '';
    };
  }, [active]);
}

function useEscape(active: boolean, onClose: () => void) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        ref.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);
}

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
}) {
  useBodyLock(open);
  useEscape(open && dismissable, onClose);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(open, panel);
  useInitialFocus(open, panel, true);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4 sm:pt-[8vh]" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="fixed inset-0 animate-fade-in bg-black/65 backdrop-blur-[2px]" onClick={dismissable ? onClose : undefined} />
      <div
        ref={panel}
        tabIndex={-1}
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
  useBodyLock(open);
  useEscape(open, onClose);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(open, panel);
  useInitialFocus(open, panel, false);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="fixed inset-0 animate-fade-in bg-black/60" onClick={onClose} />
      <div
        ref={panel}
        tabIndex={-1}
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

/** Keep the requested alignment where it fits, otherwise shift the panel inside the viewport. */
function useAnchoredPanel(open: boolean, align: 'left' | 'right') {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = panel.current;
    const anchor = el?.parentElement;
    if (!open || !el || !anchor) return;
    const place = () => {
      const bounds = anchor.getBoundingClientRect();
      const start = align === 'right' ? bounds.right - el.offsetWidth : bounds.left;
      const end = document.documentElement.clientWidth - el.offsetWidth - 12;
      el.style.translate = `${Math.max(12, Math.min(end, start)) - start}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    observer.observe(anchor);
    window.addEventListener('resize', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [open, align]);
  return panel;
}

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
  const panel = useAnchoredPanel(open, align);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div ref={root} className="relative inline-flex">
      {trigger({ open, toggle: () => setOpen((o) => !o) })}
      {open && (
        <div
          ref={panel}
          role="menu"
          className={clsx(
            'absolute top-full z-40 mt-1 max-h-[calc(100dvh-1.5rem)] max-w-[calc(100vw-1.5rem)] animate-pop-in overflow-y-auto rounded-lg border border-zinc-700/80 bg-zinc-900 p-1 shadow-2xl shadow-black/60',
            width,
            align === 'right' ? 'right-0' : 'left-0',
          )}
        >
          {header}
          {items.map((item, i) => {
            if (item === 'divider') return <div key={i} className="my-1 h-px bg-zinc-800" />;
            const cls = clsx(
              'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors [&_svg]:size-3.5 [&_svg]:shrink-0',
              item.disabled ? 'pointer-events-none opacity-40' : item.danger ? 'text-rose-300 hover:bg-rose-500/10' : 'text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100',
            );
            const content = (
              <>
                {item.icon}
                <span className="flex-1 truncate">{item.label}</span>
                {item.hint && <span className="text-[11px] text-zinc-500">{item.hint}</span>}
              </>
            );
            return item.href ? (
              <Link key={i} role="menuitem" to={item.href} className={cls} onClick={() => setOpen(false)}>
                {content}
              </Link>
            ) : (
              <button
                key={i}
                type="button"
                role="menuitem"
                className={cls}
                onClick={() => {
                  setOpen(false);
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
  width = 'w-72',
  className,
}: {
  trigger: (props: { open: boolean; toggle: () => void }) => ReactNode;
  children: ReactNode | ((close: () => void) => ReactNode);
  align?: 'left' | 'right';
  width?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const panel = useAnchoredPanel(open, align);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const close = () => setOpen(false);
  return (
    <div ref={root} className="relative inline-flex">
      {trigger({ open, toggle: () => setOpen((o) => !o) })}
      {open && (
        <div
          ref={panel}
          role="dialog"
          className={clsx(
            'absolute top-full z-40 mt-1 max-w-[calc(100vw-1.5rem)] animate-pop-in rounded-lg border border-zinc-700/80 bg-zinc-900 p-3 shadow-2xl shadow-black/60',
            width,
            align === 'right' ? 'right-0' : 'left-0',
            className,
          )}
        >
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
    <div className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-[min(380px,calc(100vw-2rem))] flex-col gap-2" aria-live="polite">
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
