// Containers (container, tabs, form, modal on the editor canvas), buttons and media.
import { clsx } from 'clsx';
import { ImageOff, ShieldAlert } from 'lucide-react';
import type { FormEvent } from 'react';
import { Button } from '../../../../components/ui';
import { asList, asText, flag } from '../props';
import type { RenderProps } from '../types';

export function ContainerView({ props, children }: RenderProps) {
  const title = asText(props.title);
  const description = asText(props.description);
  const card = props.bordered !== false;
  return (
    <section className={clsx('flex h-full min-h-0 flex-col', card && 'rounded-xl border border-zinc-800 bg-zinc-900/40 p-3')}>
      {(title || description) && (
        <header className="mb-2.5 min-w-0">
          {title && <h3 className="truncate text-sm font-semibold text-zinc-100">{title}</h3>}
          {description && <p className="truncate text-xs text-zinc-500">{description}</p>}
        </header>
      )}
      <div className="min-h-0 flex-1 overflow-auto">{children(null)}</div>
    </section>
  );
}

interface TabOption {
  value: string;
  label?: string;
}

export const tabOptions = (raw: unknown): TabOption[] =>
  asList(raw).flatMap((t) => (t && typeof t === 'object' && asText((t as TabOption).value) ? [{ value: asText((t as TabOption).value), label: asText((t as TabOption).label) }] : []));

