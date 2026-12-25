import { clsx } from 'clsx';
import { AlertTriangle, Database, Gauge, Layers, Search, Server, Sparkles, Tag, Wand2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from 'recharts';
import { formatCompact, type MetricDetail, type MetricTagMode, type TagConfigPreview } from '@shared/metering';
import { useQuery } from '@tanstack/react-query';
import { AXIS_PROPS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, PageHeader, QueryState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, SegmentedControl, Toggle } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { lineColor } from '../../lib/colors';
import { confirmDialog } from '../../lib/confirm';
import { formatDate, formatDateTime, formatNumber, pluralize, countOf } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useMeteringSettings, useMetricDetail, usageApi } from './api';
import { TagChips } from './Metrics';
import { money, UsageNav } from './parts';

export default function UsageMetricDetail() {
  const [params] = useSearchParams();
  const metric = params.get('metric') ?? '';
  useDocumentTitle(metric ? `${metric} · Metrics without Limits` : 'Metric');
  const detail = useMetricDetail(metric);
  const settings = useMeteringSettings();
  const currency = settings.data?.currency ?? 'USD';

  if (!metric) {
    return <EmptyState icon={<Search />} title="No metric selected" description="Pick a metric in the cardinality explorer." action={<Link to="/usage/metrics">Open the explorer</Link>} />;
  }

  return (
    <div>
      <PageHeader
        back={{ to: '/usage/metrics', label: 'Metrics without Limits' }}
        title={<span className="font-mono">{metric}</span>}
        icon={<Layers />}
        description="Cardinality, who sends it, who uses it, and which tags stay indexed."
        meta={
          detail.data && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone={detail.data.custom ? 'violet' : 'slate'}>{detail.data.custom ? 'custom metric' : 'integration metric'}</Badge>
              {detail.data.type && <Badge tone="neutral">{detail.data.type}</Badge>}
              {detail.data.config && <Badge tone="accent">{detail.data.config.mode === 'allow' ? 'allowlist' : 'blocklist'} configured</Badge>}
            </div>
          )
        }
        actions={
          <Link to={`/metrics/summary?q=${encodeURIComponent(metric)}`} className="text-xs text-zinc-400 hover:text-zinc-100">
            Metric summary
          </Link>
        }
      />
      <UsageNav />
      <QueryState query={detail}>{(d) => <DetailBody d={d} currency={currency} />}</QueryState>
    </div>
  );
}

