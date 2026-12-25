// RUM applications: the list of instrumented web apps, the setup guide (snippet with the client
// token, framework notes, live verification) and app settings (origins, sampling, token rotation).
import { type RumApp, type RumAppInput, type RumAppsResponse, rumSnippet } from '@shared/rum';
import { clsx } from 'clsx';
import {
  AppWindow,
  ArrowRight,
  CircleCheck,
  Ellipsis,
  Gauge,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  UsersRound,
} from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { CodeBlock, CopyField, DescriptionList, EmptyState, QueryState, RelativeTime } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, SegmentedControl, Textarea } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, ExternalA, IconButton, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatCompact, formatDateTime, relativeTime, countOf } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { rumApi, useRumApps } from './api';
import { RumHeader } from './common';

const LIVE_MS = 15 * 60_000;

export default function RumAppsPage() {
  useDocumentTitle('RUM applications');
  const apps = useRumApps();
  const canWrite = useCan('responder');
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState<RumApp | null>(null);
  const creating = params.get('new') === '1';
  const list = apps.data?.apps ?? [];
  const selected = list.find((a) => a.id === params.get('id')) ?? list[0];

  const update = (changes: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(changes)) {
          if (v) p.set(k, v);
          else p.delete(k);
        }
        return p;
      },
      { replace: true },
    );

  return (
    <div>
      <RumHeader
        tab="apps"
        actions={
          canWrite && list.length > 0 ? (
            <Button variant="primary" size="sm" icon={<Plus />} onClick={() => update({ new: '1' })}>
              New application
            </Button>
          ) : null
        }
      />
      <QueryState query={apps}>
        {(data) =>
          data.apps.length === 0 ? (
            <Card>
              <EmptyState
                icon={<AppWindow />}
                title="Add your first web application"
                description="Opsvorn gives each application a public client token. Paste a small script into its pages to collect Core Web Vitals, page loads, JavaScript errors, API calls and user sessions, linked to backend traces and logs."
                action={
                  canWrite ? (
                    <Button variant="primary" icon={<Plus />} onClick={() => update({ new: '1' })}>
                      Add an application
                    </Button>
                  ) : (
                    <p className="text-xs text-zinc-500">Ask a responder or admin to add an application.</p>
                  )
                }
              />
            </Card>
          ) : (
            <div className="grid gap-4 lg:grid-cols-[17rem_minmax(0,1fr)]">
              <nav className="flex flex-col gap-2" aria-label="Applications">
                {data.apps.map((app) => (
                  <AppCard key={app.id} app={app} selected={app.id === selected?.id} onSelect={() => update({ id: app.id })} />
                ))}
              </nav>
              {selected && <AppSetup key={selected.id} app={selected} data={data} onEdit={() => setEditing(selected)} onDeleted={() => update({ id: null })} />}
            </div>
          )
        }
      </QueryState>
      <AppFormModal
        open={creating || editing !== null}
        app={editing}
        onClose={() => {
          setEditing(null);
          if (creating) update({ new: null });
        }}
        onSaved={(app) => {
          setEditing(null);
          update({ new: null, id: app.id });
        }}
      />
    </div>
  );
}

// ------------------------------------------------------------------------------------- list

function isLive(app: RumApp) {
  return app.lastEventAt !== null && Date.now() - Date.parse(app.lastEventAt) < LIVE_MS;
}

function PulseDot({ className }: { className: string }) {
  return (
    <span className="relative flex size-1.5">
      <span className={clsx('absolute inline-flex size-full animate-ping rounded-full opacity-60', className)} />
      <span className={clsx('relative inline-flex size-1.5 rounded-full', className)} />
    </span>
  );
}

/** "Waiting for first event" until the app sends data, then "Receiving data" (or idle). */
export function AppStatus({ app }: { app: RumApp }) {
  if (!app.lastEventAt)
    return (
      <Badge tone="amber" title="No events received yet">
        <PulseDot className="bg-amber-400" />
        Waiting for first event
      </Badge>
    );
  if (isLive(app))
    return (
      <Badge tone="emerald" title={`Last event ${relativeTime(app.lastEventAt)}`}>
        <PulseDot className="bg-emerald-400" />
        Receiving data
      </Badge>
    );
  return (
    <Badge tone="slate" title={`Last event ${formatDateTime(app.lastEventAt)}`}>
      Last event {relativeTime(app.lastEventAt)}
    </Badge>
  );
}

