import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowUpCircle, Check, Download, PlugZap, RefreshCw, Store, Upload } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { SearchInput, Select } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { errorMessage } from '../../lib/api';
import { formatDate } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { pluginsApi, usePlugins } from './api';
import { Callout, PluginIcon, PluginsNav } from './parts';
import { InstallSourceDialog, ReviewDialog } from './ReviewDialog';
import type { MarketplaceItem, PluginReview } from './types';

export function MarketplacePage() {
  useDocumentTitle('Plugin marketplace');
  const isAdmin = useCan('admin');
  const [params, setParams] = useSearchParams();
  const search = params.get('q') ?? '';
  const category = params.get('category') ?? '';
  const registry = params.get('registry') ?? '';
  const [refreshing, setRefreshing] = useState(false);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [review, setReview] = useState<PluginReview | null>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const installed = usePlugins();
  const q = useQuery({
    queryKey: ['plugins', 'marketplace', search.trim(), category, registry],
    queryFn: () => pluginsApi.marketplace({ q: search.trim() || undefined, category: category || undefined, registry: registry || undefined }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const setParam = (k: string, v: string) =>
    setParams(
      (p) => {
        if (v) p.set(k, v);
        else p.delete(k);
        return p;
      },
      { replace: true },
    );

  const refresh = async () => {
    setRefreshing(true);
    try {
      await pluginsApi.marketplace({ refresh: true });
      await q.refetch();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRefreshing(false);
    }
  };

  const startReview = async (item: MarketplaceItem) => {
    setReviewing(item.id);
    try {
      setReview(await pluginsApi.reviewRegistry(item.registry.id, item.id, item.latest.version));
    } catch (err) {
      toast.error(`Could not fetch ${item.name}`, { description: errorMessage(err) });
    } finally {
      setReviewing(null);
    }
  };

  const data = q.data;
  const broken = (data?.registries ?? []).filter((r) => r.error);
  return (
    <div>
      <PageHeader
        icon={<PlugZap />}
        title="Plugins"
        description="Browse plugins from your registries. Before anything installs you see what it adds, what it may do and who signed it."
        actions={
          isAdmin && (
            <>
              <Button variant="secondary" icon={<Upload />} onClick={() => setSourceOpen(true)}>
                Install from file or URL
              </Button>
              <Button variant="ghost" icon={<RefreshCw />} onClick={() => void refresh()} loading={refreshing} data-testid="marketplace-refresh">
                Refresh
              </Button>
            </>
          )
        }
      />
      <PluginsNav installed={installed.data?.plugins.length} />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={(v) => setParam('q', v)} placeholder="Search plugins, authors, keywords…" className="w-full sm:w-80" />
        {(data?.registries.length ?? 0) > 1 && (
          <Select
            value={registry}
            onChange={(e) => setParam('registry', e.target.value)}
            placeholder="All registries"
            options={(data?.registries ?? []).map((r) => ({ value: r.id, label: `${r.name} (${r.count})` }))}
            className="w-52"
          />
        )}
      </div>
      {(data?.categories.length ?? 0) > 0 && (
        <div className="mb-4 flex flex-wrap gap-1.5" role="tablist" aria-label="Categories">
          {['', ...(data?.categories ?? [])].map((c) => (
            <button
              key={c || 'all'}
              type="button"
              role="tab"
              aria-selected={category === c}
              onClick={() => setParam('category', c)}
              className={clsx(
                'h-7 cursor-pointer rounded-full border px-3 text-xs transition-colors',
                category === c ? 'border-accent-500/50 bg-accent-500/15 text-accent-100' : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
              )}
            >
              {c || 'All'}
            </button>
          ))}
        </div>
      )}
      {broken.map((r) => (
        <Callout key={r.id} tone="warn" title={`Registry ${r.name} is unavailable`} className="mb-3" testId="registry-error">
          {r.error}
          {isAdmin && (
            <>
              {' '}
              <Link to="/plugins/settings" className="text-amber-100 underline">
                Check plugin settings
              </Link>
            </>
          )}
        </Callout>
      ))}
      {isAdmin &&
        (data?.registries ?? [])
          .filter((r) => !r.error && r.warnings.length)
          .map((r) => (
            <Callout key={`${r.id}-warnings`} tone="info" title={`Some entries in ${r.name} were skipped`} className="mb-3" testId="registry-warnings">
              {r.warnings.slice(0, 3).join('. ')}
              {r.warnings.length > 3 && ` (and ${r.warnings.length - 3} more)`}
            </Callout>
          ))}

      {q.isLoading ? (
        <LoadingState label="Loading the marketplace…" />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !data?.items.length ? (
        <EmptyState
          icon={<Store />}
          title={search || category ? 'No plugins match' : 'The marketplace is empty'}
          description={search || category ? 'Try another search or category.' : 'Add a registry in plugin settings, or install a package from a file or URL.'}
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3" data-testid="marketplace-grid">
          {data.items.map((item) => (
            <MarketCard key={`${item.registry.id}/${item.id}`} item={item} canInstall={isAdmin} busy={reviewing === item.id} onInstall={() => void startReview(item)} />
          ))}
        </div>
      )}
      <InstallSourceDialog open={sourceOpen} onClose={() => setSourceOpen(false)} onReview={setReview} />
      <ReviewDialog review={review} onClose={() => setReview(null)} />
    </div>
  );
}

function MarketCard({ item, canInstall, busy, onInstall }: { item: MarketplaceItem; canInstall: boolean; busy: boolean; onInstall: () => void }) {
  const v = item.latest;
  const perms = v.permissions ?? [];
  let action;
  if (!v.compatible) {
    action = (
      <Badge tone="amber" title={`This version needs Opsvorn ${v.opsvorn}`}>
        Needs Opsvorn {v.opsvorn}
      </Badge>
    );
  } else if (item.installed && !item.updateAvailable) {
    action = (
      <Link to={`/plugins/${item.id}`} className="inline-flex items-center gap-1 text-xs text-emerald-300 hover:underline">
        <Check className="size-3.5" /> Installed
      </Link>
    );
  } else if (canInstall) {
    action = (
      <Button size="sm" variant={item.updateAvailable ? 'primary' : 'secondary'} icon={item.updateAvailable ? <ArrowUpCircle /> : <Download />} loading={busy} onClick={onInstall} data-testid="marketplace-install">
        {item.updateAvailable ? `Update to ${v.version}` : 'Install'}
      </Button>
    );
  } else if (item.updateAvailable) {
    action = <Badge tone="sky">Update {v.version}</Badge>;
  }
  return (
    <article className="flex flex-col rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-3.5 transition-colors hover:border-zinc-700" data-testid="marketplace-card">
      <div className="flex items-start gap-3">
        <PluginIcon icon={item.icon} name={item.name} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-[14px] font-semibold text-zinc-50">{item.name}</h3>
            {item.installed && item.updateAvailable && <Badge tone="sky">Update</Badge>}
          </div>
          <p className="truncate text-[11px] text-zinc-500">
            {item.author || item.id} · <span className="font-mono">{v.version}</span>
            {v.publishedAt && <> · {formatDate(v.publishedAt)}</>}
          </p>
        </div>
      </div>
      <p className="mt-2.5 line-clamp-3 min-h-[3lh] text-[13px] leading-snug text-zinc-400">{item.description}</p>
      <div className="mt-2.5 flex flex-wrap gap-1">
        {item.categories.slice(0, 3).map((c) => (
          <Badge key={c} tone="neutral">
            {c}
          </Badge>
        ))}
      </div>
      <p className="mt-2.5 line-clamp-2 text-[11px] leading-snug text-zinc-500" title={perms.map((p) => p.text).join('\n')}>
        {perms.length ? perms.map((p) => p.text).join(' · ') : 'Asks for no permissions.'}
      </p>
      <div className="flex-1" />
      <div className="mt-3 flex items-center justify-between gap-2 border-t border-zinc-800/70 pt-3">
        <span className="truncate text-[11px] text-zinc-500">
          {item.installed ? `Installed ${item.installed.version}${item.installed.enabled ? '' : ' (disabled)'}` : item.registry.name}
        </span>
        {action}
      </div>
    </article>
  );
}
