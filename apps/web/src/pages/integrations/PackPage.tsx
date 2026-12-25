import { NAMING_SCHEMES, PACK_CATEGORY_LABELS, type NamingScheme, type PackDetail } from '@shared/packs';
import { clsx } from 'clsx';
import {
  ArrowUpRight,
  BookOpen,
  ChartLine,
  ChevronLeft,
  ChevronRight,
  CircleArrowUp,
  Download,
  Ellipsis,
  HeartPulse,
  LayoutDashboard,
  Link2,
  PackageMinus,
  PackagePlus,
  Plug,
  Radar,
  RefreshCw,
  SearchX,
  Siren,
  Sparkles,
  Trash2,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { Card, Badge, Button, ButtonLink, ExternalA, IconButton } from '../../components/ui';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Tabs } from '../../components/data';
import { Toggle } from '../../components/form';
import { Menu, type MenuItem } from '../../components/overlay';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { packsApi, usePack } from './api';
import { tileTarget } from './Catalog';
import { DashboardPreview, DashboardsTab, MonitorsTab } from './ContentTabs';
import { DataTab } from './DataTab';
import { HealthTab } from './HealthTab';
import { InstallDialog, UninstallDialog, UpgradeDialog } from './InstallDialog';
import { CATEGORY_ICONS, HealthBadge, PackBadges, PackLogoView, Paragraphs, plural, schemeLabel, SIGNAL_META, SOURCE_ICONS } from './parts';
import { SetupTab } from './SetupTab';

export type PackTab = 'overview' | 'setup' | 'data' | 'dashboards' | 'monitors' | 'health';

const TAB_ORDER: PackTab[] = ['overview', 'setup', 'data', 'dashboards', 'monitors', 'health'];

/** Downloads a same-origin URL that answers with an attachment (the session cookie goes along). */
function download(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export default function PackPage() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const scheme = NAMING_SCHEMES.find((s) => s === params.get('scheme'));
  const query = usePack(id, scheme);
  // keepPreviousData keeps the last pack while another one loads; only reuse it for a scheme switch.
  const pack = query.data?.id === id ? query.data : undefined;
  useDocumentTitle(pack ? `${pack.name} · Integrations` : 'Integrations');

  const setParam = (key: string, value: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  if (!pack) {
    if (query.error) {
      const missing = query.error instanceof ApiError && query.error.status === 404;
      return (
        <>
          <BackLink />
          <Card>
            {missing ? (
              <EmptyState
                icon={<SearchX />}
                title="Integration not found"
                description={`There is no integration with the id “${id}”. It may have been a custom pack that was deleted.`}
                action={
                  <ButtonLink size="sm" to="/integrations">
                    Browse integrations
                  </ButtonLink>
                }
              />
            ) : (
              <ErrorState error={query.error} onRetry={() => void query.refetch()} />
            )}
          </Card>
        </>
      );
    }
    return (
      <>
        <BackLink />
        <Card>
          <LoadingState label="Loading integration…" />
        </Card>
      </>
    );
  }

  const available = availableTabs(pack);
  const requested = TAB_ORDER.find((t) => t === params.get('tab'));
  const tab: PackTab = requested && available.includes(requested) ? requested : 'overview';
  const goTab = (t: PackTab, extra?: Record<string, string>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (t === 'overview') next.delete('tab');
        else next.set('tab', t);
        for (const [k, v] of Object.entries(extra ?? {})) next.set(k, v);
        return next;
      },
      { replace: false },
    );
  const setScheme = (s: NamingScheme) => setParam('scheme', s === pack.previewScheme && !scheme ? null : s);

  return (
    <>
      <PackHeader pack={pack} />
      <Tabs
        className="mb-5"
        value={tab}
        onChange={(t) => goTab(t)}
        tabs={available.map((t) => TAB_META[t](pack))}
      />
      {tab === 'overview' && <Overview pack={pack} onTab={goTab} />}
      {tab === 'setup' && <SetupTab pack={pack} guide={Number(params.get('guide') ?? 0) || 0} onGuide={(i) => setParam('guide', i ? String(i) : null)} onTab={goTab} />}
      {tab === 'data' && <DataTab pack={pack} loading={query.isFetching && query.isPlaceholderData} onScheme={setScheme} />}
      {tab === 'dashboards' && <DashboardsTab pack={pack} />}
      {tab === 'monitors' && <MonitorsTab pack={pack} loading={query.isFetching && query.isPlaceholderData} onScheme={setScheme} />}
      {tab === 'health' && <HealthTab pack={pack} />}
    </>
  );
}

