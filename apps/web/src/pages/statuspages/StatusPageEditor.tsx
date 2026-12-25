import { DEFAULT_OPTIONS } from '@shared/statuspages';
import { CalendarClock, ChartColumn, CircleAlert, CodeXml, EllipsisVertical, ExternalLink, Globe, Layers, Lock, Palette, RotateCcw, Save, ShieldCheck, Trash2, Users } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, Tabs } from '../../components/data';
import { Menu } from '../../components/overlay';
import { Badge, Button, ButtonLink, IconButton } from '../../components/ui';
import { ManagedByCode } from '../../components/ManagedByCode';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { spApi, useAdminStatusPage, type AdminPageDetail } from './api';
import { AccessTab, DOMAIN_STATUS } from './editor/AccessTab';
import { AnalyticsTab } from './editor/AnalyticsTab';
import { AppearanceTab } from './editor/AppearanceTab';
import { errorsByTab, toDraft, toInput, validate, type Draft, type EditorTab, type TabProps } from './editor/draft';
import { EmbedsTab } from './editor/EmbedsTab';
import { MaintenanceTab } from './editor/MaintenanceTab';
import { PageTab } from './editor/PageTab';
import { SubscribersTab } from './editor/SubscribersTab';

interface TabDef {
  value: EditorTab;
  label: string;
  icon: ReactNode;
  /** Needs a saved page. */
  saved?: boolean;
  /** Uses admin-only APIs. */
  admin?: boolean;
}

const TABS: TabDef[] = [
  { value: 'page', label: 'Page', icon: <Layers /> },
  { value: 'appearance', label: 'Appearance', icon: <Palette /> },
  { value: 'access', label: 'Access and domain', icon: <ShieldCheck /> },
  { value: 'subscribers', label: 'Subscribers', icon: <Users />, saved: true, admin: true },
  { value: 'maintenance', label: 'Maintenance', icon: <CalendarClock />, saved: true, admin: true },
  { value: 'embeds', label: 'Embeds and API', icon: <CodeXml />, saved: true },
  { value: 'analytics', label: 'Analytics', icon: <ChartColumn />, saved: true, admin: true },
];

const ACCESS_LABEL = { public: null, password: 'Password', sso: 'Team only', ip: 'IP allowlist' } as const;

const fingerprint = (d: Draft) => JSON.stringify(toInput(d));