function DetailBody({ d, currency }: { d: MetricDetail; currency: string }) {
  return (
    <div className="flex flex-col gap-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Active series (24h)" value={formatNumber(d.series)} icon={<Layers />} />
        <Stat label="New series (24h)" value={formatNumber(d.newSeries)} icon={<Sparkles />} tone={d.series > 0 && d.newSeries / d.series > 0.5 && d.newSeries > 100 ? 'amber' : 'neutral'} />
        <Stat label="Hosts" value={formatNumber(d.hosts)} icon={<Server />} />
        <Stat
          label="Queries (30d)"
          value={formatNumber(d.queries30d)}
          icon={<Search />}
          tone={d.queries30d === 0 && d.refs.length === 0 ? 'amber' : 'neutral'}
          sub={d.lastQueriedAt ? `Last ${formatDateTime(d.lastQueriedAt)}` : 'Not queried recently'}
        />
        <Stat label="Monthly cost" value={d.custom ? money(d.monthlyCost, currency) : 'Included'} icon={<Gauge />} sub={d.custom ? 'At the custom metric price' : 'Integration metrics are not billed per series'} />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <SectionCard title="Series growth" icon={<Layers />} description="Active and new series per day.">
          <GrowthChart growth={d.growth} />
        </SectionCard>
        <TagEditor d={d} currency={currency} />
      </div>

      <SectionCard title="Tag keys" icon={<Tag />} description="Distinct values per tag over the last day, and how often queries filtered or grouped by each." bodyClassName="p-0">
        {d.tagKeys.length ? (
          <Table>
            <THead>
              <TH>Tag</TH>
              <TH className="text-right">Values</TH>
              <TH>Indexed</TH>
              <TH className="text-right">Queried (30d)</TH>
              <TH>Top values</TH>
            </THead>
            <tbody>
              {d.tagKeys.map((t) => (
                <TR key={t.key}>
                  <TD className="font-mono text-xs text-zinc-100">{t.key}</TD>
                  <TD className={clsx('tabular text-right', t.values > 1000 ? 'text-amber-300' : 'text-zinc-200')}>{formatNumber(t.values)}</TD>
                  <TD>{t.indexed ? <Badge tone="emerald">indexed</Badge> : <Badge tone="slate">not indexed</Badge>}</TD>
                  <TD className={clsx('tabular text-right', t.queried ? 'text-zinc-200' : 'text-zinc-500')}>{formatNumber(t.queried)}</TD>
                  <TD>
                    <div className="flex max-w-xl flex-wrap gap-1">
                      {t.topValues.slice(0, 5).map((v) => (
                        <span key={v.value} className="rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
                          {v.value} <span className="text-zinc-500">{formatCompact(v.series)}</span>
                        </span>
                      ))}
                    </div>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState compact icon={<Tag />} title="No tags" description="This metric has no active series with tags." />
        )}
      </SectionCard>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        <SectionCard title="Sent by" icon={<Database />} description="Ingest keys over the last 7 days (sampled).">
          {d.keys.length ? (
            <div className="flex flex-col gap-2">
              {d.keys.map((k) => (
                <div key={k.key} className="flex items-center justify-between gap-2 text-[13px]">
                  <span className="truncate text-zinc-200">{k.name || k.key}</span>
                  <span className="tabular text-xs text-zinc-500">{countOf(k.points, 'point')}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-zinc-500">No key-attributed writes recorded.</p>
          )}
        </SectionCard>
        <SectionCard title="Services" icon={<Server />} description="Active series per service tag.">
          {d.services.length ? (
            <div className="flex flex-col gap-2">
              {d.services.slice(0, 10).map((s) => (
                <div key={s.service} className="flex items-center justify-between gap-2 text-[13px]">
                  <span className={clsx('truncate', s.service ? 'text-zinc-200' : 'italic text-zinc-500')}>{s.service || 'No service tag'}</span>
                  <span className="tabular text-xs text-zinc-500">{formatNumber(s.series)} series</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-zinc-500">No service tags.</p>
          )}
        </SectionCard>
        <SectionCard title="Used by" icon={<Search />} description="Dashboards and monitors that query this metric.">
          {d.refs.length ? (
            <div className="flex flex-col gap-2.5">
              {d.refs.map((r) => (
                <div key={`${r.kind}-${r.id}`} className="text-[13px]">
                  <div className="flex items-center gap-2">
                    <Badge tone={r.kind === 'dashboard' ? 'sky' : 'violet'}>{r.kind}</Badge>
                    <Link to={r.kind === 'dashboard' ? `/dashboards/${r.id}` : `/monitors/${r.id}`} className="truncate text-zinc-200 hover:text-accent-300">
                      {r.name}
                    </Link>
                  </div>
                  {r.tags.length > 0 && <div className="mt-1 pl-1 font-mono text-[11px] text-zinc-500">by {r.tags.join(', ')}</div>}
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-zinc-500">No dashboard or monitor references it.</p>
          )}
          {Object.keys(d.aggregations).length > 0 && (
            <div className="mt-3 border-t border-zinc-800/70 pt-3 text-xs text-zinc-500">
              Queried as{' '}
              {Object.entries(d.aggregations)
                .sort((a, b) => b[1] - a[1])
                .map(([a, n]) => `${a} (${formatNumber(n)})`)
                .join(', ')}
            </div>
          )}
        </SectionCard>
      </div>
    </div>
  );
}

function GrowthChart({ growth }: { growth: MetricDetail['growth'] }) {
  if (growth.length < 2) return <p className="py-10 text-center text-xs text-zinc-500">Growth appears after a few daily snapshots.</p>;
  return (
    <div className="h-56 w-full min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={growth} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="day" {...AXIS_PROPS} tickFormatter={(v: string) => formatDate(`${v}T12:00:00Z`)} minTickGap={28} />
          <YAxis {...AXIS_PROPS} width={48} tickFormatter={(v: number) => formatCompact(v)} />
          <Tooltip content={(p: TooltipContentProps) => <ChartTooltip props={p} format={(v) => formatNumber(v)} title={(l) => formatDate(`${String(l)}T12:00:00Z`)} />} />
          <Area dataKey="series" name="Active series" type="monotone" stroke="#818cf8" fill="#818cf8" fillOpacity={0.18} strokeWidth={1.75} isAnimationActive={false} />
          <Area dataKey="newSeries" name="New series" type="monotone" stroke={lineColor('#fbbf24')} fill="#fbbf24" fillOpacity={0.12} strokeWidth={1.5} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

// ---------------------------------------------------------------- Metrics without Limits editor

function TagEditor({ d, currency }: { d: MetricDetail; currency: string }) {
  const canAdmin = useCan('admin');
  const [mode, setMode] = useState<MetricTagMode>(d.config?.mode ?? 'allow');
  const [tags, setTags] = useState<string[]>(d.config?.tags ?? d.tagKeys.map((t) => t.key));
  const [percentiles, setPercentiles] = useState(d.config?.percentiles ?? true);
  useEffect(() => {
    setMode(d.config?.mode ?? 'allow');
    setTags(d.config?.tags ?? d.tagKeys.map((t) => t.key));
    setPercentiles(d.config?.percentiles ?? true);
  }, [d.metric, d.config?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const keys = useMemo(() => [...new Set([...d.tagKeys.map((t) => t.key), ...(d.config?.tags ?? [])])], [d]);
  const values = useMemo(() => new Map(d.tagKeys.map((t) => [t.key, t.values])), [d]);
  const input = useDebounced({ metric: d.metric, mode, tags: [...tags].sort(), percentiles }, 300);
  const preview = useQuery({ queryKey: ['usage', 'tag-preview', input], queryFn: () => usageApi.previewTagConfig(input), placeholderData: (p) => p });
  const dirty = !d.config || d.config.mode !== mode || d.config.percentiles !== percentiles || [...d.config.tags].sort().join() !== [...tags].sort().join();

  const save = useAction(() => usageApi.saveTagConfig({ metric: d.metric, mode, tags, percentiles }), {
    invalidate: [['usage']],
    success: (r) => `Saved: ${formatNumber(r.preview.seriesBefore)} → ${formatNumber(r.preview.seriesAfter)} series`,
  });
  const remove = useAction(() => usageApi.deleteTagConfig(d.metric), { invalidate: [['usage']], success: 'Configuration removed' });
  const recommend = useAction(() => usageApi.recommendations({ metric: d.metric, minSeries: 1 }), {
    onSuccess: (recs) => {
      const r = recs[0];
      if (!r) return;
      setMode('allow');
      setTags(r.keep);
    },
    success: (recs) => (recs[0] ? `Recommended: keep ${recs[0].keep.join(', ') || 'no tags'}` : 'Every tag is in use'),
  });

  const onSave = async (p: TagConfigPreview | undefined) => {
    if (p && (p.affected.some((a) => a.broken.length) || p.brokenQueryTags.length)) {
      const ok = await confirmDialog({
        title: 'Some queries use tags you are dropping',
        message: `${pluralize(p.affected.filter((a) => a.broken.length).length, 'dashboard or monitor')} and ${pluralize(p.brokenQueryTags.length, 'queried tag')} will see these series combined. Save anyway?`,
        confirmLabel: 'Save anyway',
        danger: true,
      });
      if (!ok) return;
    }
    save.mutate();
  };

  const toggleTag = (k: string, on: boolean) => setTags((t) => (on ? [...new Set([...t, k])] : t.filter((x) => x !== k)));
  const p = preview.data;

  return (
    <SectionCard
      title="Indexed tags"
      icon={<Wand2 />}
      description="Choose which tags stay queryable. Series are re-aggregated on write, so the count drops for new points right away."
      actions={
        canAdmin && (
          <Button size="xs" variant="ghost" icon={<Wand2 />} loading={recommend.isPending} onClick={() => recommend.mutate()}>
            Recommend
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SegmentedControl
            size="sm"
            value={mode}
            onChange={setMode}
            options={[
              { value: 'allow', label: 'Keep only selected' },
              { value: 'block', label: 'Drop selected' },
            ]}
          />
          <Toggle size="sm" checked={percentiles} onChange={setPercentiles} label="Keep percentiles" />
        </div>
        <Field label={mode === 'allow' ? 'Tags to keep' : 'Tags to drop'} hint={mode === 'allow' && !tags.length ? 'No tags: the metric collapses to a single series.' : undefined}>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-3">
            {keys.map((k) => (
              <Checkbox
                key={k}
                checked={tags.includes(k)}
                onChange={(on) => toggleTag(k, on)}
                disabled={!canAdmin}
                label={
                  <span className="flex items-center gap-1.5">
                    <span className="font-mono text-xs">{k}</span>
                    <span className="tabular text-[11px] text-zinc-500">{formatCompact(values.get(k) ?? 0)}</span>
                  </span>
                }
              />
            ))}
          </div>
        </Field>

        <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
          {p ? (
            <div className={clsx('flex flex-col gap-2 transition-opacity', preview.isFetching && 'opacity-60')}>
              <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                <span className="tabular text-lg font-semibold text-zinc-50">
                  {formatNumber(p.seriesBefore)} <span className="text-zinc-600">→</span> <span className={p.saved > 0 ? 'text-emerald-300' : 'text-zinc-50'}>{formatNumber(p.seriesAfter)}</span>
                </span>
                <span className="text-xs text-zinc-400">series</span>
                {p.saved > 0 && (
                  <span className="text-xs text-emerald-300">
                    −{formatCompact(p.saved)} series · saves {money(p.savedCost, currency)}/mo
                  </span>
                )}
              </div>
              {p.dropped.length > 0 && (
                <div className="flex items-center gap-2 text-xs text-zinc-400">
                  <span className="shrink-0">Not indexed:</span>
                  <TagChips tags={p.dropped} tone="rose" max={8} />
                </div>
              )}
              {p.affected.filter((a) => a.broken.length).length > 0 && (
                <div className="flex flex-col gap-1 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs text-amber-200">
                  <div className="flex items-center gap-1.5 font-medium">
                    <AlertTriangle className="size-3.5" /> Used by dashboards or monitors
                  </div>
                  {p.affected
                    .filter((a) => a.broken.length)
                    .map((a) => (
                      <div key={`${a.kind}-${a.id}`} className="text-amber-200/80">
                        {a.kind} <span className="text-amber-100">{a.name}</span> uses <span className="font-mono">{a.broken.join(', ')}</span>
                      </div>
                    ))}
                </div>
              )}
              {p.brokenQueryTags.length > 0 && (
                <div className="text-xs text-amber-200/80">
                  Recent queries used{' '}
                  {p.brokenQueryTags.map((b, i) => (
                    <span key={b.tag}>
                      {i > 0 && ', '}
                      <span className="font-mono text-amber-100">{b.tag}</span> ({formatNumber(b.queries)})
                    </span>
                  ))}
                </div>
              )}
            </div>
          ) : preview.isError ? (
            <p className="text-xs text-rose-300">Preview unavailable.</p>
          ) : (
            <p className="text-xs text-zinc-500">Calculating the effect…</p>
          )}
        </div>

        {canAdmin && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-zinc-500">{d.config ? `Configured ${formatDate(d.config.updatedAt)}` : 'Every tag is indexed today.'}</span>
            <div className="flex gap-2">
              {d.config && (
                <Button
                  size="sm"
                  variant="ghost"
                  loading={remove.isPending}
                  onClick={async () => {
                    if (await confirmDialog({ title: 'Index every tag again?', message: 'The series count grows back as new points arrive.', confirmLabel: 'Remove configuration', danger: true })) remove.mutate();
                  }}
                >
                  Remove configuration
                </Button>
              )}
              <Button size="sm" variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => void onSave(p)}>
                Save configuration
              </Button>
            </div>
          </div>
        )}
      </div>
    </SectionCard>
  );
}

