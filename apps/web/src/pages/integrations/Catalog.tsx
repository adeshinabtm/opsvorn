import { PACK_CATEGORIES, PACK_CATEGORY_LABELS, PACK_SOURCE_KINDS, type PackCategory, type PackListResponse, type PackSourceKind, type PackSummary } from '@shared/packs';
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowUpRight, LayoutDashboard, LayoutGrid, PackageCheck, PackagePlus, Puzzle, Radar, RefreshCw, SearchX, Siren, Sparkles, Upload, Workflow } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { packsApi, usePacks } from './api';
import { ImportDialog } from './ImportDialog';
import { InstallDialog } from './InstallDialog';
import { CATEGORY_ICONS, Callout, PackBadges, PackLogoView, plural, schemeLabel, searchScore, searchText, SignalChips, sourceLabel } from './parts';

type Status = 'all' | 'detected' | 'installed' | 'available';

const STATUS_TEST: Record<Status, (p: PackSummary) => boolean> = {
  all: () => true,
  detected: (p) => Boolean(p.detection?.detected),
  installed: (p) => Boolean(p.installation),
  available: (p) => !p.installation,
};

export default function Catalog() {
  useDocumentTitle('Integrations');
  const query = usePacks();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const canRefresh = useCan('responder');
  const isAdmin = useCan('admin');
  const [params, setParams] = useSearchParams();
  const [importing, setImporting] = useState(false);
  const [installing, setInstalling] = useState<string | null>(null);

  const q = params.get('q') ?? '';
  const status = (['all', 'detected', 'installed', 'available'] as const).find((s) => s === params.get('status')) ?? 'all';
  const category = PACK_CATEGORIES.find((c) => c === params.get('category')) ?? null;
  const source = PACK_SOURCE_KINDS.find((s) => s === params.get('source')) ?? null;
  const set = (key: string, value: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  const refresh = useAction(packsApi.refresh, {
    onSuccess: (data) => qc.setQueryData<PackListResponse>(['packs'], data),
    success: (data) => {
      const n = data.packs.filter((p) => p.detection?.detected).length;
      return `Detection finished: ${plural(n, 'integration')} detected`;
    },
  });

  const packs = query.data?.packs;
  const view = useMemo(() => filterPacks(packs ?? [], { q, status, category, source }), [packs, q, status, category, source]);
  const detected = packs?.filter(STATUS_TEST.detected).length ?? 0;
  const installed = packs?.filter(STATUS_TEST.installed) ?? [];
  const recommended = (packs ?? []).filter((p) => p.recommended);
  const browsing = !q.trim() && status === 'all' && !category && !source;
  const unhealthy = installed.filter((p) => p.installation?.health === 'stale');

  return (
    <>
      <PageHeader
        icon={<Puzzle />}
        title="Integrations"
        description="Setup guides, dashboards, monitors and log pipelines for the technologies you run. Opsvorn detects them from the data you already send and installs everything in one click."
        meta={
          packs ? (
            <>
              <span className="inline-flex items-center gap-1.5">
                <Radar className="size-3.5 text-accent-300" />
                {detected} detected
              </span>
              <span className="text-zinc-700">·</span>
              <span className="inline-flex items-center gap-1.5">
                <PackageCheck className="size-3.5 text-emerald-400" />
                {installed.length} installed
              </span>
              <span className="text-zinc-700">·</span>
              <span>
                {query.data?.checkedAt ? (
                  <>
                    Detection ran <RelativeTime value={query.data.checkedAt} />
                  </>
                ) : (
                  'Detection has not run yet'
                )}
              </span>
            </>
          ) : undefined
        }
        actions={
          <>
            {canRefresh && (
              <Button icon={<RefreshCw />} loading={refresh.isPending} onClick={() => refresh.mutate()}>
                Refresh detection
              </Button>
            )}
            {isAdmin && (
              <Button icon={<Upload />} onClick={() => setImporting(true)}>
                Import pack
              </Button>
            )}
          </>
        }
      />

      {query.error && !packs ? (
        <Card>
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        </Card>
      ) : !packs ? (
        <Card>
          <LoadingState label="Loading integrations…" />
        </Card>
      ) : (
        <div className="grid items-start gap-6 lg:grid-cols-[216px_minmax(0,1fr)]">
          <CategoryNav packs={packs} counts={view.categoryCounts} total={view.facetTotal} value={category} onChange={(c) => set('category', c)} />
          <div className="flex min-w-0 flex-col gap-5">
            <div className="flex flex-wrap items-center gap-2">
              <SearchInput value={q} onChange={(v) => set('q', v)} placeholder={`Search ${packs.length} integrations…`} className="sm:w-80" autoFocus />
              <SegmentedControl
                value={status}
                onChange={(v) => set('status', v === 'all' ? null : v)}
                options={[
                  { value: 'all', label: 'All', count: view.statusCounts.all },
                  { value: 'detected', label: 'Detected', count: view.statusCounts.detected },
                  { value: 'installed', label: 'Installed', count: view.statusCounts.installed },
                  { value: 'available', label: 'Available', count: view.statusCounts.available },
                ]}
              />
              <Select
                aria-label="Data source"
                className="w-52"
                value={source ?? ''}
                onChange={(e) => set('source', e.target.value || null)}
                placeholder="Any data source"
                options={PACK_SOURCE_KINDS.map((k) => ({ value: k, label: sourceLabel(k) }))}
              />
            </div>

            {unhealthy.length > 0 && browsing && (
              <Callout tone="error" title={unhealthy.length === 1 ? `${unhealthy[0]!.name} stopped sending data` : `${unhealthy.length} installed integrations stopped sending data`}>
                {unhealthy.map((p, i) => (
                  <span key={p.id}>
                    {i > 0 && ', '}
                    <Link to={`/integrations/${p.id}?tab=health`} className="font-medium text-rose-100 underline-offset-2 hover:underline">
                      {p.name}
                    </Link>
                    {p.installation?.lastDataAt ? ` (last data ${relativeTime(p.installation.lastDataAt)})` : ''}
                  </span>
                ))}
                . Check the collector or agent that sends it.
              </Callout>
            )}

            {browsing && recommended.length > 0 && (
              <section aria-labelledby="recommended-heading">
                <SectionTitle id="recommended-heading" icon={<Sparkles className="text-accent-300" />} title="Recommended for you" count={recommended.length}>
                  Detected in the data you send, not installed yet
                </SectionTitle>
                <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
                  {recommended.slice(0, 6).map((p) => (
                    <RecommendedCard key={p.id} pack={p} canInstall={isAdmin} onInstall={() => setInstalling(p.id)} />
                  ))}
                </div>
              </section>
            )}

            {view.items.length === 0 ? (
              <Card>
                <EmptyState
                  icon={<SearchX />}
                  title={q.trim() ? `No integrations match “${q.trim()}”` : 'No integrations here yet'}
                  description={
                    status === 'detected'
                      ? 'Nothing detected with these filters. Send data with one of the setup guides, then refresh detection.'
                      : status === 'installed'
                        ? 'Nothing installed with these filters. Open an integration and install its dashboards and monitors.'
                        : 'Try another search, category or data source.'
                  }
                  action={
                    <Button size="sm" onClick={() => setParams(new URLSearchParams(), { replace: true })}>
                      Clear filters
                    </Button>
                  }
                />
              </Card>
            ) : browsing ? (
              PACK_CATEGORIES.map((c) => {
                const items = view.items.filter((p) => p.category === c);
                if (!items.length) return null;
                return (
                  <section key={c} aria-label={PACK_CATEGORY_LABELS[c]}>
                    <SectionTitle icon={<CategoryIcon category={c} />} title={PACK_CATEGORY_LABELS[c]} count={items.length} onMore={() => set('category', c)} />
                    <PackGrid packs={items} />
                  </section>
                );
              })
            ) : (
              <section aria-label="Results">
                <SectionTitle
                  icon={category ? <CategoryIcon category={category} /> : <LayoutGrid />}
                  title={category ? PACK_CATEGORY_LABELS[category] : q.trim() ? 'Results' : 'Integrations'}
                  count={view.items.length}
                />
                <PackGrid packs={view.items} />
              </section>
            )}
          </div>
        </div>
      )}

      <ImportDialog open={importing} onClose={() => setImporting(false)} onImported={(id) => navigate(`/integrations/${id}`)} />
      {installing && <InstallDialog packId={installing} open onClose={() => setInstalling(null)} />}
    </>
  );
}

interface Filters {
  q: string;
  status: Status;
  category: PackCategory | null;
  source: PackSourceKind | null;
}

function filterPacks(packs: PackSummary[], f: Filters) {
  const needle = f.q.trim().toLowerCase();
  const scored = packs
    .map((p) => ({ p, score: needle ? searchScore(p, needle, searchText(p, PACK_CATEGORY_LABELS[p.category])) : 1 }))
    .filter((x) => x.score > 0 && (!f.source || x.p.sources.includes(f.source)));
  const statusCounts = { all: 0, detected: 0, installed: 0, available: 0 } as Record<Status, number>;
  const categoryCounts: Partial<Record<PackCategory, number>> = {};
  let facetTotal = 0;
  for (const { p } of scored) {
    if (!f.category || p.category === f.category) for (const s of Object.keys(statusCounts) as Status[]) if (STATUS_TEST[s](p)) statusCounts[s]++;
    if (STATUS_TEST[f.status](p)) {
      categoryCounts[p.category] = (categoryCounts[p.category] ?? 0) + 1;
      facetTotal++;
    }
  }
  const items = scored
    .filter(({ p }) => STATUS_TEST[f.status](p) && (!f.category || p.category === f.category))
    .sort((a, b) => b.score - a.score || a.p.name.localeCompare(b.p.name))
    .map((x) => x.p);
  return { items, statusCounts, categoryCounts, facetTotal };
}

function CategoryIcon({ category }: { category: PackCategory }) {
  const Icon = CATEGORY_ICONS[category];
  return <Icon />;
}

function CategoryNav({
  packs,
  counts,
  total,
  value,
  onChange,
}: {
  packs: PackSummary[];
  counts: Partial<Record<PackCategory, number>>;
  total: number;
  value: PackCategory | null;
  onChange: (c: PackCategory | null) => void;
}) {
  const present = new Set(packs.map((p) => p.category));
  return (
    <nav aria-label="Categories" className="flex gap-1 overflow-x-auto lg:sticky lg:top-4 lg:flex-col lg:overflow-visible">
      <p className="hidden px-2.5 pb-1 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase lg:block">Categories</p>
      <FacetButton active={!value} icon={<LayoutGrid />} label="All integrations" count={total} onClick={() => onChange(null)} />
      {PACK_CATEGORIES.filter((c) => present.has(c)).map((c) => {
        return <FacetButton key={c} active={value === c} icon={<CategoryIcon category={c} />} label={PACK_CATEGORY_LABELS[c]} count={counts[c] ?? 0} onClick={() => onChange(value === c ? null : c)} />;
      })}
    </nav>
  );
}

function FacetButton({ active, icon, label, count, onClick }: { active: boolean; icon: ReactNode; label: string; count: number; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'true' : undefined}
      className={clsx(
        'focus-ring flex shrink-0 cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors [&_svg]:size-3.5 [&_svg]:shrink-0',
        active ? 'bg-accent-500/12 text-zinc-50 ring-1 ring-accent-500/30 ring-inset' : count ? 'text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-100' : 'text-zinc-600 hover:bg-zinc-800/40',
      )}
    >
      <span className={active ? 'text-accent-300' : 'text-zinc-500'}>{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className={clsx('tabular text-[11px]', active ? 'text-accent-200' : 'text-zinc-600')}>{count}</span>
    </button>
  );
}

function SectionTitle({ id, icon, title, count, onMore, children }: { id?: string; icon: ReactNode; title: ReactNode; count: number; onMore?: () => void; children?: ReactNode }) {
  return (
    <div className="mb-2.5 flex items-end justify-between gap-3">
      <div className="min-w-0">
        <h2 id={id} className="flex items-center gap-2 text-[13px] font-semibold text-zinc-200 [&_svg]:size-4 [&_svg]:text-zinc-500">
          {icon}
          {title}
          <span className="tabular rounded-full bg-zinc-800 px-1.5 py-px text-[10px] font-medium text-zinc-400">{count}</span>
        </h2>
        {children && <p className="mt-0.5 text-xs text-zinc-500">{children}</p>}
      </div>
      {onMore && (
        <button type="button" onClick={onMore} className="cursor-pointer text-xs text-zinc-500 transition-colors hover:text-zinc-200">
          Show only these
        </button>
      )}
    </div>
  );
}

function PackGrid({ packs }: { packs: PackSummary[] }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
      {packs.map((p) => (
        <PackCard key={p.id} pack={p} />
      ))}
    </div>
  );
}

