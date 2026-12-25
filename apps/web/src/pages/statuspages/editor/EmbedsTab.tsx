import { clsx } from 'clsx';
import { AppWindow, Award, Braces, ExternalLink, Frame, Lock, MessageSquareWarning, Rss } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { CodeBlock, CopyButton, SectionCard } from '../../../components/data';
import { Field, Input, NumberInput, SegmentedControl, Select, Toggle } from '../../../components/form';
import type { AdminPageDetail } from '../api';

type Base = 'domain' | 'opsvorn';

interface Endpoints {
  origin: string;
  widget: string;
  embed: string;
  badge: string;
  api: (resource: string) => string;
  feed: (kind: 'rss' | 'atom') => string;
}

function endpoints(page: AdminPageDetail, base: Base): Endpoints {
  const opsvornPage = page.path;
  const opsvorn = opsvornPage.replace(/\/status\/[^/]+$/, '');
  if (base === 'domain' && page.domainStatus === 'verified' && page.customDomain) {
    const origin = page.url.replace(/\/$/, '');
    return {
      origin,
      widget: `${origin}/widget.js`,
      embed: `${origin}/embed`,
      badge: `${origin}/badge.svg`,
      api: (r) => `${origin}/api/v2/${r}.json`,
      feed: (k) => `${origin}/history.${k}`,
    };
  }
  return {
    origin: opsvorn,
    widget: `${opsvorn}/status-widget/${page.slug}.js`,
    embed: `${opsvorn}/status-embed/${page.slug}`,
    badge: `${opsvornPage}/badge.svg`,
    api: (r) => `${opsvornPage}/api/v2/${r}.json`,
    feed: (k) => `${opsvornPage}/history.${k}`,
  };
}

/** Live previews load from this Opsvorn server, which serves the page even while a custom domain is not reachable from here. */
const previewEndpoints = (page: AdminPageDetail) => ({ embed: `/status-embed/${page.slug}`, badge: `/status/${page.slug}/badge.svg` });

/** Snippets break at spaces where they can, unlike the shared CodeBlock's break-all. */
const SNIPPET = '[&_pre]:[overflow-wrap:anywhere] [&_pre]:[word-break:normal]';

const withQuery = (url: string, q: Record<string, string | undefined>) => {
  const params = new URLSearchParams(Object.entries(q).filter((e): e is [string, string] => Boolean(e[1])));
  const s = params.toString();
  return s ? `${url}?${s}` : url;
};

const API_RESOURCES: Array<{ resource: string; what: string }> = [
  { resource: 'summary', what: 'Everything: status, components, open incidents, upcoming maintenance' },
  { resource: 'status', what: 'The overall indicator only' },
  { resource: 'components', what: 'Components and their status' },
  { resource: 'incidents', what: 'The 50 most recent incidents' },
  { resource: 'incidents/unresolved', what: 'Open incidents' },
  { resource: 'scheduled-maintenances', what: 'Upcoming, running and recent maintenance' },
  { resource: 'scheduled-maintenances/upcoming', what: 'Maintenance that has not started' },
  { resource: 'scheduled-maintenances/active', what: 'Maintenance running now' },
];

function Widget({ e, page, usable }: { e: Endpoints; page: AdminPageDetail; usable: boolean }) {
  const [position, setPosition] = useState('bottom-right');
  const [theme, setTheme] = useState('auto');
  const [always, setAlways] = useState(false);
  const [poll, setPoll] = useState<number | null>(60);
  const attrs = [
    position !== 'bottom-right' && `data-position="${position}"`,
    theme !== 'auto' && `data-theme="${theme}"`,
    always && 'data-always="true"',
    poll && poll !== 60 && `data-interval="${poll}"`,
  ].filter(Boolean);
  const code = `<script src="${e.widget}" async${attrs.length ? ` ${attrs.join(' ')}` : ''}></script>`;
  return (
    <SectionCard
      title="Status widget"
      icon={<MessageSquareWarning />}
      description="A small notice that appears on your site or app while there is an incident or maintenance, and hides itself otherwise."
    >
      <div className="space-y-4">
        {!usable && (
          <Notice>
            The widget only works on published pages with public access; it answers 404 for {page.published ? 'this page' : 'unpublished pages'}.
          </Notice>
        )}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Corner">
            <Select
              value={position}
              onChange={(ev) => setPosition(ev.target.value)}
              options={[
                { value: 'bottom-right', label: 'Bottom right' },
                { value: 'bottom-left', label: 'Bottom left' },
                { value: 'top-right', label: 'Top right' },
                { value: 'top-left', label: 'Top left' },
              ]}
            />
          </Field>
          <Field label="Theme">
            <SegmentedControl
              value={theme}
              onChange={setTheme}
              options={[
                { value: 'auto', label: 'Auto' },
                { value: 'light', label: 'Light' },
                { value: 'dark', label: 'Dark' },
              ]}
            />
          </Field>
          <Field label="Check every" hint="At least 30 seconds.">
            <NumberInput value={poll} onChange={setPoll} min={30} max={3600} step={30} suffix="sec" />
          </Field>
          <div className="flex items-end pb-1">
            <Toggle checked={always} onChange={setAlways} label="Show when all is well" description="Shows a small 'All systems operational' pill." />
          </div>
        </div>
        <CodeBlock code={code} label="Paste before </body>" wrap className={SNIPPET} />
        <p className="text-xs text-zinc-500">Visitors can dismiss it; it comes back when something new happens.</p>
      </div>
    </SectionCard>
  );
}

