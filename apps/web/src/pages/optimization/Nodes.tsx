import { clsx } from 'clsx';
import { Boxes, Server } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { displayCpu, displayMemory, type NodeInfo, type NodePool, type Resources } from '@shared/optimization';
import { EmptyState, ErrorState, LoadingState, PageHeader, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { Badge, Card } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useNodes, useOptSettings } from './api';
import { money, NODE_STATE_META, OptNav, PackingBar, pct, perMonth, PRICE_ORIGIN, RunNowButton, Savings } from './parts';

type StateFilter = NodeInfo['state'] | 'all';

const share = (part: number | null, whole: number | null) => (part === null || !whole ? null : part / whole);

export default function Nodes() {
  useDocumentTitle('Nodes · Optimization');
  const [params, setParams] = useSearchParams();
  const cluster = params.get('cluster') ?? '';
  const pool = params.get('pool') ?? '';
  const state = (params.get('state') as StateFilter | null) ?? 'all';
  const nodes = useNodes({ cluster: cluster || undefined, pool: pool || undefined });
  const target = (useOptSettings().data?.targetPackingPct ?? 75) / 100;
  const data = nodes.data;

  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (!v || v === 'all') next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  };

  const all = data?.nodes ?? [];
  const shown = state === 'all' ? all : all.filter((n) => n.state === state);
  const count = (s: NodeInfo['state']) => all.filter((n) => n.state === s).length;
  const clusters = [...new Set((data?.pools ?? []).map((p) => p.cluster).concat(all.map((n) => n.cluster)))].sort();
  const pools = [...new Set((data?.pools ?? []).filter((p) => !cluster || p.cluster === cluster).map((p) => p.pool))].sort();

  return (
    <>
      <PageHeader
        icon={<Server />}
        title="Nodes and pools"
        description="How well each node pool is packed with requests and how much of it is used. Idle nodes and pools that fit on fewer nodes are priced from your cloud bill when it has been imported."
        actions={<RunNowButton />}
      />
      <OptNav />
      {data ? (
        all.length === 0 && data.pools.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Server />}
              title="No node data"
              description="Node CPU and memory come from the OpenTelemetry kubeletstats receiver or Prometheus node metrics; capacity and instance types from kube-state-metrics or the Kubernetes integration."
            />
          </Card>
        ) : (
          <div className="space-y-5">
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {data.pools.map((p) => (
                <PoolCard key={`${p.cluster}/${p.pool}`} p={p} currency={data.currency} target={target} active={pool === p.pool} onPick={() => set({ cluster: p.cluster, pool: pool === p.pool ? null : p.pool })} />
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl<StateFilter>
                size="sm"
                value={state}
                onChange={(v) => set({ state: v })}
                options={[
                  { value: 'all', label: 'All', count: all.length },
                  { value: 'idle', label: 'Idle', count: count('idle') },
                  { value: 'underutilized', label: 'Underutilized', count: count('underutilized') },
                  { value: 'ok', label: 'Busy', count: count('ok') },
                  { value: 'unknown', label: 'Unknown', count: count('unknown') },
                ]}
              />
              <div className="ml-auto flex gap-2">
                <Select inputSize="sm" className="w-40" value={cluster} onChange={(e) => set({ cluster: e.target.value, pool: null })} placeholder="All clusters" options={clusters.map((c) => ({ value: c, label: c }))} />
                <Select inputSize="sm" className="w-40" value={pool} onChange={(e) => set({ pool: e.target.value })} placeholder="All pools" options={pools.map((p) => ({ value: p, label: p }))} />
              </div>
            </div>

            <Card>
              {shown.length ? (
                <Table>
                  <THead>
                    <TH>Node</TH>
                    <TH>Pool</TH>
                    <TH>State</TH>
                    <TH title="Requested (bar) and p95 used (blue) share of allocatable CPU">CPU</TH>
                    <TH title="Requested (bar) and p95 used (blue) share of allocatable memory">Memory</TH>
                    <TH>Pods</TH>
                    <TH className="text-right">Price</TH>
                    <TH>Suggestion</TH>
                  </THead>
                  <tbody>
                    {shown.map((n) => (
                      <NodeRow key={n.id} n={n} currency={data.currency} />
                    ))}
                  </tbody>
                </Table>
              ) : (
                <EmptyState compact title="No nodes match" description="Try another state, cluster or pool." />
              )}
            </Card>
          </div>
        )
      ) : nodes.error ? (
        <ErrorState error={nodes.error} onRetry={() => void nodes.refetch()} />
      ) : (
        <LoadingState />
      )}
    </>
  );
}