function PackCard({ pack: p }: { pack: PackSummary }) {
  const inst = p.installation;
  return (
    <Link
      to={`/integrations/${p.id}`}
      className={clsx(
        'focus-ring group relative flex h-[148px] flex-col rounded-xl border bg-zinc-900/40 p-3.5 shadow-sm shadow-black/20 transition-colors hover:bg-zinc-900/80',
        inst?.health === 'stale' ? 'border-rose-500/30 hover:border-rose-500/50' : 'border-zinc-800/80 hover:border-zinc-700',
      )}
    >
      <div className="flex items-start gap-3">
        <PackLogoView logo={p.logo} />
        <div className="min-w-0 flex-1 pt-0.5">
          <h3 className="truncate text-[13px] font-semibold text-zinc-100 group-hover:text-zinc-50">{p.name}</h3>
          <p className="mt-0.5 truncate text-[11px] text-zinc-500">{p.kind === 'tile' ? `Opens ${tileTarget(p.link)}` : p.custom ? `Custom · v${p.version}` : `v${p.version}`}</p>
        </div>
        {p.kind === 'tile' && <ArrowUpRight className="size-3.5 shrink-0 text-zinc-600 transition-colors group-hover:text-zinc-300" />}
      </div>
      <p className="mt-2.5 line-clamp-2 text-xs leading-relaxed text-zinc-400">{p.description}</p>
      <div className="mt-auto flex items-center gap-2 pt-2">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          <PackBadges pack={p} compact />
        </div>
        {p.kind === 'pack' ? <Counts counts={p.counts} /> : <SignalChips signals={p.signals} />}
      </div>
    </Link>
  );
}

