// Shared pieces of the public status page: locale-aware formatting, the page context and the theme scope.
import { clsx } from 'clsx';
import { isStatusLocale, statusTranslator, type StatusLocale, type StatusPageTheme } from '@shared/statuspages';
import { createContext, useContext, useEffect, useMemo, type CSSProperties, type ReactNode } from 'react';

export type Translate = ReturnType<typeof statusTranslator>;

/** Locale-aware formatters for the visitor (dates in their time zone, numbers in the page language). */
export interface Formatters {
  dateTime: (iso: string | null | undefined) => string;
  date: (iso: string | null | undefined) => string;
  /** A UTC calendar day (YYYY-MM-DD) as a date. */
  day: (day: string) => string;
  month: (iso: string) => string;
  time: (iso: string) => string;
  relative: (iso: string | null | undefined) => string;
  duration: (seconds: number) => string;
  /** Uptime percentage without the % sign, never rounded up to 100. */
  pct: (v: number) => string;
  ms: (v: number) => string;
  tz: (d: Date) => string;
}

export function makeFormatters(intl: string): Formatters {
  const safe = (make: () => Intl.DateTimeFormat) => {
    try {
      return make();
    } catch {
      return new Intl.DateTimeFormat('en', { dateStyle: 'medium' });
    }
  };
  const dt = safe(() => new Intl.DateTimeFormat(intl, { dateStyle: 'medium', timeStyle: 'short' }));
  const d = safe(() => new Intl.DateTimeFormat(intl, { dateStyle: 'medium' }));
  const utc = safe(() => new Intl.DateTimeFormat(intl, { dateStyle: 'medium', timeZone: 'UTC' }));
  const month = safe(() => new Intl.DateTimeFormat(intl, { month: 'long', year: 'numeric' }));
  const time = safe(() => new Intl.DateTimeFormat(intl, { timeStyle: 'short' }));
  const rtf = new Intl.RelativeTimeFormat(intl, { numeric: 'auto' });
  const pct = new Intl.NumberFormat(intl, { maximumFractionDigits: 2 });
  const ms = new Intl.NumberFormat(intl, { maximumFractionDigits: 0 });
  const unit = (u: 'day' | 'hour' | 'minute' | 'second') => new Intl.NumberFormat(intl, { style: 'unit', unit: u, unitDisplay: 'narrow' });
  const units = { day: unit('day'), hour: unit('hour'), minute: unit('minute'), second: unit('second') };
  const valid = (iso: string | null | undefined): Date | null => {
    if (!iso) return null;
    const v = new Date(iso);
    return Number.isNaN(v.getTime()) ? null : v;
  };
  return {
    dateTime: (iso) => {
      const v = valid(iso);
      return v ? dt.format(v) : '—';
    },
    date: (iso) => {
      const v = valid(iso);
      return v ? d.format(v) : '—';
    },
    day: (day) => utc.format(new Date(`${day}T00:00:00Z`)),
    month: (iso) => month.format(new Date(iso)),
    time: (iso) => time.format(new Date(iso)),
    relative: (iso) => {
      const v = valid(iso);
      if (!v) return '—';
      const s = (v.getTime() - Date.now()) / 1000;
      const a = Math.abs(s);
      if (a < 45) return rtf.format(0, 'second');
      if (a < 3600) return rtf.format(Math.round(s / 60), 'minute');
      if (a < 86_400) return rtf.format(Math.round(s / 3600), 'hour');
      if (a < 30 * 86_400) return rtf.format(Math.round(s / 86_400), 'day');
      return d.format(v);
    },
    duration: (seconds) => {
      const total = Math.max(0, Math.round(seconds));
      if (total < 60) return units.second.format(total);
      const days = Math.floor(total / 86_400);
      const hours = Math.floor((total % 86_400) / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      const parts: string[] = [];
      if (days) parts.push(units.day.format(days));
      if (hours) parts.push(units.hour.format(hours));
      if (minutes && !days) parts.push(units.minute.format(minutes));
      return parts.join(' ');
    },
    pct: (v) => pct.format(Math.floor(v * 100) / 100),
    ms: (v) => `${ms.format(v)} ms`,
    tz: (date) => {
      try {
        return new Intl.DateTimeFormat(intl, { timeZoneName: 'short' }).formatToParts(date).find((p) => p.type === 'timeZoneName')?.value ?? '';
      } catch {
        return '';
      }
    },
  };
}

/** Picks the visitor's regional variant when it matches the page language (en-GB dates for an English page). */
export function intlLocale(locale: StatusLocale): string {
  const nav = typeof navigator !== 'undefined' ? navigator.language : '';
  return nav && nav.toLowerCase().split('-')[0] === locale ? nav : locale;
}

/** The language for pages that could not load yet: ?lang=, else the browser's, else English. */
export function fallbackLocale(lang: string | null): StatusLocale {
  if (isStatusLocale(lang)) return lang;
  const nav = typeof navigator !== 'undefined' ? navigator.language.toLowerCase().split('-')[0] : '';
  return isStatusLocale(nav) ? nav : 'en';
}

export interface PublicCtx {
  t: Translate;
  f: Formatters;
  locale: StatusLocale;
  slug: string;
  names: Map<string, string>;
  /** Link to this page with other query parameters (keeps ?lang= and ?audience=). */
  link: (params?: Record<string, string | number | undefined>) => string;
}

const Ctx = createContext<PublicCtx | null>(null);
export const PublicProvider = Ctx.Provider;

export function usePublic(): PublicCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('usePublic outside the public status page');
  return v;
}

