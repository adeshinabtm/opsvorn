// Running an app: the published version for everyone, or the draft for editors (`?preview=draft`).
import type { AppContextParam, AppDefinition, AppDetail } from '@shared/appbuilder';
import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Ellipsis, ExternalLink, Link2, Maximize2, Pencil, RefreshCw, Siren, Star, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { Field, Input } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Button, ButtonLink } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { appsApi, useApp, useProviders, useToggleFavorite, type OpenedContext } from './api';
import { appHref, AppTile, editHref, PublishBadge, runContextOf } from './common';
import { AppView } from './runtime/Canvas';
import { useAppRuntime } from './runtime/useAppRuntime';

/** Search params the viewer itself uses; everything else is passed to the app. */
const VIEWER_KEYS = new Set(['preview']);

function contextQuery(params: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of params) if (!VIEWER_KEYS.has(k)) out[k] = v;
  return out;
}

interface Snapshot {
  key: string;
  def: AppDefinition;
  draft: boolean;
  shown: number;
}

function snapshotOf(app: AppDetail, preview: boolean): Snapshot | null {
  const draft = app.canEdit && (preview || !app.published);
  if (draft) return { key: `${app.id}:draft:${app.revision}`, def: app.draft, draft, shown: 0 };
  if (!app.published || app.publishedVersion === null) return null;
  return { key: `${app.id}:v${app.publishedVersion}`, def: app.published, draft, shown: app.publishedVersion };
}

export default function AppViewer({ embed = false }: { embed?: boolean }) {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const preview = params.get('preview') === 'draft';
  const query = useMemo(() => contextQuery(params), [params]);
  const queryKey = JSON.stringify(query);
  const app = useApp(id);
  const providers = useProviders();
  const opened = useQuery({ queryKey: ['ab-context', id, queryKey], queryFn: () => appsApi.context(id!, query), enabled: Boolean(id), staleTime: Infinity, retry: 1 });
  useDocumentTitle(app.data?.name ?? 'App');

  // The running version stays put until the user reloads, so a publish elsewhere never wipes their inputs.
  const latest = app.data ? snapshotOf(app.data, preview) : null;
  const [snap, setSnap] = useState<Snapshot | null>(null);
  if (latest && (!snap || snap.key.split(':')[0] !== latest.key.split(':')[0] || snap.draft !== latest.draft)) setSnap(latest);
  const stale = Boolean(snap && latest && snap.key !== latest.key);
  const missing = (snap?.def.settings?.params ?? []).filter((p) => p.required && !query[p.name]?.trim());

  useEffect(() => {
    if (id && !preview) void appsApi.view(id).catch(() => undefined);
  }, [id, preview]);

  const rt = useAppRuntime(snap && !missing.length && opened.data && providers.data && app.data ? `${snap.key}:${queryKey}` : null, () =>
    snap && opened.data && providers.data && app.data
      ? {
          def: snap.def,
          providers: providers.data,
          env: {
            appId: app.data.id,
            appName: app.data.name,
            version: snap.draft ? 0 : undefined,
            shownVersion: snap.shown,
            opened: opened.data,
            runContext: runContextOf(query),
          },
        }
      : null,
  );

  const body = (() => {
    if (app.isLoading || (app.data && snap && (opened.isLoading || providers.isLoading))) return <LoadingState />;
    if (app.error) return <ErrorState error={app.error} onRetry={() => void app.refetch()} />;
    if (opened.error) return <ErrorState error={opened.error} onRetry={() => void opened.refetch()} />;
    if (providers.error) return <ErrorState error={providers.error} onRetry={() => void providers.refetch()} />;
    if (!snap) return <EmptyState icon={<TriangleAlert />} title="Not published yet" description="Its builders haven't published a version. Ask them to publish it, or to give you edit access." />;
    if (missing.length)
      return (
        <ParamsPrompt
          params={missing}
          onOpen={(values) =>
            setParams((prev) => {
              const next = new URLSearchParams(prev);
              for (const [k, v] of Object.entries(values)) next.set(k, v.trim());
              return next;
            })
          }
        />
      );
    if (!rt) return <LoadingState />;
    return <AppView rt={rt} />;
  })();

  if (embed) return <div className="fixed inset-0 z-50 overflow-auto bg-zinc-950 p-4">{body}</div>;
  const d = app.data;
  return (
    <>
      {d && <ViewerHeader app={d} draft={Boolean(snap?.draft)} onRefresh={() => rt?.refreshAll()} />}
      {opened.data && <ContextBanner opened={opened.data} />}
      {snap?.draft && d?.published && (
        <Banner tone="violet">
          Previewing the draft. People using this app see v{d.publishedVersion}.{' '}
          <Link to={appHref(d.id)} className="underline">
            Open the published version
          </Link>
        </Banner>
      )}
      {snap?.draft && d && !d.published && <Banner tone="violet">This app isn't published yet: you're running the draft, which only its builders can open.</Banner>}
      {stale && (
        <Banner tone="sky">
          {snap?.draft ? 'The draft changed.' : `Version ${d?.publishedVersion} was published.`}{' '}
          <button type="button" className="font-medium underline" onClick={() => latest && setSnap(latest)}>
            Reload the app
          </button>
        </Banner>
      )}
      {body}
    </>
  );
}

