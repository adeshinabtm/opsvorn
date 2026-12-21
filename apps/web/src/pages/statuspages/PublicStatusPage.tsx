// The public status page at /status/:slug (also served on a verified custom domain).
// Query parameters: ?incident=<id>, ?view=history&page=N, ?confirm=<token>, ?manage=<token>, ?lang=, ?audience=public.
import { isStatusLocale, STATUS_LOCALES, type PublicStatusPayload, type StatusLocale } from '@shared/statuspages';
import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowLeft, Bell, Eye, EyeOff, Globe, History, KeyRound, Languages, Link2, LogIn, Pencil, RefreshCw, Rss, ShieldOff } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { Logo } from '../../components/Logo';
import { Spinner } from '../../components/ui';
import { PublicError, spApi, type AccessDenial } from './api';
import {
  ActiveIncident,
  ComponentChips,
  ComponentList,
  CompletedMaintenance,
  ImpactLabel,
  MaintenanceCard,
  OVERALL,
  PastIncident,
  SectionTitle,
  UpdatesTimeline,
} from './public/parts';
import { fallbackLocale, PublicProvider, ThemeScope, useFavicon, usePublic, usePublicCtx } from './public/shared';
import { brandButtonCls, ConfirmView, feedUrls, inputCls, ManageSubscriptionView, SubscribeDialog } from './public/Subscribe';

type Audience = 'public' | undefined;

const EMPTY_NAMES = new Map<string, string>();

function PoweredBy() {
  const { t } = usePublic();
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-zinc-500">
      {t('footer.poweredBy')} <Logo className="size-3.5" /> <span className="font-medium text-zinc-400">Opsvorn</span>
    </span>
  );
}

function LanguagePicker({ pageLocale }: { pageLocale: StatusLocale | null }) {
  const { locale, t } = usePublic();
  const [search, setSearch] = useSearchParams();
  return (
    <label className="relative inline-flex items-center gap-1.5 text-[11px] text-zinc-500" title={t('footer.language')}>
      <Languages className="size-3.5" />
      <select
        aria-label={t('footer.language')}
        value={locale}
        onChange={(e) => {
          const next = new URLSearchParams(search);
          if (e.target.value === pageLocale) next.delete('lang');
          else next.set('lang', e.target.value);
          setSearch(next, { replace: true });
        }}
        className="focus-ring cursor-pointer appearance-none rounded bg-transparent pr-1 text-[11px] text-zinc-400 hover:text-zinc-200"
      >
        {Object.entries(STATUS_LOCALES).map(([k, v]) => (
          <option key={k} value={k} className="bg-zinc-900 text-zinc-200">
            {v}
          </option>
        ))}
      </select>
    </label>
  );
}

function Footer({ data, pageLocale }: { data?: PublicStatusPayload; pageLocale: StatusLocale | null }) {
  const { t, slug, link } = usePublic();
  const theme = data?.theme ?? {};
  const feeds = feedUrls(slug);
  return (
    <footer className="mt-auto pt-14">
      {data?.footer && <p className="mb-5 text-center text-xs leading-relaxed whitespace-pre-line text-zinc-500">{data.footer}</p>}
      <div className="flex flex-col items-center justify-between gap-3 border-t border-zinc-800/70 pt-5 text-xs text-zinc-500 sm:flex-row">
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
          {data && (
            <Link to={link({ view: 'history' })} className="inline-flex items-center gap-1 hover:text-zinc-300">
              <History className="size-3.5" />
              {t('history.link')}
            </Link>
          )}
          {data?.subscriptions.rss && (
            <span className="inline-flex items-center gap-1.5">
              <Rss className="size-3.5" />
              <a href={feeds.rss} className="hover:text-zinc-300">
                RSS
              </a>
              <span className="text-zinc-700">/</span>
              <a href={feeds.atom} className="hover:text-zinc-300">
                Atom
              </a>
            </span>
          )}
          {theme.homepageUrl && (
            <a href={theme.homepageUrl} className="sp-link" rel="noreferrer">
              {t('footer.home')}
            </a>
          )}
          {theme.supportUrl && (
            <a href={theme.supportUrl} className="sp-link" rel="noreferrer">
              {t('footer.support')}
            </a>
          )}
        </div>
        <div className="flex items-center gap-4">
          <LanguagePicker pageLocale={pageLocale} />
          {!theme.hideBranding && <PoweredBy />}
        </div>
      </div>
    </footer>
  );
}