function AppCard({ app, selected, onSelect }: { app: RumApp; selected: boolean; onSelect: () => void }) {
  const live = isLive(app);
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={selected ? 'true' : undefined}
      className={clsx(
        'focus-ring w-full cursor-pointer rounded-xl border p-3 text-left transition-colors',
        selected ? 'border-accent-500/50 bg-accent-500/[0.07]' : 'border-zinc-800/80 bg-zinc-900/40 hover:border-zinc-700 hover:bg-zinc-900/70',
      )}
    >
      <div className="flex items-center gap-2">
        <span
          className={clsx('size-2 shrink-0 rounded-full', !app.lastEventAt ? 'bg-amber-400' : live ? 'bg-emerald-400' : 'bg-zinc-600')}
          title={!app.lastEventAt ? 'Waiting for first event' : live ? 'Receiving data' : 'No recent data'}
        />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-zinc-100">{app.name}</span>
      </div>
      <div className="mt-0.5 truncate pl-4 font-mono text-[11px] text-zinc-500">
        {app.service} · {app.env}
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2 pl-4">
        <MiniStat label="Sessions" value={formatCompact(app.stats.sessions)} />
        <MiniStat label="Views" value={formatCompact(app.stats.views)} />
        <MiniStat label="Errors" value={formatCompact(app.stats.errors)} tone={app.stats.errors > 0 ? 'text-rose-300' : undefined} />
      </div>
    </button>
  );
}

function MiniStat({ label, value, tone }: { label: string; value: ReactNode; tone?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className={clsx('tabular truncate text-[13px] font-semibold', tone ?? 'text-zinc-200')}>{value}</div>
    </div>
  );
}

// ------------------------------------------------------------------------------------- setup

function StepNumber({ n, done }: { n: number; done?: boolean }) {
  return (
    <span
      className={clsx(
        'tabular flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ring-1 ring-inset',
        done ? 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30' : 'bg-zinc-800 text-zinc-300 ring-zinc-700',
      )}
    >
      {done ? '✓' : n}
    </span>
  );
}

function Step({ n, title, description, done, children }: { n: number; title: ReactNode; description?: ReactNode; done?: boolean; children?: ReactNode }) {
  return (
    <li className="group relative flex gap-3 pb-6 last:pb-0">
      <span className="absolute top-7 bottom-1 left-3 w-px bg-zinc-800 group-last:hidden" aria-hidden />
      <StepNumber n={n} done={done} />
      <div className="min-w-0 flex-1 pt-0.5">
        <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
        {description && <div className="mt-1 text-xs leading-relaxed text-zinc-400">{description}</div>}
        {children && <div className="mt-3">{children}</div>}
      </div>
    </li>
  );
}

const C = ({ children }: { children: ReactNode }) => <code className="rounded bg-zinc-800/80 px-1 py-px font-mono text-[11px] text-zinc-200">{children}</code>;

type SnippetTab = 'script' | 'react' | 'vue' | 'next' | 'esm';

const SNIPPET_TABS: Array<{ value: SnippetTab; label: string }> = [
  { value: 'script', label: 'Script tag' },
  { value: 'react', label: 'React' },
  { value: 'vue', label: 'Vue' },
  { value: 'next', label: 'Next.js' },
  { value: 'esm', label: 'ES module' },
];

const q = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

