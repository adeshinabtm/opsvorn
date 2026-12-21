import { clsx } from 'clsx';
import { ArrowDownToLine, Boxes, Lightbulb, Moon, PiggyBank, Scissors, Settings2, Split, Tag, Wallet } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { GpuCostReport, GpuCostRow, GpuGroupBy, GpuRecommendationKind } from '@shared/gpu';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, ButtonLink } from '../../components/ui';
import { formatDateTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { deviceHref, useGpuCost } from './api';
import { GPU_DESCRIPTION, GPU_ICON, GpuNav, hours, money, pct, UtilBar } from './parts';

const RANGES = [
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
];

const GROUPS: Array<{ value: GpuGroupBy; label: string; empty: string }> = [
  { value: 'team', label: 'Team', empty: 'No team' },
  { value: 'namespace', label: 'Namespace', empty: 'No namespace' },
  { value: 'model', label: 'Model', empty: 'Unknown model' },
  { value: 'workload', label: 'Workload', empty: 'Unallocated' },
  { value: 'job', label: 'Job', empty: 'Not in a job' },
  { value: 'node_pool', label: 'Node pool', empty: 'No node pool' },
  { value: 'host', label: 'Host', empty: 'Unknown host' },
  { value: 'gpu', label: 'GPU', empty: 'Unknown GPU' },
];

const REC_ICON: Record<GpuRecommendationKind, ReactNode> = {
  'release-idle': <Moon className="size-4" />,
  'scale-to-zero': <ArrowDownToLine className="size-4" />,
  consolidate: <Boxes className="size-4" />,
  'smaller-gpu': <Scissors className="size-4" />,
  mig: <Split className="size-4" />,
};

const SEGMENTS = [
  { key: 'busy', label: 'Busy', className: 'bg-emerald-400/80' },
  { key: 'underused', label: 'Underused', className: 'bg-amber-300/80' },
  { key: 'idle', label: 'Allocated but idle', className: 'bg-rose-400/80' },
  { key: 'unallocated', label: 'Unallocated', className: 'bg-zinc-500/70' },
] as const;

function split(r: GpuCostRow) {
  const busy = Math.max(0, r.costUsd - r.idleCostUsd - r.underusedCostUsd - r.unallocatedCostUsd);
  return { busy, underused: r.underusedCostUsd, idle: r.idleCostUsd, unallocated: r.unallocatedCostUsd };
}

function CostBar({ row, currency, className }: { row: GpuCostRow; currency: string; className?: string }) {
  const parts = split(row);
  const total = row.costUsd || 1;
  return (
    <div className={clsx('flex h-2.5 overflow-hidden rounded-full bg-zinc-800', className)}>
      {SEGMENTS.map((s) =>
        parts[s.key] > 0 ? <div key={s.key} className={s.className} style={{ width: `${(100 * parts[s.key]) / total}%` }} title={`${s.label}: ${money(parts[s.key], currency)}`} /> : null,
      )}
    </div>
  );
}

export default function Cost() {
  useDocumentTitle('GPU cost');
  const [params, setParams] = useSearchParams();
  const range = RANGES.some((r) => r.value === params.get('range')) ? params.get('range')! : '7d';
  const groupBy = (GROUPS.some((g) => g.value === params.get('by')) ? params.get('by') : 'team') as GpuGroupBy;
  const set = (k: string, v: string, fallback: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (v === fallback) next.delete(k);
        else next.set(k, v);
        return next;
      },
      { replace: true },
    );
  const cost = useGpuCost({ range, groupBy });
  const r = cost.data;

  return (
    <>
      <PageHeader
        icon={GPU_ICON}
        title="GPU monitoring"
        description={GPU_DESCRIPTION}
        actions={<SegmentedControl<string> size="sm" value={range} onChange={(v) => set('range', v, '7d')} options={RANGES} />}
      />
      <GpuNav />
      {cost.isLoading ? (
        <LoadingState />
      ) : cost.error ? (
        <ErrorState error={cost.error} onRetry={() => void cost.refetch()} />
      ) : !r || r.totals.gpuHours === 0 ? (
        <EmptyState icon={<Wallet />} title="No GPU usage in this period" description="Cost is computed from GPU samples in 5-minute buckets at the prices under Settings. Connect DCGM or nvidia-smi to start." />
      ) : (
        <CostBody report={r} groupBy={groupBy} onGroupBy={(v) => set('by', v, 'team')} />
      )}
    </>
  );
}