function CenterCard({ icon, title, body, children }: { icon: ReactNode; title: string; body?: string; children?: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center py-20 text-center">
      <div className="mb-4 grid size-12 place-items-center rounded-2xl border border-zinc-800 bg-zinc-900 text-zinc-400">{icon}</div>
      <h1 className="text-lg font-semibold text-zinc-100">{title}</h1>
      {body && <p className="mt-1 max-w-sm text-sm text-zinc-500">{body}</p>}
      {children && <div className="mt-6 w-full max-w-xs">{children}</div>}
    </div>
  );
}

function AccessGate({ denial, onUnlocked }: { denial: AccessDenial; onUnlocked: () => void }) {
  const { t, slug } = usePublic();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await spApi.unlock(slug, password);
      onUnlocked();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };
  if (denial.access === 'password') {
    return (
      <CenterCard icon={<KeyRound className="size-5" />} title={t('access.password.title')} body={t('access.password.body')}>
        <form onSubmit={(e) => void submit(e)} className="space-y-3 text-left">
          <input
            className={inputCls}
            type="password"
            autoComplete="current-password"
            placeholder={t('access.password.placeholder')}
            aria-label={t('access.password.placeholder')}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoFocus
            required
          />
          {error && (
            <p role="alert" className="text-xs text-rose-300">
              {error}
            </p>
          )}
          <button type="submit" className={clsx(brandButtonCls, 'w-full')} disabled={busy || !password}>
            {busy ? <Spinner /> : <KeyRound className="size-4" />}
            {t('access.password.submit')}
          </button>
        </form>
      </CenterCard>
    );
  }
  if (denial.access === 'sso') {
    return (
      <CenterCard icon={<LogIn className="size-5" />} title={t('access.sso.title')} body={t('access.sso.body')}>
        <a href={`/login?next=${encodeURIComponent(`/status/${slug}`)}`} className={clsx(brandButtonCls, 'w-full')}>
          <LogIn className="size-4" />
          {t('access.sso.button')}
        </a>
      </CenterCard>
    );
  }
  return <CenterCard icon={<ShieldOff className="size-5" />} title={t('access.ip.title')} body={t('access.ip.body')} />;
}

function ViewerBar({ data, audience }: { data: PublicStatusPayload; audience: Audience }) {
  const { t } = usePublic();
  const [search] = useSearchParams();
  if (!data.viewer.signedIn) return null;
  const toggled = new URLSearchParams(search);
  if (audience === 'public') toggled.delete('audience');
  else toggled.set('audience', 'public');
  const qs = toggled.toString();
  return (
    <div className="mb-8 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-violet-500/25 bg-violet-500/[0.07] px-3 py-2 text-xs text-zinc-300">
      <span className="inline-flex items-center gap-1.5">
        {audience === 'public' ? <EyeOff className="size-3.5 text-violet-400" /> : <Eye className="size-3.5 text-violet-400" />}
        {audience === 'public' ? t('viewer.public') : t('viewer.internal')}
      </span>
      <span className="flex items-center gap-3">
        <Link to={`/status/${data.slug}${qs ? `?${qs}` : ''}`} className="font-medium text-violet-300 hover:underline" replace>
          {audience === 'public' ? t('viewer.asInternal') : t('viewer.asPublic')}
        </Link>
        {data.viewer.canEdit && data.viewer.pageId && (
          <Link to={`/status-pages/${data.viewer.pageId}`} className="inline-flex items-center gap-1 font-medium text-violet-300 hover:underline">
            <Pencil className="size-3" />
            {t('viewer.edit')}
          </Link>
        )}
      </span>
    </div>
  );
}

function Header({ data, onSubscribe }: { data: PublicStatusPayload; onSubscribe: () => void }) {
  const { t, link } = usePublic();
  const s = data.subscriptions;
  const canSubscribe = s.email || s.sms || s.webhook || s.slack || s.rss;
  return (
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        {data.theme.logoUrl && (
          <Link to={link()} className="focus-ring mb-4 inline-block rounded">
            <img src={data.theme.logoUrl} alt={data.title} className="h-9 max-w-[220px] object-contain object-left" />
          </Link>
        )}
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50 sm:text-3xl">
          <Link to={link()} className="focus-ring rounded">
            {data.title}
          </Link>
        </h1>
        {data.description && <p className="mt-2 max-w-xl text-sm leading-relaxed whitespace-pre-line text-zinc-400">{data.description}</p>}
      </div>
      {canSubscribe && (
        <button type="button" className={brandButtonCls} onClick={onSubscribe}>
          <Bell className="size-4" />
          {t('subscribe.button')}
        </button>
      )}
    </header>
  );
}

