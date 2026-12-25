import { clsx } from 'clsx';
import { Ban, Database, Filter, Gauge, Layers, ListChecks, Plus, Sparkles, Trash2, TrendingDown } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { formatCompact, type MetricTagConfigRow, type SeriesCapPolicy, type SeriesCapScope, type TagRecommendation } from '@shared/metering';
import { BulkBar, EmptyState, QueryState, RelativeTime, SectionCard, Stat, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, Input, NumberInput, SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDate, formatNumber, pluralize } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import {
  metricHref,
  type CardinalityOverview,
  type SeriesCap,
  useCardinality,
  useIngestKeyNames,
  useMeteringSettings,
  useRecommendations,
  useSeriesCaps,
  useTagConfigs,
  useUnusedMetrics,
  usageApi,
} from './api';
import { UsageHeader } from './Overview';
import { money, ShareBar } from './parts';

type Tab = 'explorer' | 'recommendations' | 'unused' | 'caps' | 'configs';
const TABS: Tab[] = ['explorer', 'recommendations', 'unused', 'caps', 'configs'];

export default function UsageMetrics() {
  useDocumentTitle('Metrics without Limits');
  const [params, setParams] = useSearchParams();
  const tab = (TABS as string[]).includes(params.get('tab') ?? '') ? (params.get('tab') as Tab) : 'explorer';
  const overview = useCardinality({ window: 24, limit: 1 });
  const settings = useMeteringSettings();
  const currency = settings.data?.currency ?? 'USD';
  const caps = useSeriesCaps();
  const configs = useTagConfigs();

  return (
    <div>
      <UsageHeader />
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Active metrics (24h)" value={overview.data ? formatNumber(overview.data.metrics) : '–'} icon={<Database />} />
        <Stat label="Active series" value={overview.data ? formatCompact(overview.data.totalSeries) : '–'} icon={<Layers />} sub={overview.data ? `${formatCompact(overview.data.customSeries)} custom` : undefined} />
        <Stat
          label="New series (24h)"
          value={overview.data ? formatCompact(overview.data.newSeries) : '–'}
          icon={<Sparkles />}
          tone={overview.data && overview.data.totalSeries > 0 && overview.data.newSeries / overview.data.totalSeries > 0.5 ? 'amber' : 'neutral'}
        />
        <Stat label="Custom metrics, monthly" value={overview.data ? money(overview.data.monthlyCost, currency) : '–'} icon={<Gauge />} sub="At the custom metric price" />
        <Stat
          label="Tag configurations"
          value={formatNumber(configs.data?.length ?? 0)}
          icon={<Filter />}
          sub={pluralize(caps.data?.length ?? 0, 'series cap')}
          to="/usage/metrics?tab=configs"
        />
      </div>
      <Tabs
        className="mb-4"
        value={tab}
        onChange={(t) => setParams(t === 'explorer' ? {} : { tab: t }, { replace: true })}
        tabs={[
          { value: 'explorer', label: 'Cardinality explorer', icon: <Layers /> },
          { value: 'recommendations', label: 'Recommendations', icon: <TrendingDown /> },
          { value: 'unused', label: 'Unused metrics', icon: <Ban /> },
          { value: 'caps', label: 'Series caps', icon: <Gauge />, count: caps.data?.length ?? null },
          { value: 'configs', label: 'Tag configurations', icon: <ListChecks />, count: configs.data?.length ?? null },
        ]}
      />
      {tab === 'explorer' && <Explorer currency={currency} />}
      {tab === 'recommendations' && <Recommendations currency={currency} />}
      {tab === 'unused' && <Unused currency={currency} />}
      {tab === 'caps' && <Caps />}
      {tab === 'configs' && <Configs />}
    </div>
  );
}

// ---------------------------------------------------------------- explorer

function lastQueried(days: number | null): string {
  if (days === null) return 'Not in 90 days';
  if (days === 0) return 'Today';
  return `${days}d ago`;
}