export function TabsView({ comp, props, rt, scope, children }: RenderProps) {
  const tabs = tabOptions(props.tabs);
  const exposed = scope[comp.id] as { activeTab?: unknown } | undefined;
  const wanted = asText(exposed?.activeTab);
  const active = tabs.some((t) => t.value === wanted) ? wanted : (tabs[0]?.value ?? '');
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div role="tablist" className="mb-3 flex shrink-0 gap-1 overflow-x-auto border-b border-zinc-800">
        {tabs.map((t) => (
          <button
            key={t.value}
            type="button"
            role="tab"
            aria-selected={t.value === active}
            onClick={() => {
              if (t.value === active) return;
              rt.setUi(comp.id, { activeTab: t.value });
              void rt.fire(comp.id, 'change', { value: t.value });
            }}
            className={clsx(
              '-mb-px cursor-pointer border-b-2 px-3 py-1.5 text-[13px] font-medium whitespace-nowrap transition-colors',
              t.value === active ? 'border-accent-400 text-zinc-50' : 'border-transparent text-zinc-400 hover:text-zinc-200',
            )}
          >
            {t.label || t.value}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">{active ? children(active) : null}</div>
    </div>
  );
}

export function FormView({ comp, props, rt, scope, children, design }: RenderProps) {
  const exposed = (scope[comp.id] ?? {}) as { data?: unknown; valid?: unknown };
  const busy = rt.ui[comp.id]?.busy === true;
  const title = asText(props.title);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (design || busy || flag(props.disabled)) return;
    if (exposed.valid === false) {
      rt.setUi(comp.id, { submitted: true });
      return;
    }
    await rt.fire(comp.id, 'submit', { data: exposed.data ?? {} });
    if (props.resetOnSubmit === true && !rt.disposed) {
      rt.resetForm(comp.id);
      rt.setUi(comp.id, { submitted: false });
    }
  };
  return (
    <form noValidate onSubmit={(e) => void submit(e)} className="flex h-full min-h-0 flex-col rounded-xl border border-zinc-800 bg-zinc-900/40 p-3">
      {title && <h3 className="mb-2.5 truncate text-sm font-semibold text-zinc-100">{title}</h3>}
      <div className="min-h-0 flex-1 overflow-auto">{children(null)}</div>
      <div className="mt-3 flex shrink-0 items-center justify-end gap-2">
        {rt.ui[comp.id]?.submitted === true && exposed.valid === false && <span className="mr-auto text-xs text-rose-300">Fix the highlighted fields</span>}
        <Button type="submit" variant="primary" loading={busy} disabled={flag(props.disabled)}>
          {asText(props.submitLabel) || 'Submit'}
        </Button>
      </div>
    </form>
  );
}

/** A modal on the editor canvas (the viewer opens it as a dialog). */
export function ModalDesignView({ props, children }: RenderProps) {
  return (
    <div className="flex h-full min-h-0 flex-col rounded-xl border border-dashed border-violet-500/50 bg-zinc-900/70 p-3">
      <div className="mb-2.5 flex items-center gap-2">
        <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-violet-300 uppercase">Modal</span>
        <h3 className="truncate text-sm font-semibold text-zinc-100">{asText(props.title)}</h3>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">{children(null)}</div>
    </div>
  );
}

const VARIANTS = new Set(['primary', 'secondary', 'danger', 'ghost']);

export function ButtonView({ comp, props, rt }: RenderProps) {
  const busy = rt.ui[comp.id]?.busy === true || flag(props.loading);
  const variant = VARIANTS.has(String(props.variant)) ? (String(props.variant) as 'primary') : 'primary';
  const label = asText(props.label) || 'Button';
  return (
    <div className="flex h-full items-center">
      <Button variant={variant} loading={busy} disabled={flag(props.disabled)} title={asText(props.tooltip) || label} className="w-full min-w-0" onClick={() => void rt.fire(comp.id, 'click')}>
        <span className="min-w-0 truncate">{label}</span>
      </Button>
    </div>
  );
}

export function ButtonGroupView({ comp, props, rt }: RenderProps) {
  const buttons = tabOptions(props.buttons);
  const variant = ['primary', 'secondary', 'ghost'].includes(String(props.variant)) ? (String(props.variant) as 'secondary') : 'secondary';
  const busy = rt.ui[comp.id]?.busy === true;
  const last = rt.ui[comp.id]?.lastClicked;
  return (
    <div className="flex h-full flex-wrap items-center gap-1.5">
      {buttons.map((b) => (
        <Button
          key={b.value}
          variant={variant}
          size="sm"
          loading={busy && last === b.value}
          disabled={flag(props.disabled) || busy}
          className="max-w-full min-w-0"
          title={b.label || b.value}
          onClick={() => {
            rt.setUi(comp.id, { lastClicked: b.value });
            void rt.fire(comp.id, 'click', { value: b.value, label: b.label || b.value });
          }}
        >
          <span className="min-w-0 truncate">{b.label || b.value}</span>
        </Button>
      ))}
    </div>
  );
}

/** The iframe URL when its origin is allowed by the app settings, else why not. */
export function iframeTarget(raw: unknown, allowed: string[] | undefined): { url: string } | { error: string } {
  const text = asText(raw).trim();
  if (!text) return { error: 'Set a URL to embed' };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { error: 'Not a full URL (https://…)' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'Only http(s) pages can be embedded' };
  if (u.origin === window.location.origin) return { error: 'Opsvorn pages cannot be embedded in an app' };
  const origins = new Set((allowed ?? []).map((o) => o.toLowerCase().replace(/\/+$/, '')));
  if (!origins.has(u.origin.toLowerCase())) return { error: `Add ${u.origin} to the allowed embed origins in the app settings` };
  return { url: u.href };
}

export function IframeView({ props, rt, design }: RenderProps) {
  const target = iframeTarget(props.url, rt.def.settings?.iframeOrigins);
  if ('error' in target)
    return (
      <div className="flex h-full items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-800 px-4 text-center text-xs text-zinc-500">
        <ShieldAlert className="size-4 shrink-0" />
        {target.error}
      </div>
    );
  return (
    <iframe
      src={target.url}
      title={target.url}
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
      referrerPolicy="no-referrer"
      loading="lazy"
      className={clsx('h-full w-full rounded-lg border border-zinc-800 bg-white', design && 'pointer-events-none')}
    />
  );
}

/** https, same-site paths and inline images only (no http mixed content, no javascript:). */
export function imageSrc(raw: unknown): string | null {
  const s = asText(raw).trim();
  if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml|avif);/i.test(s)) return s;
  if (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\')) return s;
  try {
    return new URL(s).protocol === 'https:' ? s : null;
  } catch {
    return null;
  }
}

export function ImageView({ comp, props, rt }: RenderProps) {
  const src = imageSrc(props.src);
  const clickable = comp.events?.some((e) => e.event === 'click');
  if (!src)
    return (
      <div className="flex h-full items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-800 text-xs text-zinc-500">
        <ImageOff className="size-4" />
        {asText(props.src) ? 'Images must use https' : 'No image'}
      </div>
    );
  return (
    <img
      src={src}
      alt={asText(props.alt)}
      referrerPolicy="no-referrer"
      onClick={clickable ? () => void rt.fire(comp.id, 'click') : undefined}
      className={clsx('h-full w-full rounded-lg', props.fit === 'cover' ? 'object-cover' : 'object-contain', clickable && 'cursor-pointer')}
    />
  );
}