function StatusView({ data, refreshing, onRefresh }: { data: PublicStatusPayload; refreshing: boolean; onRefresh: () => void }) {
  const { t, f, link } = usePublic();
  const overall = OVERALL[data.overall];
  const OverallIcon = overall.icon;
  return (
    <>
      <section className={clsx('mt-8 flex items-center gap-4 rounded-2xl border px-5 py-5 shadow-xl shadow-black/20 sm:px-6', overall.card)} data-overall={data.overall}>
        <div className={clsx('grid size-11 shrink-0 place-items-center rounded-full ring-1', overall.icon_)}>
          <OverallIcon className="size-5.5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-lg font-semibold text-zinc-50">{t(`overall.${data.overall}`)}</div>
          {data.options.showUptime && data.uptime !== null && <div className="text-sm text-zinc-400">{t('uptime.overall', { value: f.pct(data.uptime) })}</div>}
        </div>
        <button
          type="button"
          onClick={onRefresh}
          className="focus-ring hidden shrink-0 items-center gap-1.5 rounded-full border border-zinc-700/60 bg-zinc-900/50 px-3 py-1 text-[11px] text-zinc-400 transition-colors hover:text-zinc-200 sm:inline-flex"
        >
          <RefreshCw className={clsx('size-3', refreshing && 'animate-spin')} />
          {t('footer.updated', { time: f.relative(data.generatedAt) })}
        </button>
      </section>

      {data.activeIncidents.length > 0 && (
        <section className="mt-8 flex flex-col gap-4">
          {data.activeIncidents.map((i) => (
            <ActiveIncident key={i.id} incident={i} />
          ))}
        </section>
      )}

      {data.maintenance.length > 0 && (
        <section className="mt-10">
          <SectionTitle>{t('section.maintenance')}</SectionTitle>
          <div className="flex flex-col gap-4">
            {data.maintenance.map((m) => (
              <MaintenanceCard key={`${m.id}-${m.startsAt ?? ''}`} m={m} />
            ))}
          </div>
        </section>
      )}

      <section className="mt-10">
        <SectionTitle aside={data.options.showUptime && data.components.some((c) => c.days.length) ? t('uptime.title', { days: data.components[0]?.days.length || 90 }) : undefined}>
          {t('section.components')}
        </SectionTitle>
        {data.components.length ? (
          <ComponentList components={data.components} showUptime={data.options.showUptime} showResponseTime={data.options.showResponseTime} />
        ) : (
          <div className="rounded-xl border border-dashed border-zinc-800 px-5 py-8 text-center text-sm text-zinc-500">{t('state.unknown')}</div>
        )}
      </section>

      <section className="mt-10">
        <SectionTitle
          aside={
            <Link to={link({ view: 'history' })} className="sp-link inline-flex items-center gap-1">
              {t('history.link')} →
            </Link>
          }
        >
          {t('section.pastIncidents')}
        </SectionTitle>
        {data.recentIncidents.length ? (
          <div className="divide-y divide-zinc-800/70 rounded-xl border border-zinc-800 bg-zinc-900/50">
            {data.recentIncidents.map((i) => (
              <PastIncident key={i.id} incident={i} />
            ))}
          </div>
        ) : (
          <div className="rounded-xl border border-zinc-800/70 bg-zinc-900/30 px-5 py-6 text-center text-sm text-zinc-500">{t('past.none')}</div>
        )}
      </section>

      {data.completedMaintenance.length > 0 && (
        <section className="mt-10">
          <SectionTitle>{t('section.completedMaintenance')}</SectionTitle>
          <div className="divide-y divide-zinc-800/70 rounded-xl border border-zinc-800 bg-zinc-900/50">
            {data.completedMaintenance.map((m) => (
              <CompletedMaintenance key={`${m.id}-${m.endsAt ?? ''}`} m={m} />
            ))}
          </div>
        </section>
      )}
    </>
  );
}

function BackLink() {
  const { t, link } = usePublic();
  return (
    <Link to={link()} className="sp-link inline-flex items-center gap-1.5 text-xs">
      <ArrowLeft className="size-3.5" />
      {t('nav.back')}
    </Link>
  );
}