/** Required app parameters the link did not carry, asked for before the app starts. */
function ParamsPrompt({ params, onOpen }: { params: AppContextParam[]; onOpen: (values: Record<string, string>) => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const ready = params.every((p) => values[p.name]?.trim());
  return (
    <form
      className="mx-auto mt-6 flex max-w-md flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900/60 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onOpen(values);
      }}
    >
      <div>
        <h3 className="text-sm font-medium text-zinc-100">This app needs a few details</h3>
        <p className="text-xs text-zinc-500">They usually come with the link that opens it.</p>
      </div>
      {params.map((p) => (
        <Field key={p.name} label={p.label || p.name} htmlFor={`app-param-${p.name}`} required>
          <Input id={`app-param-${p.name}`} value={values[p.name] ?? ''} onChange={(e) => setValues({ ...values, [p.name]: e.target.value })} />
        </Field>
      ))}
      <Button type="submit" disabled={!ready}>
        Open the app
      </Button>
    </form>
  );
}

const BANNER_TONES = {
  violet: 'border-violet-500/30 bg-violet-500/10 text-violet-100',
  sky: 'border-sky-500/30 bg-sky-500/10 text-sky-100',
  amber: 'border-amber-500/30 bg-amber-500/10 text-amber-100',
};

function Banner({ tone, children }: { tone: keyof typeof BANNER_TONES; children: ReactNode }) {
  return <div className={clsx('mb-3 rounded-lg border px-3 py-2 text-xs', BANNER_TONES[tone])}>{children}</div>;
}

const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');

/** What the app was opened for: an alert, an incident or a service. */
function ContextBanner({ opened }: { opened: OpenedContext }) {
  const { alert, incident, service } = opened.context;
  if (!alert && !incident && !service) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400">
      <span className="flex items-center gap-1.5 font-medium text-zinc-300">
        <Siren className="size-3.5 text-rose-300" />
        Opened for
      </span>
      {alert && (
        <Link to={`/alerts/${text(alert.id)}`} className="min-w-0 truncate hover:text-zinc-100">
          Alert #{text(alert.id)} · {text(alert.summary)}
        </Link>
      )}
      {incident && (
        <Link to={`/incidents/${text(incident.id)}`} className="min-w-0 truncate hover:text-zinc-100">
          Incident {incident.number ? `#${text(incident.number)}` : ''} · {text(incident.title)}
        </Link>
      )}
      {service && (
        <Link to={`/services/${service.id}`} className="hover:text-zinc-100">
          Service {service.name}
        </Link>
      )}
    </div>
  );
}

function ViewerHeader({ app, draft, onRefresh }: { app: AppDetail; draft: boolean; onRefresh: () => void }) {
  const favorite = useToggleFavorite();
  const copy = (path: string, what: string) =>
    void navigator.clipboard
      .writeText(new URL(path, window.location.origin).toString())
      .then(() => toast.success(`${what} copied`))
      .catch(() => toast.error('Could not copy to the clipboard'));
  return (
    <PageHeader
      back={{ to: '/app-builder', label: 'Apps' }}
      icon={<AppTile name={app.icon} />}
      title={app.name}
      meta={<PublishBadge app={app} />}
      description={app.description || undefined}
      actions={
        <>
          <Button
            variant="ghost"
            aria-label={app.favorite ? 'Unstar' : 'Star'}
            aria-pressed={app.favorite}
            icon={<Star className={app.favorite ? 'fill-amber-300 text-amber-300' : undefined} />}
            onClick={() => favorite.mutate({ id: app.id, on: !app.favorite })}
          />
          <Button icon={<RefreshCw />} onClick={onRefresh}>
            Refresh
          </Button>
          {app.canEdit && (
            <ButtonLink to={editHref(app.id)} variant="primary" icon={<Pencil />}>
              Edit
            </ButtonLink>
          )}
          <Menu
            trigger={({ toggle }) => <Button variant="ghost" aria-label="More" icon={<Ellipsis />} onClick={toggle} />}
            items={[
              { label: 'Copy link', icon: <Link2 />, onClick: () => copy(`${appHref(app.id)}${window.location.search}`, 'Link') },
              { label: 'Copy embed link', icon: <ExternalLink />, onClick: () => copy(`${appHref(app.id)}/embed${window.location.search}`, 'Embed link') },
              { label: 'Full screen', icon: <Maximize2 />, href: `${appHref(app.id)}/embed${draft ? '?preview=draft' : window.location.search}` },
            ]}
          />
        </>
      }
    />
  );
}