function availableTabs(pack: PackDetail): PackTab[] {
  return TAB_ORDER.filter((t) => {
    switch (t) {
      case 'setup':
        return pack.guides.length > 0;
      case 'data':
        return pack.metrics.length > 0 || pack.logs.length > 0;
      case 'dashboards':
        return pack.dashboards.length > 0;
      case 'monitors':
        return pack.monitors.length > 0;
      case 'health':
        return Boolean(pack.installation);
      default:
        return true;
    }
  });
}

const TAB_META: Record<PackTab, (p: PackDetail) => { value: PackTab; label: string; icon: ReactNode; count?: number }> = {
  overview: () => ({ value: 'overview', label: 'Overview', icon: <BookOpen /> }),
  setup: (p) => ({ value: 'setup', label: 'Setup', icon: <Plug />, count: p.guides.length > 1 ? p.guides.length : undefined }),
  data: (p) => ({ value: 'data', label: 'Data collected', icon: <ChartLine />, count: p.metrics.length + p.logs.length }),
  dashboards: (p) => ({ value: 'dashboards', label: 'Dashboards', icon: <LayoutDashboard />, count: p.dashboards.length }),
  monitors: (p) => ({ value: 'monitors', label: 'Monitors', icon: <Siren />, count: p.monitors.length }),
  health: () => ({ value: 'health', label: 'Health', icon: <HeartPulse /> }),
};

function BackLink() {
  return (
    <Link to="/integrations" className="mb-4 inline-flex w-fit items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
      <ChevronLeft className="size-3.5" />
      Integrations
    </Link>
  );
}

// ---------------------------------------------------------------- header

type Dialog = 'install' | 'upgrade' | 'uninstall' | null;