function Editor({ page, isAdmin }: { page?: AdminPageDetail; isAdmin: boolean }) {
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const [draft, setDraft] = useState<Draft>(() => toDraft(page));
  const [baseline, setBaseline] = useState(() => fingerprint(toDraft(page)));
  const [showErrors, setShowErrors] = useState(false);
  const update = useCallback((patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch })), []);

  const errors = useMemo(() => validate(draft, Boolean(page?.hasPassword)), [draft, page?.hasPassword]);
  const tabErrors = errorsByTab(errors);
  const errorCount = Object.values(tabErrors).reduce<number>((a, b) => a + (b ?? 0), 0);
  const dirty = fingerprint(draft) !== baseline;

  const tabs = TABS.filter((t) => (!t.saved || page) && (!t.admin || isAdmin));
  const requested = search.get('tab') as EditorTab | null;
  const tab: EditorTab = tabs.some((t) => t.value === requested) ? requested! : 'page';
  const setTab = (v: EditorTab) =>
    setSearch(
      (s) => {
        const next = new URLSearchParams(s);
        if (v === 'page') next.delete('tab');
        else next.set('tab', v);
        return next;
      },
      { replace: true },
    );

  // Pick up changes saved elsewhere (another tab, a teammate) while there are no local edits.
  const stamp = page?.updatedAt;
  const seen = useRef(stamp);
  useEffect(() => {
    if (!page || stamp === seen.current) return;
    seen.current = stamp;
    if (dirty) return;
    const next = toDraft(page, draft.components.map((c) => c.key));
    setDraft(next);
    setBaseline(fingerprint(next));
  }, [stamp, page, dirty, draft.components]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const save = useAction(() => (page ? spApi.update(page.id, toInput(draft)) : spApi.create(toInput(draft))), {
    invalidate: ['status-pages', 'status-page', 'public-status', 'incidents'],
    success: page ? 'Status page saved' : 'Status page created',
    onSuccess: (res) => {
      const next = toDraft(res, draft.components.map((c) => c.key));
      seen.current = res.updatedAt;
      setDraft(next);
      setBaseline(fingerprint(next));
      setShowErrors(false);
      if (!page) navigate(`/status-pages/${res.id}`, { replace: true });
    },
  });
  const remove = useAction(() => spApi.remove(page!.id), {
    invalidate: ['status-pages', 'incidents'],
    success: 'Status page deleted',
    onSuccess: () => navigate('/status-pages'),
  });

  const submit = () => {
    if (!isAdmin || save.isPending || (page && !dirty)) return;
    setShowErrors(true);
    if (errorCount) {
      const first = tabs.find((t) => tabErrors[t.value]);
      if (first && !tabErrors[tab]) setTab(first.value);
      return;
    }
    save.mutate();
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        submitRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const discard = () => {
    const next = toDraft(page);
    seen.current = page?.updatedAt;
    setDraft(next);
    setBaseline(fingerprint(next));
    setShowErrors(false);
  };

  const props: TabProps = { draft, update, setDraft, errors, showErrors, page, isAdmin };
  const access = page ? ACCESS_LABEL[page.access] : null;
  const domain = page?.customDomain ? DOMAIN_STATUS[page.domainStatus] : null;

  return (
    <>
      <PageHeader
        back={{ to: '/status-pages', label: 'Status pages' }}
        title={page ? page.title : 'New status page'}
        icon={<Globe />}
        meta={
          page && (
            <>
              {page.published ? <Badge tone="emerald">Published</Badge> : <Badge tone="slate">Draft</Badge>}
              {access && (
                <Badge tone="neutral" icon={<Lock />}>
                  {access}
                </Badge>
              )}
              {domain && page.customDomain && (
                <Badge tone={domain.tone} icon={domain.icon} title={`Custom domain: ${domain.label}`}>
                  {page.customDomain}
                </Badge>
              )}
              {dirty && <Badge tone="amber">Unsaved changes</Badge>}
            </>
          )
        }
        actions={
          <>
            {page && (
              <Button icon={<ExternalLink />} onClick={() => window.open(`/status/${page.slug}`, '_blank', 'noopener')}>
                View page
              </Button>
            )}
            {isAdmin && page && dirty && (
              <Button variant="ghost" icon={<RotateCcw />} onClick={discard}>
                Discard
              </Button>
            )}
            {isAdmin && (
              <Button variant="primary" icon={<Save />} loading={save.isPending} disabled={Boolean(page) && !dirty} onClick={submit} title="Save (⌘S)">
                {page ? 'Save changes' : 'Create status page'}
              </Button>
            )}
            {isAdmin && page && (
              <Menu
                align="right"
                items={[
                  {
                    label: 'Delete status page',
                    icon: <Trash2 />,
                    danger: true,
                    onClick: async () => {
                      if (
                        await confirmDialog({
                          title: `Delete ${page.title}?`,
                          message: `The public page at /status/${page.slug} stops working${page.customDomain ? ` and ${page.customDomain} stops serving it` : ''}. Its subscribers and their history are deleted; incidents posted on it are kept but detached.`,
                          confirmLabel: 'Delete page',
                          danger: true,
                          typeToConfirm: page.slug,
                        })
                      )
                        remove.mutate();
                    },
                  },
                ]}
                trigger={({ toggle }) => (
                  <IconButton label="More actions" variant="secondary" onClick={toggle}>
                    <EllipsisVertical />
                  </IconButton>
                )}
              />
            )}
          </>
        }
      />
      {page && <ManagedByCode kind="StatusPage" id={page.id} className="mb-5" />}

      {!isAdmin && (
        <div className="mb-5 flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400">
          <Lock className="size-3.5" /> Only admins can change status pages.
        </div>
      )}

      {showErrors && errorCount > 0 && (
        <div role="alert" className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          <CircleAlert className="size-3.5 shrink-0" />
          <span>Fix {pluralize(errorCount, 'problem')} before saving:</span>
          {tabs
            .filter((t) => tabErrors[t.value])
            .map((t) => (
              <button key={t.value} type="button" className="font-medium underline-offset-2 hover:underline" onClick={() => setTab(t.value)}>
                {t.label} ({tabErrors[t.value]})
              </button>
            ))}
        </div>
      )}

      <Tabs
        className="mb-5"
        value={tab}
        onChange={setTab}
        tabs={tabs.map((t) => {
          const n = showErrors ? (tabErrors[t.value] ?? 0) : 0;
          return {
            value: t.value,
            icon: t.icon,
            label: (
              <>
                {t.label}
                {n > 0 && (
                  <span className="tabular rounded-full bg-rose-500/20 px-1.5 py-px text-[10px] text-rose-300" aria-label={`${pluralize(n, 'problem')}`}>
                    {n}
                  </span>
                )}
              </>
            ),
          };
        })}
      />

      <form
        onSubmit={(e) => {
          e.preventDefault();
          // Forms inside modals are portaled out of this one, but React still bubbles their submit here.
          if (e.target === e.currentTarget) submit();
        }}
      >
        {tab === 'page' && <PageTab {...props} />}
        {tab === 'appearance' && <AppearanceTab {...props} />}
        {tab === 'access' && <AccessTab {...props} />}
        {tab === 'subscribers' && <SubscribersTab {...props} />}
        {tab === 'maintenance' && page && <MaintenanceTab page={page} isAdmin={isAdmin} autoMaintenance={{ ...DEFAULT_OPTIONS, ...page.options }.autoMaintenance} />}
        {tab === 'embeds' && page && <EmbedsTab page={page} />}
        {tab === 'analytics' && page && <AnalyticsTab page={page} />}
        <button type="submit" hidden />
      </form>

      {isAdmin && page && dirty && (
        <div data-bottom-bar className="pointer-events-none sticky bottom-4 z-20 mt-6 flex justify-center">
          <div className="pointer-events-auto flex items-center gap-3 rounded-xl border border-zinc-700/80 bg-zinc-900/95 py-2 pr-2 pl-4 text-xs text-zinc-300 shadow-2xl shadow-black/50 backdrop-blur">
            <span className="size-1.5 rounded-full bg-amber-400" />
            Unsaved changes
            <Button size="sm" variant="ghost" onClick={discard}>
              Discard
            </Button>
            <Button size="sm" variant="primary" icon={<Save />} loading={save.isPending} onClick={submit}>
              Save
            </Button>
          </div>
        </div>
      )}
    </>
  );
}

export default function StatusPageEditor() {
  const { id } = useParams();
  const isAdmin = useCan('admin');
  const q = useAdminStatusPage(id);
  useDocumentTitle(id ? (q.data?.title ?? 'Status page') : 'New status page');
  if (!id && !isAdmin) return <ErrorState denied error={new Error('Only admins can create status pages.')} />;
  if (id && q.isLoading) return <LoadingState />;
  if (id && q.error) {
    if (q.error instanceof ApiError && q.error.status === 404)
      return (
        <EmptyState
          icon={<Globe />}
          title="Status page not found"
          action={
            <ButtonLink to="/status-pages" variant="primary">
              Back to status pages
            </ButtonLink>
          }
        />
      );
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  return <Editor key={q.data?.id ?? 'new'} page={q.data} isAdmin={isAdmin} />;
}
