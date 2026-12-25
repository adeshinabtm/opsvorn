// Metrics summary (/metrics/summary): searchable catalog of every metric with a detail drawer
// (metadata editor, tags and top values, a sparkline) and links into the explorer.
import { ArrowUpRight, Group, Search, Server, Tag } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { COMMON_METRIC_UNITS, formatMetricValue, unitLabel, type MetricDetail } from '@shared/metrics';
import { formatTagValue, tryParseTagFilter } from '@shared/metrics-query';
import { METRIC_KINDS, type MetricKind } from '@shared/telemetry';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, SearchInput, Select, Textarea } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useMetricCatalog, useMetricDetail, useMetricQuery, useUpdateMetricMetadata } from './api';
import { MetricsHeader, MetricTypeBadge, commonUnit, useChartScale } from './parts';
import { explorerLink } from './state';
import { GeneratedMetricBadge } from '../generated-metrics/links';

export default function Summary() {
  useDocumentTitle('Metrics summary');
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState(params.get('q') ?? '');
  const [tag, setTag] = useState(params.get('tag') ?? '');
  const dq = useDebounced(q.trim(), 250);
  const dtag = useDebounced(tag.trim(), 300);
  const tagCheck = useMemo(() => (dtag ? tryParseTagFilter(dtag) : null), [dtag]);
  const tagValid = !tagCheck || tagCheck.ok;
  const catalog = useMetricCatalog(dq, tagValid ? dtag : '');
  const selected = params.get('metric');

  useEffect(() => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (dq) next.set('q', dq);
        else next.delete('q');
        if (dtag) next.set('tag', dtag);
        else next.delete('tag');
        return next;
      },
      { replace: true },
    );
  }, [dq, dtag, setParams]);

  const open = (name: string | null) =>
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (name) next.set('metric', name);
      else next.delete('metric');
      return next;
    });

  const rows = useMemo(() => catalog.data?.pages.flatMap((p) => p.metrics) ?? [], [catalog.data]);

  return (
    <>
      <MetricsHeader tab="summary" description="Every metric reporting to Opsvorn: its type, unit, cardinality and tags. Open one to edit its metadata or graph it." />
      <Card>
        <div className="flex flex-wrap items-start gap-2 border-b border-zinc-800/70 p-3">
          <SearchInput value={q} onChange={setQ} placeholder="Search metric names (globs like http.* work)" className="sm:w-80" />
          <div className="flex flex-col gap-1">
            <Input
              inputSize="md"
              mono
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              leading={<Tag />}
              placeholder="Filter by tags, e.g. env:prod, service:web*"
              aria-invalid={!tagValid}
              className="w-96"
            />
            {tagCheck && !tagCheck.ok && <span className="text-[11px] text-rose-300">{tagCheck.error}</span>}
          </div>
          <div className="ml-auto self-center text-xs text-zinc-500">
            {catalog.isFetching && !catalog.isFetchingNextPage ? 'Searching…' : `${rows.length}${catalog.hasNextPage ? '+' : ''} metrics`}
          </div>
        </div>
        {catalog.error && !rows.length ? (
          <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />
        ) : catalog.isLoading ? (
          <LoadingState />
        ) : rows.length === 0 ? (
          <EmptyState
            compact
            icon={<Search />}
            title={dq || dtag ? 'No metric matches' : 'No metrics yet'}
            description={
              dq || dtag
                ? 'Try a shorter name, a glob such as http.*, or remove the tag filter.'
                : 'Send metrics over OpenTelemetry (OTLP), the Datadog API, StatsD or Prometheus remote write and they appear here.'
            }
          />
        ) : (
          <>
            <Table>
              <THead>
                <TH>Metric</TH>
                <TH>Type</TH>
                <TH>Unit</TH>
                <TH className="text-right">Series</TH>
                <TH className="text-right">Hosts</TH>
                <TH>Tag keys</TH>
                <TH>Last seen</TH>
              </THead>
              <tbody>
                {rows.map((m) => (
                  <TR key={m.name} onClick={() => open(m.name)} selected={selected === m.name}>
                    <TD className="max-w-[26rem]">
                      <div className="flex min-w-0 items-center gap-2">
                        <div className="truncate font-mono text-xs text-zinc-100">{m.name}</div>
                        <GeneratedMetricBadge name={m.name} />
                      </div>
                      {m.description && <div className="mt-0.5 truncate text-[11px] text-zinc-500">{m.description}</div>}
                    </TD>
                    <TD>
                      <MetricTypeBadge type={m.type} />
                    </TD>
                    <TD className="text-xs text-zinc-400">{m.unit ? (unitLabel(m.unit) ?? m.unit) : <span className="text-zinc-600">—</span>}</TD>
                    <TD className="text-right font-mono text-xs text-zinc-300 tabular-nums">{formatNumber(m.series)}</TD>
                    <TD className="text-right font-mono text-xs text-zinc-300 tabular-nums">{formatNumber(m.hosts)}</TD>
                    <TD className="max-w-[22rem]">
                      <div className="flex flex-wrap gap-1">
                        {m.tagKeys.slice(0, 5).map((k) => (
                          <span key={k} className="rounded bg-zinc-800/70 px-1.5 py-px font-mono text-[10px] text-zinc-400">
                            {k}
                          </span>
                        ))}
                        {m.tagKeys.length > 5 && <span className="px-1 text-[10px] text-zinc-500">+{m.tagKeys.length - 5}</span>}
                      </div>
                    </TD>
                    <TD className="text-xs text-zinc-400">
                      <RelativeTime value={m.lastSeen} />
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
            {catalog.hasNextPage && (
              <div className="flex justify-center border-t border-zinc-800/70 p-3">
                <Button size="sm" variant="subtle" loading={catalog.isFetchingNextPage} onClick={() => void catalog.fetchNextPage()}>
                  Load more
                </Button>
              </div>
            )}
          </>
        )}
      </Card>
      <MetricDrawer name={selected} onClose={() => open(null)} />
    </>
  );
}

function MetricDrawer({ name, onClose }: { name: string | null; onClose: () => void }) {
  const detail = useMetricDetail(name);
  const d = detail.data;
  return (
    <Drawer
      open={Boolean(name)}
      onClose={onClose}
      size="lg"
      title={<span className="font-mono text-sm break-all">{name}</span>}
      description={d ? d.description || 'No description' : undefined}
      footer={
        name && (
          <>
            <ButtonLink size="sm" variant="ghost" to={explorerLink(`${name}{*}`, { t: '1d' })}>
              Explore last day
            </ButtonLink>
            <ButtonLink size="sm" variant="primary" icon={<ArrowUpRight />} to={explorerLink(`${name}{*}`)}>
              Open in explorer
            </ButtonLink>
          </>
        )
      }
    >
      {detail.error ? (
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      ) : !d ? (
        <LoadingState />
      ) : (
        <div className="flex flex-col gap-6">
          <GeneratedMetricBadge name={d.name} link />
          <Sparkline name={d.name} />
          <DescriptionList
            items={[
              ['Type', <MetricTypeBadge key="t" type={d.type} />],
              ['Unit', d.unit ? `${d.unit}${unitLabel(d.unit) && unitLabel(d.unit) !== d.unit ? ` (${unitLabel(d.unit)})` : ''}` : <span className="text-zinc-500">none</span>],
              ['Series', `${formatNumber(d.activeSeries)} active in the last hour · ${formatNumber(d.series)} total`],
              ['Hosts', formatNumber(d.hosts)],
              ['Ingest rate', `${formatMetricValue(d.samplesPerMinute, null)} samples/min · ${formatMetricValue(d.pointsPerMinute, null)} points/min`],
              ['First seen', d.firstSeen ? formatDateTime(d.firstSeen, { year: 'numeric' }) : '—'],
              ['Last seen', <RelativeTime key="l" value={d.lastSeen} />],
            ]}
          />
          <TagSummary detail={d} />
          <MetadataEditor detail={d} />
        </div>
      )}
    </Drawer>
  );
}

function Sparkline({ name }: { name: string }) {
  const [range] = useState(() => {
    const to = Date.now();
    return { from: to - 3_600_000, to };
  });
  const q = useMetricQuery({ query: `${name}{*}`, from: range.from, to: range.to });
  const series = useMemo(() => (q.data?.series ?? []).map((s) => ({ key: s.id, label: s.label, points: s.points })), [q.data]);
  const chart = useChartScale(series, commonUnit(q.data?.series ?? []));
  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-3 text-xs">
        <span className="font-medium text-zinc-300">
          Last hour
          {chart.caption && <span className="ml-1.5 font-normal text-zinc-500">· {chart.caption}</span>}
        </span>
        <span className="truncate font-mono text-[11px] text-zinc-500">{name}{'{*}'}</span>
      </div>
      <TimeseriesChart
        height={150}
        type="area"
        from={range.from}
        to={range.to}
        legend="none"
        loading={q.isLoading}
        format={chart.format}
        series={chart.series}
        emptyLabel={q.error ? 'Could not load the graph' : 'No data in the last hour'}
      />
    </div>
  );
}

function TagSummary({ detail }: { detail: MetricDetail }) {
  if (!detail.tags.length)
    return (
      <section>
        <h3 className="mb-2 text-xs font-semibold text-zinc-300">Tags</h3>
        <p className="text-xs text-zinc-500">This metric has no tags.</p>
      </section>
    );
  return (
    <section>
      <h3 className="mb-2 text-xs font-semibold text-zinc-300">
        Tags <span className="font-normal text-zinc-500">· top values by series</span>
      </h3>
      <div className="flex flex-col divide-y divide-zinc-800/60 rounded-lg border border-zinc-800/70">
        {detail.tags.map((t) => (
          <div key={t.key} className="flex items-start gap-3 px-3 py-2">
            <div className="flex w-36 shrink-0 items-center gap-1.5 pt-0.5">
              {t.key === 'host' ? <Server className="size-3 text-zinc-500" /> : <Tag className="size-3 text-zinc-500" />}
              <span className="truncate font-mono text-xs text-zinc-200" title={t.key}>
                {t.key}
              </span>
            </div>
            <div className="flex min-w-0 flex-1 flex-wrap gap-1">
              {t.values.map((v) => (
                <Link
                  key={v.value}
                  to={explorerLink(`${detail.name}{${t.key}:${formatTagValue(v.value)}}`)}
                  title={`${v.series} series — graph only ${t.key}:${v.value}`}
                  className="inline-flex max-w-full items-center gap-1 rounded bg-zinc-800/70 px-1.5 py-px font-mono text-[11px] text-zinc-300 hover:bg-accent-500/15 hover:text-accent-200"
                >
                  <span className="truncate">{v.value}</span>
                  <span className="text-[10px] text-zinc-500">{v.series}</span>
                </Link>
              ))}
              {t.distinct > t.values.length && <span className="px-1 py-px text-[11px] text-zinc-500">+{formatNumber(t.distinct - t.values.length)} more</span>}
            </div>
            <Link
              to={explorerLink(`${detail.name}{*} by {${t.key}}`)}
              title={`Graph by ${t.key}`}
              className="mt-0.5 shrink-0 rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
            >
              <Group className="size-3.5" />
            </Link>
          </div>
        ))}
      </div>
    </section>
  );
}

function MetadataEditor({ detail }: { detail: MetricDetail }) {
  const admin = useCan('admin');
  const [type, setType] = useState<MetricKind>(detail.type);
  const [unit, setUnit] = useState(detail.unit ?? '');
  const [description, setDescription] = useState(detail.description ?? '');
  useEffect(() => {
    setType(detail.type);
    setUnit(detail.unit ?? '');
    setDescription(detail.description ?? '');
  }, [detail.name, detail.type, detail.unit, detail.description]);
  const save = useUpdateMetricMetadata(detail.name);
  const dirty = type !== detail.type || unit.trim() !== (detail.unit ?? '') || description.trim() !== (detail.description ?? '');
  if (!admin)
    return (
      <section>
        <h3 className="mb-1 text-xs font-semibold text-zinc-300">Metadata</h3>
        <p className="text-xs text-zinc-500">Admins can edit this metric's type, unit and description.</p>
      </section>
    );
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-zinc-800/70 p-3">
      <div>
        <h3 className="text-xs font-semibold text-zinc-300">Metadata</h3>
        <p className="mt-0.5 text-[11px] text-zinc-500">The unit drives axis formatting in graphs; the type picks the default aggregation (sum for counts, avg otherwise).</p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Type">
          <Select inputSize="sm" value={type} onChange={(e) => setType(e.target.value as MetricKind)} options={METRIC_KINDS.map((k) => ({ value: k, label: k }))} />
        </Field>
        <Field label="Unit" hint={unit && !unitLabel(unit) ? 'Custom unit: shown as-is' : undefined}>
          <Input inputSize="sm" mono list="opsvorn-metric-units" value={unit} maxLength={60} placeholder="e.g. millisecond" onChange={(e) => setUnit(e.target.value)} />
          <datalist id="opsvorn-metric-units">
            {COMMON_METRIC_UNITS.map((u) => (
              <option key={u} value={u} />
            ))}
          </datalist>
        </Field>
      </div>
      <Field label="Description">
        <Textarea rows={2} maxLength={1000} value={description} placeholder="What this metric measures" onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <div className="flex items-center justify-end gap-2">
        {dirty && (
          <Badge tone="amber" className="mr-auto">
            Unsaved changes
          </Badge>
        )}
        <Button
          size="sm"
          variant="primary"
          disabled={!dirty}
          loading={save.isPending}
          onClick={() => save.mutate({ type, unit: unit.trim() || null, description: description.trim() || null })}
        >
          Save metadata
        </Button>
      </div>
    </section>
  );
}