function Counts({ counts }: { counts: PackSummary['counts'] }) {
  const items = [
    { n: counts.dashboards, icon: LayoutDashboard, label: 'dashboard' },
    { n: counts.monitors, icon: Siren, label: 'monitor' },
    { n: counts.pipelines, icon: Workflow, label: 'log pipeline' },
  ].filter((i) => i.n > 0);
  return (
    <span className="flex shrink-0 items-center gap-2 text-[11px] text-zinc-500">
      {items.map(({ n, icon: Icon, label }) => (
        <span key={label} className="tabular inline-flex items-center gap-0.5" title={plural(n, label)}>
          <Icon className="size-3" />
          {n}
        </span>
      ))}
    </span>
  );
}

const TILE_TARGETS: Array<[RegExp, string]> = [
  [/^\/channels/, 'Notification channels'],
  [/^\/llm/, 'LLM Observability'],
  [/^\/ci/, 'CI Visibility'],
  [/^\/delivery/, 'Software delivery'],
  [/^\/events/, 'Events'],
  [/^\/apm/, 'APM'],
  [/^\/logs/, 'Logs'],
  [/^\/services/, 'Services'],
  [/^\/data-sources/, 'Data sources'],
];

export function tileTarget(link: string | null): string {
  if (!link) return 'in Opsvorn';
  return TILE_TARGETS.find(([re]) => re.test(link))?.[1] ?? link;
}