function PoolCard({ p, currency, target, active, onPick }: { p: NodePool; currency: string; target: number; active: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      onClick={onPick}
      className={clsx(
        'focus-ring cursor-pointer rounded-xl border bg-zinc-900/50 p-4 text-left transition-colors hover:border-zinc-700',
        active ? 'border-accent-500/60' : 'border-zinc-800',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Boxes className="size-4 shrink-0 text-zinc-500" />
            <span className="truncate font-medium text-zinc-100">{p.pool}</span>
            {p.idleNodes > 0 && <Badge tone="violet">{pluralize(p.idleNodes, 'idle node')}</Badge>}
          </div>
          <div className="mt-0.5 truncate text-[11px] text-zinc-500">
            {p.cluster} · {pluralize(p.nodes, 'node')} · {p.instanceTypes.join(', ') || 'unknown type'}
          </div>
        </div>
        <div className="text-right">
          <Savings value={p.savings} currency={currency} />
          <div className="tabular text-[11px] text-zinc-500">of {perMonth(p.monthlyCost, currency)}</div>
        </div>
      </div>
      <PackingBar className="mt-3" requested={p.packing} used={p.utilization} target={target} />
      <div className="mt-1.5 flex justify-between text-[11px] text-zinc-500">
        <span>
          {pct(p.packing)} requested · {pct(p.utilization)} used
        </span>
        <span>target {pct(target)}</span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 text-[11px] text-zinc-400">
        <Capacity label="CPU" requested={p.requested.cpu} allocatable={p.allocatable.cpu} format={displayCpu} />
        <Capacity label="Memory" requested={p.requested.memory} allocatable={p.allocatable.memory} format={displayMemory} />
      </div>
      {p.consolidation && <p className="mt-2 text-xs leading-relaxed text-emerald-200/90">{p.consolidation.message}</p>}
    </button>
  );
}

function Capacity({ label, requested, allocatable, format }: { label: string; requested: number | null; allocatable: number | null; format: (v: number | null) => string }) {
  return (
    <div>
      <span className="text-zinc-500">{label}</span> <span className="tabular">{format(requested)}</span>
      <span className="text-zinc-600"> / {format(allocatable)}</span>
    </div>
  );
}

function Usage({ kind, n }: { kind: keyof Resources; n: NodeInfo }) {
  const fmt = kind === 'cpu' ? displayCpu : displayMemory;
  const requested = share(n.requested[kind], n.allocatable[kind]);
  const used = share(n.used[kind], n.allocatable[kind]);
  return (
    <div className="w-36" title={`Requested ${fmt(n.requested[kind])}, used ${fmt(n.used[kind])} of ${fmt(n.allocatable[kind])}`}>
      <PackingBar requested={requested} used={used} />
      <div className="tabular mt-1 text-[11px] text-zinc-500">
        {pct(requested)} req · {pct(used)} used
      </div>
    </div>
  );
}

function NodeRow({ n, currency }: { n: NodeInfo; currency: string }) {
  const meta = NODE_STATE_META[n.state];
  const origin = n.priceSource ? PRICE_ORIGIN[n.priceSource] : null;
  return (
    <TR>
      <TD className="max-w-60">
        <div className="truncate font-mono text-xs text-zinc-100">{n.name}</div>
        <div className="truncate text-[11px] text-zinc-500">
          {[n.instanceType, n.zone ?? n.region, n.arch].filter(Boolean).join(' · ') || n.provider || '—'}
        </div>
      </TD>
      <TD className="whitespace-nowrap text-zinc-300">
        {n.pool}
        <div className="text-[11px] text-zinc-500">{n.cluster}</div>
      </TD>
      <TD>
        <Badge tone={meta.tone}>{meta.label}</Badge>
      </TD>
      <TD>
        <Usage kind="cpu" n={n} />
      </TD>
      <TD>
        <Usage kind="memory" n={n} />
      </TD>
      <TD className="tabular text-zinc-300">{n.pods}</TD>
      <TD className="text-right whitespace-nowrap">
        <div className="tabular text-zinc-200">{perMonth(n.monthlyCost, currency)}</div>
        <div className="text-[11px] text-zinc-500">
          {n.hourlyPrice !== null ? `${money(n.hourlyPrice, currency)}/h` : 'no price'}
          {origin && (
            <span title={origin.hint} className="ml-1 rounded bg-zinc-800 px-1 py-px text-[10px] text-zinc-400">
              {origin.label}
            </span>
          )}
        </div>
      </TD>
      <TD className="max-w-80">
        {n.suggestion ? (
          <div className="text-xs leading-relaxed">
            <div className="text-zinc-300">{n.suggestion.message}</div>
            {n.suggestion.monthlySavings > 0.5 && <Savings value={n.suggestion.monthlySavings} currency={currency} className="text-[11px]" />}
          </div>
        ) : (
          <span className="text-zinc-600">—</span>
        )}
      </TD>
    </TR>
  );
}
