import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Bell, Eye, ImageOff, Languages, Monitor, Moon, Palette, Search, Sun, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { STATUS_LOCALES, STATUS_STRING_KEYS, statusTranslator, type PublicComponent, type StatusLocale, type StatusPageTheme } from '@shared/statuspages';
import { SectionCard } from '../../../components/data';
import { Field, Input, SegmentedControl, Select, Textarea, Toggle } from '../../../components/form';
import { Badge, Button } from '../../../components/ui';
import { spApi } from '../api';
import { ComponentList, OVERALL } from '../public/parts';
import { brandButtonCls } from '../public/Subscribe';
import { PublicProvider, ThemeScope, usePublicCtx } from '../public/shared';
import type { DraftTheme, TabProps } from './draft';

const HEX_RE = /^#[0-9a-f]{6}$/i;
const SWATCHES = ['#2563eb', '#7c3aed', '#db2777', '#dc2626', '#ea580c', '#16a34a', '#0d9488', '#0f172a'];
const NO_SEARCH = new URLSearchParams();

function ImagePreview({ url, error, square }: { url: string; error?: string; square?: boolean }) {
  const [failed, setFailed] = useState<string | null>(null);
  const show = url.trim() && !error;
  return (
    <div
      className={clsx(
        'flex shrink-0 items-center justify-center overflow-hidden rounded-md border border-dashed border-zinc-800 bg-zinc-950/60 p-0.5',
        square ? 'size-8' : 'h-8 w-28',
      )}
    >
      {show && failed !== url ? (
        <img src={url} alt="" className="max-h-full max-w-full object-contain" onError={() => setFailed(url)} />
      ) : (
        <ImageOff className="size-3.5 text-zinc-600" aria-hidden />
      )}
    </div>
  );
}

/** A small version of the public page in the draft's theme, language and options. */
function ThemePreview({ props }: { props: TabProps }) {
  const { draft, page } = props;
  const status = useQuery({ queryKey: ['public-status', page?.slug ?? '', ''], queryFn: () => spApi.status(page!.slug), enabled: Boolean(page) });
  const [mode, setMode] = useState<'light' | 'dark' | null>(null);
  const saved = useMemo(() => new Map((status.data?.components ?? []).map((c) => [c.id, c])), [status.data]);
  const components: PublicComponent[] = draft.components.slice(0, 4).map((c, i) => {
    const s = c.id ? saved.get(c.id) : undefined;
    return {
      id: c.id ?? c.key,
      name: c.name.trim() || `Component ${i + 1}`,
      description: c.description,
      group: c.group,
      status: s?.status ?? 'operational',
      uptime: s?.uptime ?? null,
      internal: c.internal,
      external: c.external ? { url: c.external.url, name: s?.external?.name ?? null, checkedAt: null } : null,
      hasMetrics: false,
      days: s?.days ?? [],
    };
  });
  const names = useMemo(() => new Map<string, string>(), []);
  const ctx = usePublicCtx(page?.slug ?? (draft.slug || 'preview'), draft.locale, draft.strings, names, NO_SEARCH);
  const theme: StatusPageTheme = {
    ...draft.theme,
    brandColor: HEX_RE.test(draft.theme.brandColor.trim()) ? draft.theme.brandColor.trim() : undefined,
    logoUrl: /^https?:\/\//i.test(draft.theme.logoUrl.trim()) ? draft.theme.logoUrl.trim() : undefined,
    mode: mode ?? draft.theme.mode,
  };
  const overallState = status.data?.overall ?? 'operational';
  const overall = OVERALL[overallState];
  const OverallIcon = overall.icon;
  const s = draft.subscriptions;
  return (
    <div className="flex flex-col gap-2">
      {draft.theme.mode === 'auto' && (
        <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
          <span>Auto follows each visitor's system setting. Preview as:</span>
          <SegmentedControl
            size="sm"
            value={mode ?? 'light'}
            onChange={(v) => setMode(v)}
            options={[
              { value: 'dark', label: 'Dark' },
              { value: 'light', label: 'Light' },
            ]}
          />
        </div>
      )}
      <PublicProvider value={ctx}>
        <ThemeScope theme={draft.theme.mode === 'auto' ? { ...theme, mode: mode ?? 'light' } : theme} preview>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              {theme.logoUrl && <img src={theme.logoUrl} alt="" className="mb-3 h-7 max-w-[160px] object-contain object-left" />}
              <div className="truncate text-lg font-semibold tracking-tight text-zinc-50">{draft.title || 'Status page'}</div>
              {draft.description && <p className="mt-1 line-clamp-2 text-xs text-zinc-400">{draft.description}</p>}
            </div>
            {(s.email || s.sms || s.webhook || s.slack || s.rss) && (
              <span className={clsx(brandButtonCls, 'pointer-events-none shrink-0 scale-90')}>
                <Bell className="size-4" />
                {ctx.t('subscribe.button')}
              </span>
            )}
          </div>
          <div className={clsx('mt-5 flex items-center gap-3 rounded-xl border px-4 py-3.5', overall.card)}>
            <div className={clsx('grid size-9 shrink-0 place-items-center rounded-full ring-1', overall.icon_)}>
              <OverallIcon className="size-4.5" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-zinc-50">{ctx.t(`overall.${overallState}`)}</div>
              {draft.options.showUptime && status.data?.uptime != null && (
                <div className="text-xs text-zinc-400">{ctx.t('uptime.overall', { value: ctx.f.pct(status.data.uptime) })}</div>
              )}
            </div>
          </div>
          {components.length > 0 && (
            <div className="pointer-events-none mt-4 text-left">
              <ComponentList components={components} showUptime={draft.options.showUptime} showResponseTime={false} />
            </div>
          )}
          <p className="mt-4 text-center text-[11px] text-zinc-500">
            <span className="sp-link">{ctx.t('history.link')}</span>
            {!draft.theme.hideBranding && <span> · Powered by Opsvorn</span>}
          </p>
        </ThemeScope>
      </PublicProvider>
      <p className="text-[11px] text-zinc-600">
        {page ? 'Statuses come from the saved page; ' : ''}custom CSS is applied on the public page only{draft.components.length > 4 ? '; showing the first 4 components' : ''}.
      </p>
    </div>
  );
}