function Embed({ e, page }: { e: Endpoints; page: AdminPageDetail }) {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [compact, setCompact] = useState(false);
  const query = { theme: theme === 'dark' ? 'dark' : undefined, compact: compact ? '1' : undefined };
  const src = withQuery(e.embed, query);
  const previewSrc = withQuery(previewEndpoints(page).embed, query);
  const height = compact ? 50 : 360;
  const code = `<iframe src="${src}" title="System status" width="100%" height="${height}" style="border:0" loading="lazy"></iframe>`;
  return (
    <SectionCard title="Embedded status" icon={<Frame />} description="Your components and their status, in an iframe for a help center or docs site.">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-4">
          <SegmentedControl
            size="sm"
            value={theme}
            onChange={(v) => setTheme(v as 'light' | 'dark')}
            options={[
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' },
            ]}
          />
          <Toggle checked={compact} onChange={setCompact} label="Compact" description="One line with the overall status" size="sm" />
        </div>
        <div className={clsx('overflow-hidden rounded-lg ring-1 ring-zinc-800', theme === 'dark' ? 'bg-zinc-950' : 'bg-white')}>
          <iframe key={previewSrc} src={previewSrc} title="Embed preview" className="block w-full border-0" style={{ height }} />
        </div>
        <CodeBlock code={code} wrap className={SNIPPET} />
      </div>
    </SectionCard>
  );
}

function Badges({ e, page }: { e: Endpoints; page: AdminPageDetail }) {
  const [component, setComponent] = useState('');
  const [style, setStyle] = useState<'status' | 'uptime'>('status');
  const [days, setDays] = useState('30');
  const [label, setLabel] = useState('');
  const [format, setFormat] = useState('markdown');
  const name = page.components.find((c) => c.id === component)?.name;
  const query = {
    component: name,
    style: style === 'uptime' ? 'uptime' : undefined,
    days: style === 'uptime' && days !== '30' ? days : undefined,
    label: label.trim() || undefined,
  };
  const url = withQuery(e.badge, query);
  const previewUrl = withQuery(previewEndpoints(page).badge, query);
  const alt = style === 'uptime' ? `${name ?? page.title} uptime` : `${name ?? page.title} status`;
  const code = format === 'markdown' ? `[![${alt}](${url})](${page.url})` : format === 'html' ? `<a href="${page.url}"><img src="${url}" alt="${alt}"></a>` : url;
  return (
    <SectionCard title="Badges" icon={<Award />} description="SVG badges for READMEs, wikis and dashboards. They follow the page's access rules.">
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Shows">
            <SegmentedControl
              value={style}
              onChange={(v) => setStyle(v as 'status' | 'uptime')}
              options={[
                { value: 'status', label: 'Status' },
                { value: 'uptime', label: 'Uptime' },
              ]}
            />
          </Field>
          <Field label="Component">
            <Select
              value={component}
              onChange={(ev) => setComponent(ev.target.value)}
              placeholder="Whole page"
              options={page.components.map((c) => ({ value: c.id, label: c.name }))}
            />
          </Field>
          {style === 'uptime' && (
            <Field label="Over the last">
              <Select
                value={days}
                onChange={(ev) => setDays(ev.target.value)}
                options={[
                  { value: '7', label: '7 days' },
                  { value: '30', label: '30 days' },
                  { value: '90', label: '90 days' },
                ]}
              />
            </Field>
          )}
          <Field label="Label" hint="Text on the left side.">
            <Input value={label} onChange={(ev) => setLabel(ev.target.value)} maxLength={40} placeholder={style === 'uptime' ? `uptime ${days}d` : (name ?? page.title)} />
          </Field>
        </div>
        <div className="flex min-h-14 items-center justify-center rounded-lg border border-dashed border-zinc-800 bg-zinc-950/60 p-4">
          <img src={previewUrl} alt={alt} className="h-5" />
        </div>
        <div className="space-y-2">
          <SegmentedControl
            size="sm"
            value={format}
            onChange={setFormat}
            options={[
              { value: 'markdown', label: 'Markdown' },
              { value: 'html', label: 'HTML' },
              { value: 'url', label: 'URL' },
            ]}
          />
          <CodeBlock code={code} wrap className={SNIPPET} />
        </div>
      </div>
    </SectionCard>
  );
}

