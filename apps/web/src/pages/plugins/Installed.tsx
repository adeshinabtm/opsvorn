import { clsx } from 'clsx';
import { Activity, AlertTriangle, ArrowUpRight, PlugZap, Power, Store, Upload } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, Stat } from '../../components/data';
import { SearchInput, SegmentedControl, Toggle } from '../../components/form';
import { Button, ButtonLink } from '../../components/ui';
import { useCan, useHosted } from '../../lib/auth';
import { formatMs, formatNumber, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { pluginsApi, PLUGIN_KEYS, usePlugins } from './api';
import { Callout, ContributionChips, PluginIcon, PluginsNav, pluginStatusTitle, SignatureBadge, sourceText, StatusBadge } from './parts';
import { InstallSourceDialog, ReviewDialog } from './ReviewDialog';
import type { PluginReview, PluginSummary } from './types';

type Filter = 'all' | 'enabled' | 'disabled' | 'attention';
const ATTENTION = new Set(['error', 'backoff', 'needs-config', 'killswitch']);

export function KillSwitchBanner({ on }: { on: boolean }) {
  const hosted = useHosted();
  if (!on) return null;
  return (
    <Callout tone="error" title={hosted ? 'Opsvorn has paused plugins' : 'The plugin kill switch is on'} className="mb-4" testId="plugin-killswitch">
      {hosted
        ? 'No plugin code runs at the moment: plugin checks report down, plugin notifiers fail over and panels are hidden.'
        : 'OPSVORN_PLUGINS_DISABLED is set on this server, so no plugin code runs: plugin checks report down, plugin notifiers fail over and panels are hidden. Unset it and restart Opsvorn to turn plugins back on.'}
    </Callout>
  );
}

export function InstalledPage() {
  useDocumentTitle('Plugins');
  const isAdmin = useCan('admin');
  const q = usePlugins();
  const [params, setParams] = useSearchParams();
  const search = params.get('q') ?? '';
  const filter = (params.get('show') as Filter | null) ?? 'all';
  const [sourceOpen, setSourceOpen] = useState(false);
  const [review, setReview] = useState<PluginReview | null>(null);
  const setParam = (k: string, v: string) =>
    setParams(
      (p) => {
        if (v) p.set(k, v);
        else p.delete(k);
        return p;
      },
      { replace: true },
    );

  const toggle = useAction((p: PluginSummary) => pluginsApi.update(p.id, { enabled: !p.enabled }), {
    invalidate: PLUGIN_KEYS,
    success: (r) => (r.enabled ? `Enabled ${r.name}` : `Disabled ${r.name}`),
  });

  const all = q.data?.plugins ?? [];
  const needle = search.trim().toLowerCase();
  const shown = all.filter((p) => {
    if (filter === 'enabled' && !p.enabled) return false;
    if (filter === 'disabled' && p.enabled) return false;
    if (filter === 'attention' && !ATTENTION.has(p.status)) return false;
    if (!needle) return true;
    return [p.name, p.id, p.description, p.author, ...p.categories, ...p.contributions.map((c) => c.name)].join(' ').toLowerCase().includes(needle);
  });
  const attention = all.filter((p) => ATTENTION.has(p.status)).length;
  const calls = all.reduce((n, p) => n + p.usage24h.calls, 0);
  const errors = all.reduce((n, p) => n + p.usage24h.errors, 0);

  return (
    <div>
      <PageHeader
        icon={<PlugZap />}
        title="Plugins"
        description="Add check types, notifiers, data sources, dashboard panels and workflow actions. Each plugin runs in its own sandbox and can only use the permissions you approve."
        actions={
          <>
            {isAdmin && (
              <Button variant="secondary" icon={<Upload />} onClick={() => setSourceOpen(true)} data-testid="plugin-install-file">
                Install from file or URL
              </Button>
            )}
            <ButtonLink to="/plugins/marketplace" variant="primary" icon={<Store />}>
              Browse marketplace
            </ButtonLink>
          </>
        }
      />
      <PluginsNav installed={all.length} />
      <KillSwitchBanner on={Boolean(q.data?.killSwitch)} />
      {q.data?.devMode && isAdmin && (
        <Callout tone="info" title="Developer mode is on" className="mb-4" action={<ButtonLink to="/plugins/developer" size="sm">Open developer tools</ButtonLink>}>
          Plugins in the developer folder can be loaded and reloaded without signing.
        </Callout>
      )}

      {q.isLoading ? (
        <LoadingState label="Loading plugins…" />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !all.length ? (
        <EmptyState
          icon={<PlugZap />}
          title="No plugins installed yet"
          description="Plugins add new check types, notification channels, data sources, UI panels and workflow actions. Browse the marketplace or install a package you built."
          action={
            <ButtonLink to="/plugins/marketplace" variant="primary" icon={<Store />}>
              Browse marketplace
            </ButtonLink>
          }
        />
      ) : (
        <>
          <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Installed" value={all.length} sub={`${all.filter((p) => p.enabled).length} enabled`} icon={<PlugZap />} />
            <Stat label="Running" value={all.filter((p) => p.status === 'running').length} sub="Sandboxes started" icon={<Power />} tone="emerald" />
            <Stat label="Need attention" value={attention} sub="Errors, restarts or setup" icon={<AlertTriangle />} tone={attention ? 'amber' : 'neutral'} />
            <Stat label="Calls · 24h" value={formatNumber(calls)} sub={errors ? `${formatNumber(errors)} failed` : 'No failures'} icon={<Activity />} tone={errors ? 'rose' : 'neutral'} />
          </div>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <SearchInput value={search} onChange={(v) => setParam('q', v)} placeholder="Search installed plugins…" className="w-full sm:w-72" />
            <SegmentedControl
              value={filter}
              onChange={(v) => setParam('show', v === 'all' ? '' : v)}
              options={[
                { value: 'all', label: 'All', count: all.length },
                { value: 'enabled', label: 'Enabled' },
                { value: 'disabled', label: 'Disabled' },
                { value: 'attention', label: 'Attention', count: attention },
              ]}
            />
          </div>
          {!shown.length ? (
            <EmptyState compact title="No plugins match" description="Try another search or filter." />
          ) : (
            <ul className="flex flex-col gap-2" data-testid="plugin-list">
              {shown.map((p) => (
                <li key={p.id} className={clsx('rounded-xl border bg-zinc-900/40 transition-colors hover:border-zinc-700', ATTENTION.has(p.status) ? 'border-amber-500/25' : 'border-zinc-800/80')}>
                  <div className="flex items-start gap-3.5 p-3.5">
                    <PluginIcon icon={p.icon} name={p.name} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link to={`/plugins/${p.id}`} className="text-[14px] font-semibold text-zinc-50 hover:text-accent-200" data-testid="plugin-row-link">
                          {p.name}
                        </Link>
                        <span className="font-mono text-xs text-zinc-500">{p.version}</span>
                        <StatusBadge status={p.status} title={pluginStatusTitle(p)} />
                        <SignatureBadge signature={p.signature} />
                      </div>
                      <p className="mt-0.5 line-clamp-1 text-[13px] text-zinc-400">{p.description}</p>
                      <ContributionChips lines={p.contributions} className="mt-2" />
                      {(p.lastError || p.needsConfig) && (
                        <p className={clsx('mt-2 line-clamp-2 text-xs', p.lastError ? 'text-rose-300' : 'text-amber-300/90')}>{p.lastError ?? p.needsConfig}</p>
                      )}
                    </div>
                    <div className="hidden shrink-0 flex-col items-end gap-1 text-right text-[11px] text-zinc-500 md:flex">
                      <span className="tabular text-zinc-300">
                        {formatNumber(p.usage24h.calls)} {p.usage24h.calls === 1 ? 'call' : 'calls'}
                        {p.usage24h.errors > 0 && <span className="text-rose-300"> · {formatNumber(p.usage24h.errors)} failed</span>}
                      </span>
                      <span>{p.usage24h.calls ? `avg ${formatMs(p.usage24h.avgMs)}` : 'No calls in 24h'}</span>
                      <span>{sourceText(p.source)}</span>
                      <span>Updated {relativeTime(p.updatedAt)}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 self-center">
                      {isAdmin && <Toggle checked={p.enabled} onChange={() => toggle.mutate(p)} disabled={toggle.isPending} className="shrink-0" />}
                      <ButtonLink to={`/plugins/${p.id}`} size="sm" variant="ghost" icon={<ArrowUpRight />}>
                        Open
                      </ButtonLink>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <InstallSourceDialog open={sourceOpen} onClose={() => setSourceOpen(false)} onReview={setReview} />
      <ReviewDialog review={review} onClose={() => setReview(null)} />
    </div>
  );
}