function initOptions(base: string, app: RumApp, indent: string): string {
  const opts: Array<[string, string?]> = [
    [`token: ${q(app.clientToken)}`],
    [`endpoint: ${q(`${base}/rum/v1/events`)}`],
    [`service: ${q(app.service)}`],
    [`env: ${q(app.env)}`],
    [`version: '1.0.0'`, 'your release'],
    [`traceOrigins: [${app.traceOrigins.map(q).join(', ')}]`],
    [`sessionSampleRate: ${app.sessionSampleRate}`],
  ];
  return opts.map(([o, comment]) => `${indent}${o},${comment ? ` // ${comment}` : ''}`).join('\n');
}

const TS_NOTE = `// TypeScript: declare the global once, e.g. in src/opsvorn-rum.d.ts
// declare interface Window { OpsvornRum?: { init(o: object): void; setUser(u: object): void; addError(e: unknown, a?: object): void } }`;

function snippetFor(tab: SnippetTab, data: RumAppsResponse, app: RumApp): { code: string; label: string; note: ReactNode } {
  const base = data.baseUrl.replace(/\/+$/, '');
  switch (tab) {
    case 'script':
      return {
        label: 'index.html: in <head>, before other scripts',
        code: rumSnippet(base, app).replace("version: '1.0.0',", "version: '1.0.0', // your release"),
        note: (
          <>
            Add it to every page, as early as possible so errors during start-up are captured. Single-page apps need nothing else: History API navigations are
            tracked as new views. Set <C>version</C> to your release so errors and vitals can be compared across deploys.
          </>
        ),
      };
    case 'react':
      return {
        label: 'main.tsx',
        code: `// 1. Paste the script-tag snippet into the <head> of index.html.
// 2. React Router navigations are tracked as views automatically.
// 3. Report errors caught by error boundaries (React 19), which never reach window.onerror:
createRoot(document.getElementById('root')!, {
  onCaughtError(error, info) {
    window.OpsvornRum?.addError(error, { componentStack: info.componentStack });
    console.error(error);
  },
}).render(<App />);

// After sign-in:
window.OpsvornRum?.setUser({ id: user.id, name: user.name, email: user.email });

${TS_NOTE}`,
        note: (
          <>
            On React 18, call <C>window.OpsvornRum?.addError(error)</C> from your error boundary&apos;s <C>componentDidCatch</C> instead.
          </>
        ),
      };
    case 'vue':
      return {
        label: 'main.ts',
        code: `// 1. Paste the script-tag snippet into the <head> of index.html.
// 2. Vue Router navigations are tracked as views automatically.
// 3. Vue's errorHandler swallows component errors, so report them:
const app = createApp(App);
app.config.errorHandler = (err, _instance, info) => {
  window.OpsvornRum?.addError(err, { info });
  console.error(err);
};
app.use(router).mount('#app');

${TS_NOTE}`,
        note: (
          <>
            Nuxt: add the script tags with <C>useHead</C> in <C>app.vue</C> (or <C>app.head.script</C> in <C>nuxt.config</C>) and report errors from a{' '}
            <C>vue:error</C> hook.
          </>
        ),
      };
    case 'next':
      return {
        label: 'app/opsvorn-rum.tsx (render <OpsvornRum /> in app/layout.tsx)',
        code: `'use client';
import Script from 'next/script';

export function OpsvornRum() {
  return (
    <Script
      src=${JSON.stringify(`${base}/rum/v1/sdk.js`)}
      strategy="afterInteractive"
      onLoad={() =>
        window.OpsvornRum?.init({
${initOptions(base, app, '          ')}
        })
      }
    />
  );
}

${TS_NOTE}`,
        note: (
          <>
            App Router client navigations are tracked as views. With the Pages Router, render the component in <C>pages/_app.tsx</C>. The explicit{' '}
            <C>endpoint</C> is required because Next.js loads the script itself.
          </>
        ),
      };
    case 'esm':
      return {
        label: 'src/main.ts, before your app renders',
        code: `// Vendor the SDK into your source tree (re-run to upgrade):
//   curl -o src/opsvorn-rum.mjs ${base}/rum/v1/sdk.mjs
import OpsvornRum from './opsvorn-rum.mjs';

OpsvornRum.init({
${initOptions(base, app, '  ')}
});`,
        note: (
          <>
            No npm package needed: the module has no dependencies. Keep <C>endpoint</C> when bundling, since the SDK can no longer infer it from its own URL. In
            a plain <C>&lt;script type=&quot;module&quot;&gt;</C> you can also import <C>{`${base}/rum/v1/sdk.mjs`}</C> directly.
          </>
        ),
      };
  }
}

const USAGE = `// Identify the user after sign-in (and clear it on sign-out)
OpsvornRum.setUser({ id: 'u_123', name: 'Ada Lovelace', email: 'ada@example.com' });
OpsvornRum.clearUser();

// Business events, shown in the session timeline
OpsvornRum.addAction('checkout', { cartValue: 129.9, items: 3 });

// Handled errors
try {
  await pay(order);
} catch (err) {
  OpsvornRum.addError(err, { step: 'payment' });
}

// Context sent with every batch from now on and shown on the session
OpsvornRum.setGlobalContext({ plan: 'pro', experiment: 'new-checkout' });

// Name views yourself: init({ trackViewsManually: true, ... }) then
OpsvornRum.startView('checkout/payment');`;

function AppSetup({ app, data, onEdit, onDeleted }: { app: RumApp; data: RumAppsResponse; onEdit: () => void; onDeleted: () => void }) {
  const canWrite = useCan('responder');
  const canAdmin = useCan('admin');
  const [tab, setTab] = useState<SnippetTab>('script');
  const snippet = snippetFor(tab, data, app);
  const received = app.lastEventAt !== null;
  const rotate = useAction(() => rumApi.rotateToken(app.id), { invalidate: [['rum', 'apps']], success: 'Client token rotated' });
  const remove = useAction(() => rumApi.deleteApp(app.id), { invalidate: [['rum']], success: `${app.name} deleted`, onSuccess: onDeleted });

  const askRotate = async () => {
    const ok = await confirmDialog({
      title: 'Rotate the client token?',
      message: 'Pages still using the current token stop being accepted. Deploy the new snippet right after rotating.',
      confirmLabel: 'Rotate token',
      danger: true,
    });
    if (ok) rotate.mutate();
  };
  const askDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete ${app.name}?`,
      message: 'This deletes the application and all of its sessions, views, errors and resources. Its token stops being accepted.',
      confirmLabel: 'Delete application',
      danger: true,
      typeToConfirm: app.name,
    });
    if (ok) remove.mutate();
  };

  const menu = [
    ...(canWrite ? [{ label: 'Rotate client token', icon: <RefreshCw />, onClick: () => void askRotate() }] : []),
    ...(canAdmin ? (['divider', { label: 'Delete application', icon: <Trash2 />, danger: true, onClick: () => void askDelete() }] as const) : []),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Card>
        <div className="flex flex-wrap items-start gap-3 px-4 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-base font-semibold text-zinc-50">{app.name}</h2>
              <AppStatus app={app} />
            </div>
            <p className="mt-1 text-xs text-zinc-500">
              <span className="font-mono text-zinc-400">{app.service}</span> · {app.env} · {app.sessionSampleRate}% of sessions recorded
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <ButtonLink to={`/rum?app=${encodeURIComponent(app.id)}`} size="sm" icon={<Gauge />}>
              Performance
            </ButtonLink>
            <ButtonLink to={`/rum/sessions?app=${encodeURIComponent(app.id)}`} size="sm" variant="ghost" icon={<UsersRound />}>
              Sessions
            </ButtonLink>
            {canWrite && (
              <Button size="sm" variant="ghost" icon={<Pencil />} onClick={onEdit}>
                Edit
              </Button>
            )}
            {menu.length > 0 && (
              <Menu
                trigger={({ toggle }) => (
                  <IconButton label="More actions" onClick={toggle}>
                    <Ellipsis className="size-4" />
                  </IconButton>
                )}
                items={menu.filter((m, i) => !(m === 'divider' && i === 0))}
              />
            )}
          </div>
        </div>
        <div className="grid grid-cols-2 border-t border-zinc-800/70 sm:grid-cols-4">
          {(
            [
              ['Sessions · 24h', formatCompact(app.stats.sessions)],
              ['Page views · 24h', formatCompact(app.stats.views)],
              ['Errors · 24h', formatCompact(app.stats.errors), app.stats.errors ? 'text-rose-300' : undefined],
              ['Last event', <RelativeTime key="last" value={app.lastEventAt} fallback="Never" />],
            ] as Array<[string, ReactNode, string?]>
          ).map(([label, value, tone], i) => (
            <div key={label} className={clsx('border-zinc-800/70 px-4 py-3', i % 2 === 1 && 'border-l', i > 0 && 'sm:border-l', i < 2 && 'max-sm:border-b')}>
              <div className="text-[11px] font-medium text-zinc-500">{label}</div>
              <div className={clsx('tabular mt-1 text-lg font-semibold tracking-tight', tone ?? 'text-zinc-100')}>{value}</div>
            </div>
          ))}
        </div>
      </Card>

      <Card>
        <div className="border-b border-zinc-800/70 px-4 py-3">
          <h3 className="text-[13px] font-semibold text-zinc-100">Set up</h3>
          <p className="mt-0.5 text-xs text-zinc-500">
            Browser SDK v{data.sdk.version} · {formatBytes(data.sdk.bytes)} minified, no dependencies ·{' '}
            <ExternalA href={data.sdk.url} className="text-accent-300 hover:text-accent-200">
              sdk.js
            </ExternalA>
          </p>
        </div>
        <ol className="p-4">
          <Step n={1} title="Add the SDK to your pages" done={received}>
            <SegmentedControl size="sm" options={SNIPPET_TABS} value={tab} onChange={setTab} className="mb-3 max-w-full overflow-x-auto" />
            <CodeBlock code={snippet.code} label={snippet.label} />
            <p className="mt-2 text-xs leading-relaxed text-zinc-400">{snippet.note}</p>
          </Step>
          <Step
            n={2}
            title="Connect browser requests to backend traces"
            done={app.traceOrigins.length > 0}
            description={
              <>
                Requests to <em>trace origins</em> carry a W3C <C>traceparent</C> header, so a slow or failing API call opens the backend trace and its logs.
                Cross-origin APIs must allow the <C>traceparent</C> and <C>tracestate</C> request headers in CORS.
              </>
            }
          >
            {app.traceOrigins.length ? (
              <div className="flex flex-wrap gap-1.5">
                {app.traceOrigins.map((o) => (
                  <Badge key={o} tone="sky">
                    <span className="font-mono">{o}</span>
                  </Badge>
                ))}
              </div>
            ) : (
              <p className="text-xs text-zinc-500">
                No trace origins yet.{' '}
                {canWrite && (
                  <button type="button" onClick={onEdit} className="cursor-pointer text-accent-300 hover:text-accent-200">
                    Add your API origins
                  </button>
                )}
              </p>
            )}
          </Step>
          <Step n={3} title="Identify users and track custom events (optional)">
            <CodeBlock code={USAGE} />
          </Step>
          <Step n={4} title="Verify" done={received}>
            <VerifyPanel app={app} />
          </Step>
        </ol>
      </Card>

      <Card>
        <div className="border-b border-zinc-800/70 px-4 py-3">
          <h3 className="text-[13px] font-semibold text-zinc-100">Settings</h3>
        </div>
        <div className="p-4">
          <DescriptionList
            items={[
              [
                'Client token',
                <div key="token" className="flex max-w-lg items-center gap-1.5">
                  <CopyField value={app.clientToken} className="min-w-0 flex-1" />
                  {canWrite && (
                    <Button size="sm" variant="ghost" icon={<KeyRound />} loading={rotate.isPending} onClick={() => void askRotate()}>
                      Rotate
                    </Button>
                  )}
                </div>,
              ],
              [
                'Allowed origins',
                app.allowedOrigins.length ? (
                  <OriginList origins={app.allowedOrigins} />
                ) : (
                  <span className="text-zinc-400">Any origin (the token is public; restrict it to your sites in production)</span>
                ),
              ],
              ['Trace origins', app.traceOrigins.length ? <OriginList origins={app.traceOrigins} /> : <span className="text-zinc-500">None</span>],
              ['Session sampling', `${app.sessionSampleRate}% of sessions`],
              ['Created', formatDateTime(app.createdAt)],
              ['Updated', formatDateTime(app.updatedAt)],
            ]}
          />
        </div>
      </Card>
    </div>
  );
}

function OriginList({ origins }: { origins: string[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {origins.map((o) => (
        <span key={o} className="rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[11px] text-zinc-200">
          {o}
        </span>
      ))}
    </div>
  );
}

function VerifyPanel({ app }: { app: RumApp }) {
  if (!app.lastEventAt)
    return (
      <div className="flex items-center gap-3 rounded-lg border border-dashed border-zinc-700 bg-zinc-950/40 px-4 py-3">
        <Spinner className="size-4 text-amber-300" />
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-zinc-100">Waiting for first event…</div>
          <p className="mt-0.5 text-xs text-zinc-500">Open a page that has the snippet. This updates automatically within a few seconds.</p>
        </div>
      </div>
    );
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-4 py-3">
      <CircleCheck className="size-5 shrink-0 text-emerald-300" />
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-zinc-100">Receiving data</div>
        <p className="mt-0.5 text-xs text-zinc-400">
          Last event <RelativeTime value={app.lastEventAt} />. {countOf(app.stats.sessions, 'session')} and {countOf(app.stats.views, 'page view')} in the last
          24 hours.
        </p>
      </div>
      <ButtonLink to={`/rum?app=${encodeURIComponent(app.id)}`} size="sm" variant="secondary" icon={<ArrowRight />}>
        Open performance
      </ButtonLink>
    </div>
  );
}

// ------------------------------------------------------------------------------------- create / edit

const splitList = (raw: string) =>
  raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/;

function AppFormModal({ open, app, onClose, onSaved }: { open: boolean; app: RumApp | null; onClose: () => void; onSaved: (app: RumApp) => void }) {
  const [name, setName] = useState('');
  const [service, setService] = useState('');
  const [serviceTouched, setServiceTouched] = useState(false);
  const [env, setEnv] = useState('prod');
  const [rate, setRate] = useState<number | null>(100);
  const [allowed, setAllowed] = useState('');
  const [trace, setTrace] = useState('');
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(app?.name ?? '');
    setService(app?.service ?? '');
    setServiceTouched(Boolean(app));
    setEnv(app?.env ?? 'prod');
    setRate(app?.sessionSampleRate ?? 100);
    setAllowed(app?.allowedOrigins.join('\n') ?? '');
    setTrace(app?.traceOrigins.join('\n') ?? '');
    setTried(false);
  }, [open, app]);

  const input: RumAppInput = {
    name: name.trim(),
    service: service.trim(),
    env: env.trim() || 'prod',
    sessionSampleRate: rate ?? 100,
    allowedOrigins: splitList(allowed),
    traceOrigins: splitList(trace),
  };
  const errors = {
    name: !input.name ? 'Name is required' : null,
    service: !input.service ? 'Service is required' : !SLUG.test(input.service) ? 'Letters, digits, ".", "_", "-" and "/" only' : null,
    env: !SLUG.test(input.env ?? '') ? 'Letters, digits, ".", "_", "-" and "/" only' : null,
  };
  const valid = !errors.name && !errors.service && !errors.env;

  const save = useAction((v: RumAppInput) => (app ? rumApi.updateApp(app.id, v) : rumApi.createApp(v)), {
    invalidate: [['rum']],
    success: (saved) => (app ? `${saved.name} updated` : `${saved.name} created`),
    onSuccess: onSaved,
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (valid) save.mutate(input);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<AppWindow />}
      title={app ? `Edit ${app.name}` : 'New application'}
      description={app ? 'Changes apply to new events right away.' : 'A web application you want to monitor. You get a client token and a setup snippet next.'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="rum-app-form" loading={save.isPending} disabled={tried && !valid}>
            {app ? 'Save changes' : 'Create application'}
          </Button>
        </>
      }
    >
      <form id="rum-app-form" onSubmit={submit} className="space-y-4" noValidate>
        <FormGrid cols={2}>
          <Field label="Name" required htmlFor="rum-app-name" error={tried ? errors.name : null}>
            <Input
              id="rum-app-name"
              value={name}
              maxLength={100}
              placeholder="Shop web"
              onChange={(e) => {
                setName(e.target.value);
                if (!serviceTouched) setService(slugify(e.target.value));
              }}
            />
          </Field>
          <Field label="Service" required htmlFor="rum-app-service" error={tried ? errors.service : null} hint="Service tag of the frontend, e.g. shop-web.">
            <Input
              id="rum-app-service"
              value={service}
              maxLength={100}
              mono
              placeholder="shop-web"
              onChange={(e) => {
                setService(e.target.value);
                setServiceTouched(true);
              }}
            />
          </Field>
          <Field label="Environment" htmlFor="rum-app-env" error={tried ? errors.env : null} hint="Default env tag; the snippet can override it.">
            <Input id="rum-app-env" value={env} maxLength={50} mono placeholder="prod" onChange={(e) => setEnv(e.target.value)} />
          </Field>
          <Field label="Session sample rate" htmlFor="rum-app-rate" hint="Share of sessions recorded, decided once per session.">
            <NumberInput id="rum-app-rate" value={rate} onChange={setRate} min={0} max={100} step={1} suffix="%" />
          </Field>
        </FormGrid>
        <Field
          label="Allowed origins"
          htmlFor="rum-app-allowed"
          hint={
            <>
              Sites allowed to send data with this token, one per line. Wildcards like <C>https://*.example.com</C> work; leave empty to accept any origin.
            </>
          }
        >
          <Textarea id="rum-app-allowed" value={allowed} onChange={(e) => setAllowed(e.target.value)} mono rows={3} placeholder={'https://shop.example.com\nhttps://*.example.com'} />
        </Field>
        <Field
          label="Trace origins"
          htmlFor="rum-app-trace"
          hint={
            <>
              Your APIs that should receive a <C>traceparent</C> header to link browser requests to backend traces, one per line. Only list APIs that allow the
              header.
            </>
          }
        >
          <Textarea id="rum-app-trace" value={trace} onChange={(e) => setTrace(e.target.value)} mono rows={2} placeholder="https://api.example.com" />
        </Field>
      </form>
    </Modal>
  );
}