function Api({ e, page }: { e: Endpoints; page: AdminPageDetail }) {
  const rss = page.subscriptions.rss !== false;
  const curl = `curl -s ${e.api('summary')} | jq '.status'`;
  return (
    <SectionCard
      title="JSON API and feeds"
      icon={<Braces />}
      description="Compatible with Atlassian Statuspage's /api/v2, so tools that already read Statuspage pages work unchanged."
      bodyClassName=""
    >
      <ul className="divide-y divide-zinc-800/70">
        {API_RESOURCES.map((r) => {
          const url = e.api(r.resource);
          return (
            <li key={r.resource} className="flex items-center gap-3 px-4 py-2">
              <span className="w-12 shrink-0 font-mono text-[10px] font-semibold text-emerald-300">GET</span>
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-xs text-zinc-200" title={url}>
                  …/api/v2/{r.resource}.json
                </div>
                <div className="truncate text-[11px] text-zinc-500">{r.what}</div>
              </div>
              <CopyButton text={url} size="xs" />
              <a href={url} target="_blank" rel="noreferrer" className="text-zinc-500 hover:text-zinc-300" aria-label={`Open ${r.resource}`}>
                <ExternalLink className="size-3.5" />
              </a>
            </li>
          );
        })}
        {(['rss', 'atom'] as const).map((k) => {
          const url = e.feed(k);
          return (
            <li key={k} className={clsx('flex items-center gap-3 px-4 py-2', !rss && 'opacity-50')}>
              <span className="w-12 shrink-0">
                <Rss className="size-3.5 text-orange-300" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-xs text-zinc-200" title={url}>
                  …/history.{k}
                </div>
                <div className="truncate text-[11px] text-zinc-500">
                  {rss ? `${k === 'rss' ? 'RSS 2.0' : 'Atom'} feed of incidents and maintenance` : 'Feeds are turned off under Subscribers'}
                </div>
              </div>
              {rss && (
                <>
                  <CopyButton text={url} size="xs" />
                  <a href={url} target="_blank" rel="noreferrer" className="text-zinc-500 hover:text-zinc-300" aria-label={`Open ${k} feed`}>
                    <ExternalLink className="size-3.5" />
                  </a>
                </>
              )}
            </li>
          );
        })}
      </ul>
      <div className="border-t border-zinc-800/70 p-4">
        <CodeBlock code={curl} label="Try it" wrap className={SNIPPET} />
      </div>
    </SectionCard>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
      <Lock className="mt-0.5 size-3.5 shrink-0" />
      <span>{children}</span>
    </div>
  );
}

export function EmbedsTab({ page }: { page: AdminPageDetail }) {
  const verified = page.domainStatus === 'verified' && Boolean(page.customDomain);
  const [base, setBase] = useState<Base>(verified ? 'domain' : 'opsvorn');
  const e = useMemo(() => endpoints(page, base), [page, base]);
  const isPublic = page.access === 'public';
  const usable = isPublic && page.published;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        {verified ? (
          <>
            <span className="text-xs text-zinc-500">Snippets use</span>
            <SegmentedControl
              size="sm"
              value={base}
              onChange={(v) => setBase(v as Base)}
              options={[
                { value: 'domain', label: page.customDomain! },
                { value: 'opsvorn', label: 'Opsvorn address' },
              ]}
            />
          </>
        ) : (
          <span className="flex items-center gap-1.5 text-xs text-zinc-500">
            <AppWindow className="size-3.5" />
            Snippets use {e.origin}. Verify a custom domain under Access to serve them from your own domain.
          </span>
        )}
      </div>
      {!isPublic && (
        <Notice>
          This page isn't public. Badges, the API, feeds and the embed only answer to visitors who pass its access check
          {page.access === 'password' ? ' (unlocked with the password in that browser)' : page.access === 'ip' ? ' (from an allowed IP address)' : ' (signed in to Opsvorn)'}, and the
          widget is unavailable.
        </Notice>
      )}
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
        <div className="space-y-5">
          <Widget e={e} page={page} usable={usable} />
          <Badges e={e} page={page} />
        </div>
        <div className="space-y-5">
          <Embed e={e} page={page} />
          <Api e={e} page={page} />
        </div>
      </div>
    </div>
  );
}