function StringOverrides({ props }: { props: TabProps }) {
  const { draft, setDraft } = props;
  const [q, setQ] = useState('');
  const [onlySet, setOnlySet] = useState(false);
  const t = useMemo(() => statusTranslator(draft.locale), [draft.locale]);
  const setCount = Object.values(draft.strings).filter((v) => v.trim()).length;
  const keys = STATUS_STRING_KEYS.filter((k) => {
    if (onlySet && !draft.strings[k]?.trim()) return false;
    if (!q.trim()) return true;
    const needle = q.trim().toLowerCase();
    return k.toLowerCase().includes(needle) || t(k).toLowerCase().includes(needle) || (draft.strings[k] ?? '').toLowerCase().includes(needle);
  });
  const set = (k: string, v: string) => setDraft((d) => ({ ...d, strings: { ...d.strings, [k]: v } }));
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-48 flex-1">
          <Input inputSize="sm" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search text on the page…" leading={<Search className="size-3.5 text-zinc-500" />} />
        </div>
        <Toggle size="sm" checked={onlySet} onChange={setOnlySet} label={`Only changed (${setCount})`} />
        {setCount > 0 && (
          <Button size="xs" variant="ghost" onClick={() => setDraft((d) => ({ ...d, strings: {} }))}>
            Reset all
          </Button>
        )}
      </div>
      <div className="max-h-[420px] overflow-y-auto rounded-lg border border-zinc-800">
        {keys.length ? (
          <ul className="divide-y divide-zinc-800/70">
            {keys.map((k) => {
              const value = draft.strings[k] ?? '';
              return (
                <li key={k} className="grid grid-cols-1 items-center gap-1.5 px-3 py-2 md:grid-cols-[200px_minmax(0,1fr)]">
                  <code className={clsx('truncate text-[11px]', value.trim() ? 'text-accent-300' : 'text-zinc-500')} title={k}>
                    {k}
                  </code>
                  <Input
                    inputSize="sm"
                    value={value}
                    maxLength={500}
                    aria-label={`Text for ${k}`}
                    placeholder={t(k)}
                    onChange={(e) => set(k, e.target.value)}
                    trailing={
                      value ? (
                        <button type="button" className="text-zinc-500 hover:text-zinc-300" aria-label={`Reset ${k}`} onClick={() => set(k, '')}>
                          <X className="size-3" />
                        </button>
                      ) : undefined
                    }
                  />
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="px-3 py-6 text-center text-xs text-zinc-500">No text matches “{q}”.</p>
        )}
      </div>
      <p className="text-[11px] text-zinc-500">
        Placeholders show the built-in {STATUS_LOCALES[draft.locale]} text. Keep <code className="text-zinc-400">{'{placeholders}'}</code> such as{' '}
        <code className="text-zinc-400">{'{days}'}</code> in your version. Overrides only apply when the page is shown in its default language.
      </p>
    </div>
  );
}

export function AppearanceTab(props: TabProps) {
  const { draft, setDraft, update, errors, showErrors, isAdmin } = props;
  const theme = draft.theme;
  const setTheme = (p: Partial<DraftTheme>) => setDraft((d) => ({ ...d, theme: { ...d.theme, ...p } }));
  const setOption = (p: Partial<typeof draft.options>) => setDraft((d) => ({ ...d, options: { ...d.options, ...p } }));
  const err = (k: keyof typeof errors.theme) => (showErrors || theme[k] ? errors.theme[k] : undefined);
  const brandValid = HEX_RE.test(theme.brandColor.trim());

  return (
    <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_420px]">
      <fieldset disabled={!isAdmin} className="flex min-w-0 flex-col gap-5">
        <SectionCard title="Brand" icon={<Palette />}>
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field label="Logo URL" htmlFor="sp-logo" error={err('logoUrl')} hint="Shown above the title. A wide PNG or SVG about 36px tall works best.">
                <div className="flex items-center gap-2">
                  <Input id="sp-logo" value={theme.logoUrl} placeholder="https://example.com/logo.svg" onChange={(e) => setTheme({ logoUrl: e.target.value })} />
                  <ImagePreview url={theme.logoUrl} error={errors.theme.logoUrl} />
                </div>
              </Field>
              <Field label="Favicon URL" htmlFor="sp-favicon" error={err('faviconUrl')} hint="The browser tab icon on the public page.">
                <div className="flex items-center gap-2">
                  <Input id="sp-favicon" value={theme.faviconUrl} placeholder="https://example.com/favicon.png" onChange={(e) => setTheme({ faviconUrl: e.target.value })} />
                  <ImagePreview url={theme.faviconUrl} error={errors.theme.faviconUrl} square />
                </div>
              </Field>
            </div>
            <Field label="Brand color" htmlFor="sp-brand" error={err('brandColor')} hint="Used for buttons, links and the accent line at the top. Leave empty for Opsvorn's burnt orange.">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="color"
                  aria-label="Pick brand color"
                  value={brandValid ? theme.brandColor.trim() : '#c43d1b'}
                  onChange={(e) => setTheme({ brandColor: e.target.value })}
                  className="h-8 w-10 cursor-pointer rounded-md border border-zinc-800 bg-zinc-950/60 p-1"
                />
                <div className="w-28">
                  <Input id="sp-brand" mono value={theme.brandColor} placeholder="#2563eb" maxLength={7} onChange={(e) => setTheme({ brandColor: e.target.value })} />
                </div>
                <div className="flex items-center gap-1">
                  {SWATCHES.map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-label={`Use ${c}`}
                      onClick={() => setTheme({ brandColor: c })}
                      className={clsx('size-5 rounded-full ring-offset-2 ring-offset-zinc-900 transition-transform hover:scale-110', theme.brandColor.toLowerCase() === c && 'ring-2 ring-zinc-300')}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
                {theme.brandColor && (
                  <Button size="xs" variant="ghost" onClick={() => setTheme({ brandColor: '' })}>
                    Clear
                  </Button>
                )}
              </div>
            </Field>
            <Field label="Color scheme">
              <SegmentedControl
                value={theme.mode}
                onChange={(mode) => setTheme({ mode })}
                options={[
                  { value: 'dark', label: 'Dark', icon: <Moon className="size-3.5" /> },
                  { value: 'light', label: 'Light', icon: <Sun className="size-3.5" /> },
                  { value: 'auto', label: 'Match visitor', icon: <Monitor className="size-3.5" /> },
                ]}
              />
            </Field>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field label="Homepage URL" htmlFor="sp-home" error={err('homepageUrl')} hint="The logo and a footer link point here.">
                <Input id="sp-home" value={theme.homepageUrl} placeholder="https://example.com" onChange={(e) => setTheme({ homepageUrl: e.target.value })} />
              </Field>
              <Field label="Support link" htmlFor="sp-support" error={err('supportUrl')} hint="A help center URL or mailto: address, shown in the footer.">
                <Input id="sp-support" value={theme.supportUrl} placeholder="mailto:support@example.com" onChange={(e) => setTheme({ supportUrl: e.target.value })} />
              </Field>
            </div>
            <Toggle checked={theme.hideBranding} onChange={(v) => setTheme({ hideBranding: v })} label="Hide “Powered by Opsvorn”" description="Removes the Opsvorn link from the footer." />
          </div>
        </SectionCard>

        <SectionCard title="Display" icon={<Eye />}>
          <div className="flex flex-col gap-4">
            <Toggle
              checked={draft.options.showUptime}
              onChange={(v) => setOption({ showUptime: v })}
              label="Show uptime history"
              description="90 days of daily uptime bars per component, with incidents marked."
            />
            <Toggle
              checked={draft.options.showResponseTime}
              onChange={(v) => setOption({ showResponseTime: v })}
              label="Show response time charts"
              description="Visitors can open a response time chart for components backed by monitors."
            />
            <Toggle
              checked={draft.options.autoMaintenance}
              onChange={(v) => setOption({ autoMaintenance: v })}
              label="Show unannounced maintenance"
              description="Maintenance windows that cover a component's monitors appear even when they were not announced on this page."
            />
          </div>
        </SectionCard>

        <SectionCard
          title="Language and text"
          icon={<Languages />}
          actions={Object.values(draft.strings).some((v) => v.trim()) && <Badge tone="accent">{Object.values(draft.strings).filter((v) => v.trim()).length} changed</Badge>}
        >
          <div className="flex flex-col gap-4">
            <Field
              label="Default language"
              htmlFor="sp-locale"
              hint="Visitors can switch language in the footer; emails, SMS and feeds to subscribers use this language."
            >
              <Select
                id="sp-locale"
                className="max-w-60"
                value={draft.locale}
                onChange={(e) => update({ locale: e.target.value as StatusLocale })}
                options={Object.entries(STATUS_LOCALES).map(([value, label]) => ({ value, label }))}
              />
            </Field>
            <StringOverrides props={props} />
          </div>
        </SectionCard>

        <SectionCard title="Custom CSS" description="Loaded on the public page after Opsvorn's styles. Target the .sp-scope wrapper." bodyClassName="p-4">
          <Field error={err('customCss')} hint={`${theme.customCss.length.toLocaleString()} / 20,000 characters`}>
            <Textarea
              mono
              rows={8}
              value={theme.customCss}
              spellCheck={false}
              placeholder={'.sp-scope h1 {\n  letter-spacing: -0.02em;\n}'}
              onChange={(e) => setTheme({ customCss: e.target.value })}
            />
          </Field>
        </SectionCard>
      </fieldset>

      <div className="flex min-w-0 flex-col gap-3 xl:sticky xl:top-4">
        <SectionCard title="Preview" description="Updates as you edit" bodyClassName="p-3">
          <ThemePreview props={props} />
        </SectionCard>
      </div>
    </div>
  );
}