function HistoryView({ audience }: { audience: Audience }) {
  const { t, f, slug, link } = usePublic();
  const [search] = useSearchParams();
  const pageNo = Math.max(1, Math.floor(Number(search.get('page')) || 1));
  const q = useQuery({
    queryKey: ['public-status-history', slug, pageNo, audience ?? ''],
    queryFn: () => spApi.history(slug, pageNo, audience),
    refetchInterval: 120_000,
  });
  const months = useMemo(() => {
    const out: Array<{ key: string; label: string; items: NonNullable<typeof q.data>['incidents'] }> = [];
    for (const i of q.data?.incidents ?? []) {
      const key = i.createdAt.slice(0, 7);
      const found = out.find((m) => m.key === key);
      if (found) found.items.push(i);
      else out.push({ key, label: f.month(i.createdAt), items: [i] });
    }
    return out;
  }, [q.data, f]);
  return (
    <section className="mt-8">
      <BackLink />
      <h2 className="mt-4 text-xl font-semibold text-zinc-50">{t('history.title')}</h2>
      {q.isLoading ? (
        <div className="mt-6 flex items-center gap-2 text-xs text-zinc-500">
          <Spinner />
        </div>
      ) : q.error ? (
        <p className="mt-6 text-sm text-rose-300">{(q.error as Error).message}</p>
      ) : (
        <>
          {months.length === 0 && <div className="mt-6 rounded-xl border border-zinc-800/70 bg-zinc-900/30 px-5 py-6 text-center text-sm text-zinc-500">{t('history.empty')}</div>}
          {months.map((m) => (
            <div key={m.key} className="mt-8">
              <SectionTitle>{m.label}</SectionTitle>
              <div className="divide-y divide-zinc-800/70 rounded-xl border border-zinc-800 bg-zinc-900/50">
                {m.items.map((i) => (
                  <PastIncident key={i.id} incident={i} />
                ))}
              </div>
            </div>
          ))}
          {(q.data?.maintenance.length ?? 0) > 0 && (
            <div className="mt-10">
              <SectionTitle>{t('section.completedMaintenance')}</SectionTitle>
              <div className="divide-y divide-zinc-800/70 rounded-xl border border-zinc-800 bg-zinc-900/50">
                {q.data!.maintenance.map((m) => (
                  <CompletedMaintenance key={`${m.id}-${m.endsAt ?? ''}`} m={m} />
                ))}
              </div>
            </div>
          )}
          {(pageNo > 1 || q.data?.hasMore) && (
            <nav className="mt-8 flex items-center justify-between text-sm">
              {pageNo > 1 ? (
                <Link to={link({ view: 'history', page: pageNo - 1 > 1 ? pageNo - 1 : undefined })} className="sp-link">
                  ← {t('history.newer')}
                </Link>
              ) : (
                <span />
              )}
              {q.data?.hasMore && (
                <Link to={link({ view: 'history', page: pageNo + 1 })} className="sp-link">
                  {t('history.older')} →
                </Link>
              )}
            </nav>
          )}
        </>
      )}
    </section>
  );
}

function IncidentView({ id, audience }: { id: string; audience: Audience }) {
  const { t, f, slug } = usePublic();
  const [copied, setCopied] = useState(false);
  const q = useQuery({
    queryKey: ['public-status-incident', slug, id, audience ?? ''],
    queryFn: () => spApi.incident(slug, id, audience),
    refetchInterval: 60_000,
    retry: (n, e) => !(e instanceof PublicError && e.status === 404) && n < 2,
  });
  const i = q.data;
  const seconds = i ? ((i.resolvedAt ? new Date(i.resolvedAt).getTime() : Date.now()) - new Date(i.createdAt).getTime()) / 1000 : 0;
  return (
    <section className="mt-8">
      <BackLink />
      {q.isLoading ? (
        <div className="mt-6 flex items-center gap-2 text-xs text-zinc-500">
          <Spinner />
        </div>
      ) : !i ? (
        <div className="mt-6 rounded-xl border border-zinc-800/70 bg-zinc-900/30 px-5 py-8 text-center text-sm text-zinc-500">
          {q.error instanceof PublicError && q.error.status !== 404 ? q.error.message : t('incident.notFound')}
        </div>
      ) : (
        <article className="mt-4 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/60 shadow-lg shadow-black/20" data-incident={i.id}>
          <div className="p-5 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <h2 className="text-xl font-semibold text-zinc-50">{i.title}</h2>
              <ImpactLabel impact={i.impact} />
            </div>
            <p className="mt-1.5 text-xs text-zinc-500">
              {f.dateTime(i.createdAt)}
              {i.resolvedAt ? ` – ${f.dateTime(i.resolvedAt)}` : ''} ·{' '}
              {i.resolvedAt ? t('incident.duration', { duration: f.duration(seconds) }) : t('incident.ongoing', { duration: f.duration(seconds) })}
            </p>
            <ComponentChips ids={i.componentIds} />
            <UpdatesTimeline updates={i.updates} />
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(window.location.href).then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                });
              }}
              className="focus-ring mt-5 inline-flex items-center gap-1.5 rounded-md text-xs text-zinc-500 hover:text-zinc-300"
            >
              <Link2 className="size-3.5" />
              {copied ? '✓' : t('incident.permalink')}
            </button>
          </div>
        </article>
      )}
    </section>
  );
}