function CostBody({ report: r, groupBy, onGroupBy }: { report: GpuCostReport; groupBy: GpuGroupBy; onGroupBy: (v: GpuGroupBy) => void }) {
  const cur = r.currency;
  const t = r.totals;
  const savings = r.recommendations.reduce((a, x) => a + x.monthlySavings, 0);
  const group = GROUPS.find((g) => g.value === groupBy)!;
  const priceLabel = useMemo(() => new Map(r.prices.map((p) => [p.model, p.label])), [r.prices]);
  const label = (key: string) => {
    if (!key) return <span className="text-zinc-500 italic">{group.empty}</span>;
    if (groupBy === 'model') return priceLabel.get(key) ?? key;
    if (groupBy === 'gpu')
      return (
        <Link to={deviceHref(key)} className="font-mono text-xs text-accent-300 hover:text-accent-200">
          {key}
        </Link>
      );
    return key;
  };
  const days = r.hours / 24;

  return (
    <>
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="GPU spend" value={money(t.costUsd, cur)} sub={`${hours(t.gpuHours)} over ${days >= 1 ? pluralize(Math.round(days), 'day') : pluralize(Math.round(r.hours), 'hour')}`} icon={<Wallet />} />
        <Stat label="Allocated but idle" value={money(t.idleCostUsd, cur)} sub={`${money(r.idleCostPerDay, cur)} per day`} icon={<Moon />} tone={t.idleCostUsd > 0 ? 'rose' : 'neutral'} />
        <Stat label="Underused" value={money(t.underusedCostUsd, cur)} sub={`${money(r.underusedCostPerDay, cur)} per day`} icon={<Scissors />} tone={t.underusedCostUsd > 0 ? 'amber' : 'neutral'} />
        <Stat label="Unallocated" value={money(t.unallocatedCostUsd, cur)} sub={hours(t.unallocatedHours)} icon={<Boxes />} />
        <Stat label="Waste" value={pct(t.wastePct)} sub="idle and underused share" icon={<Tag />} tone={t.wastePct >= 30 ? 'rose' : t.wastePct >= 15 ? 'amber' : 'emerald'} />
        <Stat label="Potential savings" value={money(savings, cur)} sub="per month, from the recommendations" icon={<PiggyBank />} tone={savings > 0 ? 'emerald' : 'neutral'} />
      </div>

      <SectionCard
        title="Where the money goes"
        description={`Idle: allocated with utilization under ${r.thresholds.idleUtilPct}%. Underused: allocated with SM activity under ${r.thresholds.underusedSmPct}%. ${formatDateTime(r.from)} to ${formatDateTime(r.to)}.`}
        className="mb-5"
      >
        <CostBar row={t} currency={cur} className="h-3.5" />
        <div className="mt-3 flex flex-wrap gap-x-6 gap-y-2 text-xs">
          {SEGMENTS.map((s) => (
            <span key={s.key} className="flex items-center gap-1.5 text-zinc-400">
              <span className={clsx('size-2.5 rounded-sm', s.className)} />
              {s.label}
              <span className="tabular text-zinc-200">{money(split(t)[s.key], cur)}</span>
            </span>
          ))}
        </div>
      </SectionCard>

      {r.recommendations.length > 0 && (
        <SectionCard title="Recommendations" description="Estimated at the configured prices; savings are per 30 days." icon={<Lightbulb />} className="mb-5" bodyClassName="divide-y divide-zinc-800/70">
          {r.recommendations.map((x) => (
            <div key={x.id} className="flex items-start gap-3 px-4 py-3">
              <span className="mt-0.5 text-accent-300">{REC_ICON[x.kind]}</span>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-zinc-100">{x.title}</div>
                <div className="mt-0.5 text-xs text-zinc-400">{x.detail}</div>
              </div>
              <div className="shrink-0 text-right">
                <div className="tabular text-sm font-medium text-emerald-300">{money(x.monthlySavings, cur)}/mo</div>
                <div className="mt-0.5 flex items-center justify-end gap-1.5 text-[11px] text-zinc-500">
                  {x.gpus} GPU{x.gpus === 1 ? '' : 's'}
                  <Badge tone={x.confidence === 'high' ? 'emerald' : x.confidence === 'medium' ? 'amber' : 'slate'}>{x.confidence}</Badge>
                </div>
              </div>
            </div>
          ))}
        </SectionCard>
      )}

      <SectionCard
        title="Breakdown"
        icon={<Wallet />}
        bodyClassName=""
        className="mb-5"
        actions={<SegmentedControl<GpuGroupBy> size="sm" value={groupBy} onChange={onGroupBy} options={GROUPS.map((g) => ({ value: g.value, label: g.label }))} />}
      >
        <Table>
          <THead>
            <TH>{group.label}</TH>
            <TH className="text-right">GPUs</TH>
            <TH className="text-right">GPU hours</TH>
            <TH>Avg utilization</TH>
            <TH className="text-right">Cost</TH>
            <TH className="w-40">Split</TH>
            <TH className="text-right">Idle</TH>
            <TH className="text-right">Underused</TH>
            <TH className="text-right">Waste</TH>
          </THead>
          <tbody>
            {r.rows.map((row) => (
              <TR key={row.key || '(none)'}>
                <TD className="max-w-72 truncate text-zinc-100">{label(row.key)}</TD>
                <TD className="tabular text-right text-zinc-300">{row.gpus}</TD>
                <TD className="tabular text-right text-zinc-300">{hours(row.gpuHours)}</TD>
                <TD>
                  <UtilBar value={row.avgUtil} />
                </TD>
                <TD className="tabular text-right text-zinc-100">{money(row.costUsd, cur)}</TD>
                <TD>
                  <CostBar row={row} currency={cur} />
                </TD>
                <TD className={clsx('tabular text-right', row.idleCostUsd > 0 ? 'text-rose-300' : 'text-zinc-500')}>{money(row.idleCostUsd, cur)}</TD>
                <TD className={clsx('tabular text-right', row.underusedCostUsd > 0 ? 'text-amber-300' : 'text-zinc-500')}>{money(row.underusedCostUsd, cur)}</TD>
                <TD className={clsx('tabular text-right', row.wastePct >= 30 ? 'text-rose-300' : 'text-zinc-300')}>{pct(row.wastePct)}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      </SectionCard>

      <SectionCard
        title="Prices"
        description="Built-in prices are public on-demand estimates. Set your negotiated or amortized rates under Settings."
        icon={<Tag />}
        bodyClassName=""
        actions={
          <ButtonLink to="/gpu/settings#prices" size="sm" variant="secondary" icon={<Settings2 className="size-3.5" />}>
            Edit prices
          </ButtonLink>
        }
      >
        <Table>
          <THead>
            <TH>Model</TH>
            <TH className="text-right">Memory</TH>
            <TH className="text-right">Per GPU-hour</TH>
            <TH>Source</TH>
          </THead>
          <tbody>
            {r.prices.map((p) => (
              <TR key={p.model}>
                <TD className="text-zinc-100">{p.label}</TD>
                <TD className="tabular text-right text-zinc-400">{p.memoryGb ? `${p.memoryGb} GB` : '—'}</TD>
                <TD className="tabular text-right text-zinc-100">{money(p.hourly, cur)}</TD>
                <TD>{p.source === 'custom' ? <Badge tone="accent">Custom</Badge> : <Badge tone="slate">Estimate</Badge>}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      </SectionCard>
    </>
  );
}