function RecommendedCard({ pack: p, canInstall, onInstall }: { pack: PackSummary; canInstall: boolean; onInstall: () => void }) {
  const d = p.detection!;
  const where = [d.hosts && plural(d.hosts, 'host'), d.services && plural(d.services, 'service')].filter(Boolean).join(' · ');
  return (
    <Card className="relative flex flex-col gap-3 overflow-hidden border-accent-500/25 bg-gradient-to-br from-accent-500/[0.07] via-zinc-900/40 to-zinc-900/40 p-4">
      <div className="flex items-start gap-3">
        <PackLogoView logo={p.logo} />
        <div className="min-w-0 flex-1">
          <Link to={`/integrations/${p.id}`} className="block truncate text-[13px] font-semibold text-zinc-100 hover:underline">
            {p.name}
          </Link>
          <p className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-zinc-400">
            <span className="relative inline-flex size-1.5">
              <span className="absolute inset-0 animate-ping rounded-full bg-accent-400/60" />
              <span className="relative size-1.5 rounded-full bg-accent-400" />
            </span>
            {d.lastSeenAt ? `Data seen ${relativeTime(d.lastSeenAt)}` : 'Detected'}
            {d.scheme && ` · ${schemeLabel(d.scheme)}`}
          </p>
        </div>
        <SignalChips signals={d.signals} className="pt-1" />
      </div>
      <p className="line-clamp-2 text-xs leading-relaxed text-zinc-400">{p.description}</p>
      <div className="mt-auto flex items-center justify-between gap-2">
        <span className="truncate text-[11px] text-zinc-500">{where || plural(p.counts.dashboards + p.counts.monitors, 'asset')}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          <Link to={`/integrations/${p.id}`} className="rounded-md px-2 py-1 text-xs text-zinc-400 transition-colors hover:bg-zinc-800/70 hover:text-zinc-100">
            Details
          </Link>
          {canInstall && (
            <Button size="sm" variant="primary" icon={<PackagePlus />} onClick={onInstall}>
              Install
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}