function PackHeader({ pack }: { pack: PackDetail }) {
  const isAdmin = useCan('admin');
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<Dialog>(null);
  const inst = pack.installation;
  const CategoryIcon = CATEGORY_ICONS[pack.category];

  const remove = useAction(() => packsApi.remove(pack.id), {
    invalidate: ['packs'],
    success: `${pack.name} deleted`,
    onSuccess: () => navigate('/integrations'),
  });

  const menu: MenuItem[] = [];
  if (pack.kind === 'pack') menu.push({ label: 'Export as opsvorn-pack.json', icon: <Download />, onClick: () => download(packsApi.exportUrl(pack.id)) });
  if (isAdmin && inst) menu.push('divider', { label: 'Uninstall…', icon: <PackageMinus />, danger: true, onClick: () => setDialog('uninstall') });
  if (isAdmin && pack.custom && !inst) {
    menu.push('divider', {
      label: 'Delete custom pack…',
      icon: <Trash2 />,
      danger: true,
      onClick: () =>
        void confirmDialog({
          title: `Delete ${pack.name}?`,
          message: 'The custom pack is removed from the catalog. Export it first if you may want it back.',
          confirmLabel: 'Delete pack',
          danger: true,
        }).then((ok) => ok && remove.mutate()),
    });
  }

  return (
    <div className="mb-5 flex flex-col gap-4">
      <BackLink />
      <div className="-mt-4 flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
        <div className="flex min-w-0 items-start gap-4">
          <PackLogoView logo={pack.logo} size="lg" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold tracking-tight text-zinc-50">{pack.name}</h1>
              <PackBadges pack={pack} />
            </div>
            <p className="mt-1 max-w-3xl text-[13px] leading-relaxed text-zinc-400">{pack.description}</p>
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500">
              <Link to={`/integrations?category=${pack.category}`} className="inline-flex items-center gap-1 transition-colors hover:text-zinc-200">
                <CategoryIcon className="size-3.5" />
                {PACK_CATEGORY_LABELS[pack.category]}
              </Link>
              <Dot />
              <span>{pack.kind === 'tile' ? 'Built into Opsvorn' : `v${pack.version}`}</span>
              <Dot />
              <span>by {pack.author}</span>
              {pack.signals.length > 0 && (
                <>
                  <Dot />
                  <span className="inline-flex items-center gap-2">
                    {pack.signals.map((s) => {
                      const { icon: Icon, label } = SIGNAL_META[s];
                      return (
                        <span key={s} className="inline-flex items-center gap-1">
                          <Icon className="size-3.5" />
                          {label}
                        </span>
                      );
                    })}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {pack.kind === 'tile' ? (
            pack.link && (
              <ButtonLink variant="primary" to={pack.link} icon={<ArrowUpRight />}>
                Open {tileTarget(pack.link)}
              </ButtonLink>
            )
          ) : inst ? (
            isAdmin && (
              <>
                <Button icon={<RefreshCw />} onClick={() => setDialog('install')}>
                  Reinstall
                </Button>
                {inst.upgradeAvailable && (
                  <Button variant="primary" icon={<CircleArrowUp />} onClick={() => setDialog('upgrade')}>
                    Upgrade to v{pack.version}
                  </Button>
                )}
              </>
            )
          ) : (
            <Button variant="primary" icon={<PackagePlus />} disabled={!isAdmin} title={isAdmin ? undefined : 'Only admins can install integrations'} onClick={() => setDialog('install')}>
              Install
            </Button>
          )}
          {menu.length > 0 && (
            <Menu
              width="w-60"
              trigger={({ toggle, open }) => (
                <IconButton label="More actions" variant="secondary" aria-expanded={open} onClick={toggle}>
                  <Ellipsis />
                </IconButton>
              )}
              items={menu[0] === 'divider' ? menu.slice(1) : menu}
            />
          )}
        </div>
      </div>
      {pack.kind === 'pack' && <InstallDialog packId={pack.id} open={dialog === 'install'} onClose={() => setDialog(null)} />}
      {inst && <UpgradeDialog pack={pack} open={dialog === 'upgrade'} onClose={() => setDialog(null)} />}
      {inst && <UninstallDialog pack={pack} open={dialog === 'uninstall'} onClose={() => setDialog(null)} />}
    </div>
  );
}

const Dot = () => <span className="text-zinc-700">·</span>;

// ---------------------------------------------------------------- overview

function Overview({ pack, onTab }: { pack: PackDetail; onTab: (t: PackTab, extra?: Record<string, string>) => void }) {
  const isAdmin = useCan('admin');
  const firstDashboard = pack.dashboards[0];
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="flex min-w-0 flex-col gap-5">
        <SectionCard title={`About ${pack.name}`} icon={<BookOpen />}>
          <Paragraphs text={pack.overview || pack.description} className="max-w-3xl text-[13px] leading-relaxed text-zinc-300" />
        </SectionCard>

        {pack.kind === 'pack' && <Included pack={pack} onTab={onTab} />}

        {firstDashboard && (
          <SectionCard
            title={firstDashboard.title}
            description={firstDashboard.description}
            icon={<LayoutDashboard />}
            actions={
              <Button size="xs" variant="ghost" onClick={() => onTab('dashboards')}>
                {pack.dashboards.length > 1 ? `All ${pack.dashboards.length} dashboards` : 'Details'}
                <ChevronRight className="size-3.5" />
              </Button>
            }
          >
            <DashboardPreview dashboard={firstDashboard} compact />
          </SectionCard>
        )}

        {pack.guides.length > 0 && (
          <SectionCard title="Ways to send data" icon={<Plug />} bodyClassName="p-2">
            <ul className="grid gap-1 sm:grid-cols-2">
              {pack.guides.map((g, i) => {
                const Icon = SOURCE_ICONS[g.kind];
                return (
                  <li key={i}>
                    <button
                      type="button"
                      onClick={() => onTab('setup', { guide: String(i) })}
                      className="focus-ring group flex w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-zinc-800/50"
                    >
                      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950 text-zinc-400 group-hover:text-zinc-200">
                        <Icon className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-zinc-200">{g.title}</span>
                        <span className="block truncate text-[11px] text-zinc-500">
                          {plural(g.steps.length, 'step')}
                          {g.scheme && ` · ${schemeLabel(g.scheme)} names`}
                        </span>
                      </span>
                      <ChevronRight className="size-3.5 text-zinc-600 group-hover:text-zinc-300" />
                    </button>
                  </li>
                );
              })}
            </ul>
          </SectionCard>
        )}
      </div>

      <div className="flex flex-col gap-5">
        <DetectionCard pack={pack} />
        {pack.installation && <InstallationCard pack={pack} onTab={onTab} />}
        {pack.kind === 'pack' && isAdmin && <AutoInstallCard pack={pack} />}
        {pack.links.length > 0 && (
          <SectionCard title="Learn more" icon={<Link2 />} bodyClassName="px-4 py-3">
            <ul className="flex flex-col gap-2 text-[13px]">
              {pack.links.map((l) => (
                <li key={l.url}>
                  <ExternalA href={l.url} className="text-zinc-300 hover:text-zinc-50">
                    {l.label}
                  </ExternalA>
                </li>
              ))}
            </ul>
          </SectionCard>
        )}
      </div>
    </div>
  );
}

function Included({ pack, onTab }: { pack: PackDetail; onTab: (t: PackTab) => void }) {
  const recommended = pack.monitors.filter((m) => m.recommended).length;
  const receiving = pack.metrics.filter((m) => m.receiving).length;
  const items: Array<{ icon: LucideIcon; label: string; value: number; sub: string; tab: PackTab }> = [
    { icon: LayoutDashboard, label: 'Dashboards', value: pack.dashboards.length, sub: `${pack.dashboards.reduce((n, d) => n + d.widgets.length, 0)} widgets`, tab: 'dashboards' },
    { icon: Siren, label: 'Monitors', value: pack.monitors.length, sub: `${recommended} recommended`, tab: 'monitors' },
    { icon: Workflow, label: 'Log pipelines', value: pack.logs.length, sub: pack.logs.length ? `${pack.logs.reduce((n, l) => n + l.processors, 0)} processors` : 'No log parsing', tab: 'data' },
    { icon: ChartLine, label: 'Metrics', value: pack.metrics.length, sub: pack.metrics.length ? `${receiving} receiving` : 'None', tab: 'data' },
  ];
  return (
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
      {items.map(({ icon: Icon, label, value, sub, tab }) => (
        <button
          key={label}
          type="button"
          disabled={!value}
          onClick={() => onTab(tab)}
          className="focus-ring group flex cursor-pointer flex-col rounded-xl border border-zinc-800 bg-zinc-900/40 px-4 py-3 text-left transition-colors hover:border-zinc-700 hover:bg-zinc-900/80 disabled:cursor-default disabled:opacity-60 disabled:hover:border-zinc-800 disabled:hover:bg-zinc-900/40"
        >
          <span className="flex items-center justify-between text-xs font-medium text-zinc-500">
            {label}
            <Icon className="size-4 text-zinc-600 transition-colors group-enabled:group-hover:text-accent-300" />
          </span>
          <span className="tabular mt-1 text-2xl font-semibold tracking-tight text-zinc-50">{value}</span>
          <span className="mt-0.5 text-[11px] text-zinc-500">{sub}</span>
        </button>
      ))}
    </div>
  );
}

function Names({ names, empty }: { names: string[]; empty?: string }) {
  if (!names.length) return <span className="text-zinc-500">{empty ?? 'None'}</span>;
  const shown = names.slice(0, 4);
  return (
    <span className="flex flex-wrap gap-1">
      {shown.map((n) => (
        <span key={n} className="max-w-full truncate rounded bg-zinc-800/80 px-1.5 py-px font-mono text-[11px] text-zinc-300">
          {n}
        </span>
      ))}
      {names.length > shown.length && <span className="text-[11px] text-zinc-500" title={names.slice(4).join(', ')}>+{names.length - shown.length} more</span>}
    </span>
  );
}

function DetectionCard({ pack }: { pack: PackDetail }) {
  const d = pack.detection;
  const detected = Boolean(d?.detected);
  return (
    <SectionCard
      title="Detection"
      icon={<Radar />}
      actions={detected ? <Badge tone="accent">Detected</Badge> : <Badge tone="neutral">Not detected</Badge>}
      bodyClassName="px-4 py-3"
    >
      {!d || (!detected && !d.lastSeenAt) ? (
        <p className="text-xs leading-relaxed text-zinc-500">
          Opsvorn looks for {pack.name}
          {pack.signals.length ? ` ${pack.signals.map((s) => SIGNAL_META[s].label.toLowerCase()).join(', ')}` : ' data'} every minute. Follow a setup guide and it shows up here.
        </p>
      ) : (
        <DescriptionList
          className="text-xs [&_dt]:text-[12px]"
          items={[
            ['Last data', d.lastSeenAt ? <RelativeTime value={d.lastSeenAt} /> : 'Never'],
            d.scheme && ['Naming', `${schemeLabel(d.scheme)}${d.schemeCounts[d.scheme] ? ` · ${plural(d.schemeCounts[d.scheme]!, 'metric')}` : ''}`],
            d.hostNames.length > 0 && ['Hosts', <Names key="h" names={d.hostNames} />],
            d.serviceNames.length > 0 && ['Services', <Names key="s" names={d.serviceNames} />],
            d.envs.length > 0 && ['Environments', <Names key="e" names={d.envs} />],
            d.logSources.length > 0 && ['Log sources', <Names key="l" names={d.logSources.map((l) => l.source)} />],
            d.spans.length > 0 && ['Traces', plural(d.spans.length, 'operation')],
            d.cloudAccounts.length > 0 && ['Cloud accounts', <Names key="c" names={d.cloudAccounts.map((a) => a.name)} />],
          ]}
        />
      )}
      {d && (
        <p className="mt-3 border-t border-zinc-800/70 pt-2.5 text-[11px] text-zinc-500">
          Checked <RelativeTime value={d.checkedAt} />
        </p>
      )}
    </SectionCard>
  );
}

function InstallationCard({ pack, onTab }: { pack: PackDetail; onTab: (t: PackTab) => void }) {
  const inst = pack.installation!;
  const edits = [inst.modified && `${inst.modified} edited`, inst.missing && `${inst.missing} deleted`].filter(Boolean).join(', ');
  return (
    <SectionCard
      title="Installation"
      icon={<PackagePlus />}
      actions={<HealthBadge state={inst.health} />}
      bodyClassName="px-4 py-3"
    >
      <DescriptionList
        className="text-xs [&_dt]:text-[12px]"
        items={[
          ['Version', inst.upgradeAvailable ? `v${inst.version} (v${inst.latestVersion} available)` : `v${inst.version}`],
          ['Naming', schemeLabel(inst.scheme)],
          [
            'Installed',
            <span key="i">
              <RelativeTime value={inst.installedAt} />
              {inst.autoInstalled ? ' automatically' : inst.createdBy ? ` by ${inst.createdBy.name}` : ''}
            </span>,
          ],
          ['Resources', `${inst.resources}${edits ? ` (${edits})` : ''}`],
          ['No-data page', inst.noData.enabled ? `After ${inst.noData.minutes} min` : 'Off'],
        ]}
      />
      <Button size="sm" className="mt-3 w-full" icon={<HeartPulse />} onClick={() => onTab('health')}>
        Health and resources
      </Button>
    </SectionCard>
  );
}

function AutoInstallCard({ pack }: { pack: PackDetail }) {
  const save = useAction((autoInstall: boolean) => packsApi.settings(pack.id, { autoInstall }), {
    invalidate: ['packs'],
    success: (_r, v) => (v ? `${pack.name} installs automatically when detected` : 'Automatic install turned off'),
  });
  const value = save.isPending && save.variables !== undefined ? save.variables : pack.autoInstall;
  return (
    <Card className={clsx('px-4 py-3', value && 'border-accent-500/25')}>
      <Toggle
        checked={value}
        onChange={(v) => save.mutate(v)}
        label={
          <span className="inline-flex items-center gap-1.5">
            <Sparkles className="size-3.5 text-accent-300" />
            Install automatically
          </span>
        }
        description={pack.installation ? 'Reinstalls with default options if the pack is uninstalled and detected again.' : `Installs the dashboards, recommended monitors and log pipelines as soon as ${pack.name} is detected.`}
      />
    </Card>
  );
}