const NO_STRINGS: Record<string, string> = {};

export function usePublicCtx(
  slug: string,
  locale: StatusLocale,
  overrides: Record<string, string> | undefined,
  names: Map<string, string>,
  search: URLSearchParams,
): PublicCtx {
  const lang = search.get('lang') ?? '';
  const audience = search.get('audience') ?? '';
  const strings = overrides ?? NO_STRINGS;
  return useMemo(
    () => ({
      t: statusTranslator(locale, strings),
      f: makeFormatters(intlLocale(locale)),
      locale,
      slug,
      names,
      link: (params = {}) => {
        const q = new URLSearchParams();
        if (lang) q.set('lang', lang);
        if (audience) q.set('audience', audience);
        for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
        const s = q.toString();
        return `/status/${slug}${s ? `?${s}` : ''}`;
      },
    }),
    [slug, locale, strings, names, lang, audience],
  );
}

// ------------------------------------------------------------------ theme

const THEME_CSS = `
.sp-scope {
  --sp-dot: var(--color-zinc-50);
  --sp-link: color-mix(in oklab, var(--sp-brand) 62%, var(--color-zinc-50));
}
.sp-scope .sp-link { color: var(--sp-link); }
.sp-scope .sp-link:hover { text-decoration: underline; text-underline-offset: 2px; }
`;

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Black or white text, whichever reads better on the brand colour. */
export function readableOn(hex: string): string {
  let h = hex.slice(1);
  if (h.length === 3) h = h.replace(/./g, (c) => c + c);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const lum = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  return lum > 0.45 ? '#09090b' : '#ffffff';
}

/**
 * Wraps the page in its theme: light/dark/auto palette, brand colour and the owner's custom CSS.
 * `preview` renders a compact frame for the editor, without the custom CSS (it would leak into the app).
 */
export function ThemeScope({ theme, glow, preview, children }: { theme?: StatusPageTheme; glow?: string; preview?: boolean; children: ReactNode }) {
  const brand = theme?.brandColor && HEX_RE.test(theme.brandColor) ? theme.brandColor : null;
  const style = {
    '--sp-brand': brand ?? 'var(--color-accent-500)',
    '--sp-on-brand': brand ? readableOn(brand) : '#ffffff',
  } as CSSProperties;
  return (
    <div
      data-sp-theme={theme?.mode ?? 'light'}
      className={clsx('sp-scope relative overflow-hidden bg-zinc-950 text-zinc-300', preview ? 'rounded-lg ring-1 ring-zinc-800' : 'min-h-screen')}
      style={style}
    >
      <style>{THEME_CSS}</style>
      {theme?.customCss && !preview ? <style>{theme.customCss}</style> : null}
      {brand && <div className="absolute inset-x-0 top-0 z-10 h-1 bg-(--sp-brand)" />}
      <div
        className={`pointer-events-none absolute top-[-14rem] left-1/2 h-[26rem] w-[56rem] max-w-[140vw] -translate-x-1/2 rounded-full opacity-[0.13] blur-3xl ${glow ?? 'bg-(--sp-brand)'}`}
      />
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.035]"
        style={{ backgroundImage: 'radial-gradient(var(--sp-dot) 1px, transparent 1px)', backgroundSize: '22px 22px' }}
      />
      <div className={clsx('relative mx-auto flex max-w-3xl flex-col', preview ? 'px-5 py-6' : 'min-h-screen px-4 py-10 sm:px-6 sm:py-14')}>{children}</div>
    </div>
  );
}

/** Points the tab's favicon at the page's own icon while the page is open. */
export function useFavicon(url: string | undefined) {
  useEffect(() => {
    if (!url) return;
    const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')];
    const previous = links.map((l) => [l, l.href] as const);
    let added: HTMLLinkElement | null = null;
    if (links.length) for (const l of links) l.href = url;
    else {
      added = document.createElement('link');
      added.rel = 'icon';
      added.href = url;
      document.head.appendChild(added);
    }
    return () => {
      for (const [l, href] of previous) l.href = href;
      added?.remove();
    };
  }, [url]);
}

/** Keep the dialog in the page's palette rather than the workspace's <body> portal. */
export function PageDialog({ open, onClose, title, children, labelledBy }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; labelledBy: string }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center p-0 sm:items-center sm:p-6" role="presentation">
      <div className="animate-fade-in absolute inset-0 bg-black/50 backdrop-blur-[2px]" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        className="animate-pop-in relative flex max-h-[92vh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-zinc-800 bg-zinc-900 shadow-2xl shadow-black/40 sm:rounded-2xl"
      >
        <div className="flex items-start justify-between gap-4 border-b border-zinc-800 px-5 py-4">
          <h2 id={labelledBy} className="text-base font-semibold text-zinc-50">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="focus-ring -m-1 grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
          >
            <svg viewBox="0 0 16 16" className="size-4" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        <div className="overflow-y-auto px-5 py-5">{children}</div>
      </div>
    </div>
  );
}