export default function PublicStatusPage() {
  const { slug = '' } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const audience: Audience = search.get('audience') === 'public' ? 'public' : undefined;
  const q = useQuery({
    queryKey: ['public-status', slug, audience ?? ''],
    queryFn: () => spApi.status(slug, audience),
    refetchInterval: (query) => (query.state.error ? false : 60_000),
    refetchOnWindowFocus: true,
    retry: (n, e) => !(e instanceof PublicError && e.status > 0 && e.status < 500) && n < 2,
  });
  const data = q.data;
  const denial = q.error instanceof PublicError ? q.error.denial : null;
  const notFound = q.error instanceof PublicError && q.error.status === 404;

  const lang = search.get('lang');
  const locale: StatusLocale = isStatusLocale(lang) ? lang : (data?.locale ?? fallbackLocale(null));
  const names = useMemo(() => (data ? new Map(data.components.map((c) => [c.id, c.name])) : EMPTY_NAMES), [data]);
  const ctx = usePublicCtx(slug, locale, data && locale === data.locale ? data.strings : undefined, names, search);
  const { t } = ctx;
  const [subscribeOpen, setSubscribeOpen] = useState(false);

  useEffect(() => {
    const prev = document.title;
    document.title = data?.title ?? denial?.title ?? (notFound ? t('notFound.title') : 'Status');
    return () => {
      document.title = prev;
    };
  }, [data?.title, denial?.title, notFound, t]);

  useEffect(() => {
    if (typeof document !== 'undefined') document.documentElement.lang = locale;
  }, [locale]);

  useFavicon(data?.theme.faviconUrl);

  // One view per page load, and only for visitors (team members previewing the page are not counted).
  const counted = useRef<string | null>(null);
  useEffect(() => {
    if (!data || data.viewer.signedIn || counted.current === slug) return;
    counted.current = slug;
    spApi.view(slug);
  }, [data, slug]);

  const confirmToken = search.get('confirm');
  const manageToken = search.get('manage');
  const incidentId = search.get('incident');
  const view = search.get('view');
  const glow = data ? OVERALL[data.overall].glow : undefined;

  let body: ReactNode;
  if (q.isLoading) {
    body = (
      <div className="flex flex-1 items-center justify-center gap-2 py-32 text-xs text-zinc-500">
        <Spinner />
      </div>
    );
  } else if (confirmToken || manageToken) {
    body = (
      <>
        {data && <Header data={data} onSubscribe={() => setSubscribeOpen(true)} />}
        {confirmToken ? <ConfirmView token={confirmToken} pageTitle={data?.title ?? denial?.title ?? slug} /> : <ManageSubscriptionView token={manageToken!} />}
      </>
    );
  } else if (denial) {
    body = <AccessGate denial={denial} onUnlocked={() => void q.refetch()} />;
  } else if (notFound) {
    body = <CenterCard icon={<Globe className="size-5" />} title={t('notFound.title')} body={t('notFound.body')} />;
  } else if (!data) {
    body = (
      <CenterCard icon={<RefreshCw className="size-5" />} title={t('overall.unknown')} body={(q.error as Error | null)?.message}>
        <button type="button" className={brandButtonCls} onClick={() => void q.refetch()}>
          <RefreshCw className="size-4" />
        </button>
      </CenterCard>
    );
  } else {
    body = (
      <>
        <ViewerBar data={data} audience={audience} />
        <Header data={data} onSubscribe={() => setSubscribeOpen(true)} />
        {incidentId ? (
          <IncidentView id={incidentId} audience={audience} />
        ) : view === 'history' ? (
          <HistoryView audience={audience} />
        ) : (
          <StatusView data={data} refreshing={q.isFetching} onRefresh={() => void q.refetch()} />
        )}
        <SubscribeDialog open={subscribeOpen} onClose={() => setSubscribeOpen(false)} page={data} />
      </>
    );
  }

  // Old links used #incident-<id>; send them to the permalink.
  useEffect(() => {
    const m = /^#incident-([\w-]+)$/.exec(window.location.hash);
    if (m) navigate(ctx.link({ incident: m[1] }), { replace: true });
  }, [ctx, navigate]);

  return (
    <PublicProvider value={ctx}>
      <ThemeScope theme={data?.theme} glow={glow}>
        {body}
        {!q.isLoading && <Footer data={data} pageLocale={data?.locale ?? null} />}
      </ThemeScope>
    </PublicProvider>
  );
}