function Explorer({ currency }: { currency: string }) {
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [custom, setCustom] = useState(false);
  const [sort, setSort] = useState<'series' | 'new' | 'name'>('series');
  const [windowHours, setWindowHours] = useState('24');
  const q = useDebounced(search, 250);
  const data = useCardinality({ window: Number(windowHours), search: q || undefined, custom: custom || undefined, sort, limit: 300 });

  return (
    <SectionCard
      title="Cardinality explorer"
      icon={<Layers />}
      description="Active series per metric. Custom metrics are billed per series; integration and Opsvorn metrics are not."
      bodyClassName="p-0"
    >
      <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/70 px-4 py-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Filter metrics…" className="sm:w-72" />
        <SegmentedControl
          size="sm"
          value={sort}
          onChange={setSort}
          options={[
            { value: 'series', label: 'Most series' },
            { value: 'new', label: 'Most new' },
            { value: 'name', label: 'Name' },
          ]}
        />
        <Select
          inputSize="sm"
          className="w-36"
          value={windowHours}
          onChange={(e) => setWindowHours(e.target.value)}
          options={[
            { value: '1', label: 'Active in 1h' },
            { value: '6', label: 'Active in 6h' },
            { value: '24', label: 'Active in 24h' },
            { value: '72', label: 'Active in 3d' },
            { value: '168', label: 'Active in 7d' },
          ]}
        />
        <Toggle size="sm" checked={custom} onChange={setCustom} label="Custom metrics only" />
      </div>
      <QueryState query={data}>
        {(o) =>
          o.rows.length ? (
            <Table>
              <THead>
                <TH>Metric</TH>
                <TH>Type</TH>
                <TH className="text-right">Series</TH>
                <TH className="text-right">New (24h)</TH>
                <TH>Share</TH>
                <TH className="text-right">Monthly</TH>
                <TH>Last queried</TH>
              </THead>
              <tbody>
                {o.rows.map((r) => (
                  <TR key={r.metric} onClick={() => navigate(metricHref(r.metric))}>
                    <TD>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs text-zinc-100">{r.metric}</span>
                        {!r.custom && <Badge tone="slate">integration</Badge>}
                        {r.configured && <Badge tone="accent">configured</Badge>}
                      </div>
                    </TD>
                    <TD className="text-xs text-zinc-400">{r.type ?? '–'}</TD>
                    <TD className="tabular text-right text-zinc-100">{formatNumber(r.series)}</TD>
                    <TD className={clsx('tabular text-right', r.newSeries > r.series * 0.5 && r.newSeries > 100 ? 'text-amber-300' : 'text-zinc-400')}>{formatNumber(r.newSeries)}</TD>
                    <TD>
                      <ShareBar share={r.share} />
                    </TD>
                    <TD className="tabular text-right text-zinc-300">{r.custom ? money(seriesCost(o, r.series), currency) : '–'}</TD>
                    <TD className={clsx('text-xs', r.lastQueriedDays === null ? 'text-amber-300/80' : 'text-zinc-400')}>{lastQueried(r.lastQueriedDays)}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact icon={<Layers />} title="No active metrics" description={q ? 'Nothing matches this filter.' : 'Metrics show up here once Opsvorn receives them.'} />
          )
        }
      </QueryState>
    </SectionCard>
  );
}

function seriesCost(o: CardinalityOverview, series: number): number {
  return o.customSeries > 0 ? (o.monthlyCost / o.customSeries) * series : 0;
}

// ---------------------------------------------------------------- recommendations

function Recommendations({ currency }: { currency: string }) {
  const canAdmin = useCan('admin');
  const recs = useRecommendations({ limit: 50 });
  const apply = useAction((r: TagRecommendation) => usageApi.saveTagConfig({ metric: r.metric, mode: 'allow', tags: r.keep, percentiles: true }), {
    invalidate: [['usage']],
    success: (res) => `${res.config.metric}: ${formatNumber(res.preview.seriesBefore)} → ${formatNumber(res.preview.seriesAfter)} series`,
  });
  const onApply = async (r: TagRecommendation) => {
    const ok = await confirmDialog({
      title: `Configure ${r.metric}?`,
      message: `Only ${r.keep.length ? r.keep.join(', ') : 'no tags'} will stay indexed. Queries grouped or filtered by ${r.drop.join(', ')} will see the series combined. Raw points are unchanged until they age out.`,
      confirmLabel: 'Apply',
    });
    if (ok) apply.mutate(r);
  };

  return (
    <SectionCard
      title="Tag recommendations"
      icon={<TrendingDown />}
      description="Keeps the tags your queries, dashboards and monitors use (plus attribution tags) and stops indexing the rest."
      bodyClassName="p-0"
    >
      <QueryState query={recs}>
        {(rows) =>
          rows.length ? (
            <Table>
              <THead>
                <TH>Metric</TH>
                <TH className="text-right">Series</TH>
                <TH>Keep</TH>
                <TH>Stop indexing</TH>
                <TH>Used by</TH>
                <TH className="text-right">Saving</TH>
                <TH />
              </THead>
              <tbody>
                {rows.map((r) => (
                  <TR key={r.metric}>
                    <TD>
                      <Link to={metricHref(r.metric)} className="font-mono text-xs text-zinc-100 hover:text-accent-300">
                        {r.metric}
                      </Link>
                    </TD>
                    <TD className="tabular text-right text-xs whitespace-nowrap">
                      <span className="text-zinc-400">{formatCompact(r.series)}</span>
                      <span className="text-zinc-600"> → </span>
                      <span className="text-emerald-300">{formatCompact(r.seriesAfter)}</span>
                    </TD>
                    <TD>
                      <TagChips tags={r.keep} tone="emerald" empty="none" />
                    </TD>
                    <TD>
                      <TagChips tags={r.drop} tone="rose" />
                    </TD>
                    <TD className="text-xs whitespace-nowrap text-zinc-400">
                      {formatNumber(r.usedBy.queries)} {r.usedBy.queries === 1 ? 'query' : 'queries'} · {pluralize(r.usedBy.dashboards, 'dashboard')} ·{' '}
                      {pluralize(r.usedBy.monitors, 'monitor')}
                    </TD>
                    <TD className="tabular text-right whitespace-nowrap">
                      <div className="text-[13px] font-medium text-emerald-300">{money(r.savedCost, currency)}/mo</div>
                      <div className="text-[11px] text-zinc-500">{formatCompact(r.saved)} series</div>
                    </TD>
                    <TD className="text-right">
                      {canAdmin && (
                        <Button size="xs" variant="secondary" loading={apply.isPending && apply.variables?.metric === r.metric} onClick={() => void onApply(r)}>
                          Apply
                        </Button>
                      )}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact icon={<TrendingDown />} title="Nothing to recommend" description="No custom metric has tags that nothing uses. Recommendations need at least 100 series per metric." />
          )
        }
      </QueryState>
    </SectionCard>
  );
}

export function TagChips({ tags, tone, empty = '–', max = 6 }: { tags: string[]; tone: 'emerald' | 'rose' | 'neutral' | 'accent'; empty?: string; max?: number }) {
  if (!tags.length) return <span className="text-xs text-zinc-600">{empty}</span>;
  return (
    <div className="flex max-w-xs flex-wrap gap-1">
      {tags.slice(0, max).map((t) => (
        <Badge key={t} tone={tone} className="font-mono">
          {t}
        </Badge>
      ))}
      {tags.length > max && <span className="text-[11px] text-zinc-500">+{tags.length - max}</span>}
    </div>
  );
}

// ---------------------------------------------------------------- unused metrics

function Unused({ currency }: { currency: string }) {
  const canAdmin = useCan('admin');
  const [days, setDays] = useState<'30' | '90'>('30');
  const [custom, setCustom] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const data = useUnusedMetrics({ days: Number(days), custom, limit: 500 });
  const stop = useAction((metrics: string[]) => usageApi.stopIndexing(metrics), {
    invalidate: [['usage']],
    success: (res) => `Stopped indexing the tags of ${pluralize(res.length, 'metric')}`,
    onSuccess: () => setSelected(new Set()),
  });
  const rows = data.data?.rows ?? [];
  const toggle = (m: string, on: boolean) =>
    setSelected((s) => {
      const next = new Set(s);
      if (on) next.add(m);
      else next.delete(m);
      return next;
    });
  const onStop = async () => {
    const metrics = [...selected];
    const ok = await confirmDialog({
      title: `Stop indexing ${pluralize(metrics.length, 'metric')}?`,
      message: 'Each keeps a single series with every tag dropped, so it costs almost nothing while you confirm nobody needs it. You can remove the configuration at any time.',
      confirmLabel: 'Stop indexing',
      danger: true,
    });
    if (ok) stop.mutate(metrics);
  };

  return (
    <SectionCard
      title="Unused metrics"
      icon={<Ban />}
      description="Metrics no query has read in the window, with what their series cost. Dashboards, monitors and the API all count as queries."
      bodyClassName="p-0"
      actions={data.data ? <span className="tabular text-xs text-zinc-400">{pluralize(rows.length, 'metric')} · {formatCompact(data.data.series)} series · {money(data.data.monthlyCost, currency)}/mo</span> : null}
    >
      <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/70 px-4 py-3">
        <SegmentedControl
          size="sm"
          value={days}
          onChange={setDays}
          options={[
            { value: '30', label: 'Unqueried 30 days' },
            { value: '90', label: 'Unqueried 90 days' },
          ]}
        />
        <Toggle size="sm" checked={custom} onChange={setCustom} label="Custom metrics only" />
      </div>
      <QueryState query={data}>
        {() =>
          rows.length ? (
            <Table>
              <THead>
                {canAdmin && (
                  <TH className="w-8">
                    <Checkbox
                      ariaLabel="Select all"
                      checked={rows.length > 0 && rows.every((r) => selected.has(r.metric))}
                      indeterminate={selected.size > 0 && !rows.every((r) => selected.has(r.metric))}
                      onChange={(on) => setSelected(on ? new Set(rows.filter((r) => !r.configured).map((r) => r.metric)) : new Set())}
                    />
                  </TH>
                )}
                <TH>Metric</TH>
                <TH className="text-right">Series</TH>
                <TH>Last queried</TH>
                <TH>Referenced by</TH>
                <TH>Status</TH>
                <TH className="text-right">Monthly</TH>
              </THead>
              <tbody>
                {rows.map((r) => (
                  <TR key={r.metric} selected={selected.has(r.metric)}>
                    {canAdmin && (
                      <TD>
                        <Checkbox ariaLabel={`Select ${r.metric}`} checked={selected.has(r.metric)} onChange={(on) => toggle(r.metric, on)} />
                      </TD>
                    )}
                    <TD>
                      <Link to={metricHref(r.metric)} className="font-mono text-xs text-zinc-100 hover:text-accent-300">
                        {r.metric}
                      </Link>
                    </TD>
                    <TD className="tabular text-right text-zinc-200">{formatNumber(r.series)}</TD>
                    <TD className="text-xs text-zinc-400">{r.lastQueriedAt ? formatDate(r.lastQueriedAt) : 'None on record'}</TD>
                    <TD className="text-xs whitespace-nowrap text-zinc-400">
                      {[r.dashboards ? pluralize(r.dashboards, 'dashboard') : '', r.monitors ? pluralize(r.monitors, 'monitor') : ''].filter(Boolean).join(' · ') || '–'}
                    </TD>
                    <TD>{r.configured ? <Badge tone="accent">configured</Badge> : r.custom ? <Badge tone="amber">indexed</Badge> : <Badge tone="slate">integration</Badge>}</TD>
                    <TD className="tabular text-right text-zinc-300">{money(r.monthlyCost, currency)}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact icon={<Ban />} title="No unused metrics" description={`Every active metric was queried in the last ${pluralize(Number(days), 'day')}.`} />
          )
        }
      </QueryState>
      <BulkBar count={selected.size} onClear={() => setSelected(new Set())}>
        <Button size="sm" variant="danger" icon={<Ban />} loading={stop.isPending} onClick={() => void onStop()}>
          Stop indexing
        </Button>
      </BulkBar>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- series caps

function Caps() {
  const canAdmin = useCan('admin');
  const caps = useSeriesCaps();
  const keys = useIngestKeyNames(canAdmin);
  const keyName = useMemo(() => new Map((keys.data ?? []).map((k) => [k.id, k.name])), [keys.data]);
  const [editing, setEditing] = useState<SeriesCap | 'new' | null>(null);
  const toggle = useAction(({ id, enabled }: { id: string; enabled: boolean }) => usageApi.updateCap(id, { enabled }), { invalidate: [['usage', 'caps']] });
  const remove = useAction((id: string) => usageApi.deleteCap(id), { invalidate: [['usage', 'caps']], success: 'Series cap removed' });

  const target = (c: SeriesCap) => (c.scope === 'metric' ? c.target : c.target === '*' ? 'Every other ingest key' : (keyName.get(c.target) ?? c.target));

  return (
    <SectionCard
      title="Series caps"
      icon={<Gauge />}
      description="Hard ceilings on the active series of a metric or of an ingest key. New series past the cap are dropped or folded into an overflow series; every hit is recorded and alerts."
      bodyClassName="p-0"
      actions={
        canAdmin && (
          <Button size="xs" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
            New cap
          </Button>
        )
      }
    >
      <QueryState query={caps}>
        {(list) =>
          list.length ? (
            <Table>
              <THead>
                <TH>Scope</TH>
                <TH>Target</TH>
                <TH>Live series</TH>
                <TH>Over the cap</TH>
                <TH className="text-right">Hits (24h)</TH>
                <TH>Enabled</TH>
                <TH />
              </THead>
              <tbody>
                {list.map((c) => {
                  const live = c.liveSeries ?? 0;
                  const pct = c.maxSeries > 0 ? Math.min(1, live / c.maxSeries) : 0;
                  return (
                    <TR key={c.id}>
                      <TD>
                        <Badge tone={c.scope === 'metric' ? 'violet' : 'sky'}>{c.scope === 'metric' ? 'metric' : 'ingest key'}</Badge>
                      </TD>
                      <TD className={clsx('text-xs', c.scope === 'metric' ? 'font-mono text-zinc-100' : 'text-zinc-200')}>
                        {c.scope === 'metric' ? (
                          <Link to={metricHref(c.target)} className="hover:text-accent-300">
                            {c.target}
                          </Link>
                        ) : (
                          target(c)
                        )}
                      </TD>
                      <TD>
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 w-28 overflow-hidden rounded-full bg-zinc-800">
                            <div className={clsx('h-full rounded-full', pct >= 1 ? 'bg-rose-400' : pct >= 0.8 ? 'bg-amber-400' : 'bg-emerald-400')} style={{ width: `${pct * 100}%` }} />
                          </div>
                          <span className="tabular text-xs text-zinc-400">
                            {formatNumber(live)} / {formatNumber(c.maxSeries)}
                          </span>
                        </div>
                      </TD>
                      <TD>
                        <Badge tone={c.policy === 'drop' ? 'rose' : 'amber'}>{c.policy === 'drop' ? 'drop new series' : 'fold into overflow'}</Badge>
                      </TD>
                      <TD className={clsx('tabular text-right', (c.hits24h ?? 0) > 0 ? 'text-amber-300' : 'text-zinc-500')}>{formatNumber(c.hits24h ?? 0)}</TD>
                      <TD>
                        <Toggle size="sm" checked={c.enabled} disabled={!canAdmin} onChange={(enabled) => toggle.mutate({ id: c.id, enabled })} />
                      </TD>
                      <TD className="text-right whitespace-nowrap">
                        {canAdmin && (
                          <>
                            <Button size="xs" variant="ghost" onClick={() => setEditing(c)}>
                              Edit
                            </Button>
                            <IconButton
                              label="Remove cap"
                              size="sm"
                              onClick={async () => {
                                if (await confirmDialog({ title: 'Remove this series cap?', message: `New series of ${target(c)} will no longer be limited.`, confirmLabel: 'Remove', danger: true }))
                                  remove.mutate(c.id);
                              }}
                            >
                              <Trash2 />
                            </IconButton>
                          </>
                        )}
                      </TD>
                    </TR>
                  );
                })}
              </tbody>
            </Table>
          ) : (
            <EmptyState
              compact
              icon={<Gauge />}
              title="No series caps"
              description="Cap a runaway metric or a noisy ingest key so one bad deploy can't multiply your custom metrics bill."
              action={
                canAdmin && (
                  <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                    New cap
                  </Button>
                )
              }
            />
          )
        }
      </QueryState>
      {editing && <CapModal cap={editing === 'new' ? null : editing} keys={keys.data ?? []} onClose={() => setEditing(null)} />}
    </SectionCard>
  );
}

function CapModal({ cap, keys, onClose }: { cap: SeriesCap | null; keys: Array<{ id: string; name: string }>; onClose: () => void }) {
  const [scope, setScope] = useState<SeriesCapScope>(cap?.scope ?? 'metric');
  const [target, setTarget] = useState(cap?.target ?? '');
  const [maxSeries, setMaxSeries] = useState<number | null>(cap?.maxSeries ?? 10_000);
  const [policy, setPolicy] = useState<SeriesCapPolicy>(cap?.policy ?? 'aggregate');
  const [enabled, setEnabled] = useState(cap?.enabled ?? true);
  const save = useAction(
    () =>
      cap
        ? usageApi.updateCap(cap.id, { maxSeries: maxSeries ?? 1, policy, enabled })
        : usageApi.createCap({ scope, target: target.trim(), maxSeries: maxSeries ?? 1, policy, enabled }),
    { invalidate: [['usage', 'caps']], success: cap ? 'Series cap updated' : 'Series cap created', onSuccess: onClose },
  );
  const valid = Boolean(target.trim()) && (maxSeries ?? 0) >= 1;

  return (
    <Modal
      open
      onClose={onClose}
      title={cap ? 'Edit series cap' : 'New series cap'}
      description="Caps apply on every Opsvorn instance as series arrive; existing series keep flowing."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!valid} loading={save.isPending} onClick={() => save.mutate()}>
            {cap ? 'Save' : 'Create cap'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Scope">
          <SegmentedControl
            value={scope}
            onChange={(s) => {
              if (cap) return;
              setScope(s);
              setTarget('');
            }}
            options={[
              { value: 'metric', label: 'One metric' },
              { value: 'key', label: 'One ingest key' },
            ]}
          />
        </Field>
        {scope === 'metric' ? (
          <Field label="Metric" hint="Series of this metric beyond the cap are limited, whatever key sends them.">
            <Input mono value={target} disabled={!!cap} onChange={(e) => setTarget(e.target.value)} placeholder="http.request.duration" />
          </Field>
        ) : (
          <Field label="Ingest key" hint="New custom series sent with this key are limited across all its metrics.">
            <Select
              value={target}
              disabled={!!cap}
              onChange={(e) => setTarget(e.target.value)}
              placeholder="Choose a key"
              options={[{ value: '*', label: 'Every key without its own cap' }, ...keys.map((k) => ({ value: k.id, label: k.name }))]}
            />
          </Field>
        )}
        <Field label="Maximum active series">
          <NumberInput value={maxSeries} onChange={setMaxSeries} min={1} step={1000} suffix="series" />
        </Field>
        <Field label="Over the cap">
          <SegmentedControl
            value={policy}
            onChange={setPolicy}
            options={[
              { value: 'aggregate', label: 'Fold into overflow' },
              { value: 'drop', label: 'Drop' },
            ]}
          />
          <p className="text-xs leading-relaxed text-zinc-500">
            {policy === 'aggregate'
              ? 'New series keep only their service and env tags plus overflow:true, so totals stay right while cardinality stops growing.'
              : 'Points of new series are refused. Totals of the metric will be missing them.'}
          </p>
        </Field>
        <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- configurations

function Configs() {
  const canAdmin = useCan('admin');
  const configs = useTagConfigs();
  const remove = useAction((metric: string) => usageApi.deleteTagConfig(metric), { invalidate: [['usage']], success: 'Configuration removed: every tag is indexed again' });
  const onRemove = async (c: MetricTagConfigRow) => {
    if (await confirmDialog({ title: `Remove the configuration of ${c.metric}?`, message: 'Every tag will be indexed again for new points, which raises its series count.', confirmLabel: 'Remove', danger: true }))
      remove.mutate(c.metric);
  };
  return (
    <SectionCard title="Tag configurations" icon={<ListChecks />} description="Metrics whose tags are limited to an allowlist or a blocklist (Metrics without Limits)." bodyClassName="p-0">
      <QueryState query={configs}>
        {(list) =>
          list.length ? (
            <Table>
              <THead>
                <TH>Metric</TH>
                <TH>Mode</TH>
                <TH>Tags</TH>
                <TH>Percentiles</TH>
                <TH className="text-right">Series</TH>
                <TH>Updated</TH>
                <TH />
              </THead>
              <tbody>
                {list.map((c) => (
                  <TR key={c.metric}>
                    <TD>
                      <Link to={metricHref(c.metric)} className="font-mono text-xs text-zinc-100 hover:text-accent-300">
                        {c.metric}
                      </Link>
                    </TD>
                    <TD>
                      <Badge tone={c.mode === 'allow' ? 'emerald' : 'rose'}>{c.mode === 'allow' ? 'allowlist' : 'blocklist'}</Badge>
                    </TD>
                    <TD>
                      <TagChips tags={c.tags} tone={c.mode === 'allow' ? 'emerald' : 'rose'} empty={c.mode === 'allow' ? 'no tags (stopped)' : '–'} />
                    </TD>
                    <TD className="text-xs text-zinc-400">{c.percentiles ? 'Kept' : 'Dropped'}</TD>
                    <TD className="tabular text-right text-xs whitespace-nowrap">
                      {c.seriesBefore !== null && c.seriesAfter !== null ? (
                        <>
                          <span className="text-zinc-400">{formatCompact(c.seriesBefore)}</span>
                          <span className="text-zinc-600"> → </span>
                          <span className="text-emerald-300">{formatCompact(c.seriesAfter)}</span>
                        </>
                      ) : (
                        '–'
                      )}
                    </TD>
                    <TD className="text-xs text-zinc-500">
                      <RelativeTime value={c.updatedAt} />
                    </TD>
                    <TD className="text-right whitespace-nowrap">
                      {canAdmin && (
                        <IconButton label="Remove configuration" size="sm" onClick={() => void onRemove(c)}>
                          <Trash2 />
                        </IconButton>
                      )}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact icon={<ListChecks />} title="No configurations" description="Every tag of every metric is indexed. Configure a metric from its detail page or apply a recommendation." />
          )
        }
      </QueryState>
    </SectionCard>
  );
}
