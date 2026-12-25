import { clsx } from 'clsx';
import { Braces, Flame, Rows3 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useParams } from 'react-router';
import { hottestNode, nodeLabel, type DbmPlanDetail, type DbmPlanNode } from '@shared/dbm';
import { CodeBlock, CopyButton, ErrorState, LoadingState, PageHeader, SectionCard, Stat } from '../../components/data';
import { Badge, Button, Card } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useDbmPlan } from './api';
import { Ago, caption, queryPath, SqlBlock, useDbmLink } from './util';

export default function PlanView() {
  const { id } = useParams<{ id: string }>();
  const plan = useDbmPlan(id);
  const link = useDbmLink();
  useDocumentTitle('Execution plan · Database Monitoring');
  if (plan.isLoading) return <LoadingState />;
  if (plan.error || !plan.data) {
    return (
      <>
        <PageHeader title="Execution plan" back={{ to: link('/databases/queries'), label: 'Queries' }} />
        <Card>
          <ErrorState error={plan.error ?? new Error('Plan not found')} onRetry={() => void plan.refetch()} />
        </Card>
      </>
    );
  }
  return <PlanBody p={plan.data} />;
}

function formatCost(v: number): string {
  if (v >= 1000) return formatNumber(Math.round(v));
  if (v >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

function PlanBody({ p }: { p: DbmPlanDetail }) {
  const link = useDbmLink();
  const [raw, setRaw] = useState(false);
  const hottest = useMemo(() => hottestNode(p.root), [p.root]);
  const rawText = useMemo(() => JSON.stringify(p.raw, null, 2), [p.raw]);
  const total = Math.max(p.root.totalCost, 0.0001);
  return (
    <>
      <PageHeader
        icon={<Rows3 />}
        title={
          <span className="flex items-center gap-2">
            Execution plan <span className="font-mono text-[0.8em] font-normal text-zinc-400">{p.planHash.slice(0, 12)}</span>
          </span>
        }
        back={{ to: link(queryPath(p.signature), { instance: p.instanceId }), label: 'Query' }}
        meta={
          <span className="text-xs text-zinc-500">
            {caption(
              p.instanceName,
              p.database,
              `seen ${formatNumber(p.timesSeen)}×`,
              <>
                first <Ago ts={p.firstSeenAt} />
              </>,
              <>
                last <Ago ts={p.lastSeenAt} />
              </>,
            )}
          </span>
        }
        actions={
          <Button size="sm" variant={raw ? 'secondary' : 'ghost'} icon={<Braces />} onClick={() => setRaw((v) => !v)}>
            {raw ? 'Hide' : 'Show'} EXPLAIN JSON
          </Button>
        }
      />
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Estimated cost" value={formatCost(p.totalCost)} sub="planner units (seq_page_cost = 1)" />
          <Stat label="Estimated rows" value={formatNumber(p.rows)} sub="returned by the top node" />
          <Stat label="Plan nodes" value={formatNumber(p.nodeCount)} />
          <Stat
            label="Most expensive step"
            value={<span className="text-base">{hottest.type}</span>}
            tone={p.hottest && p.hottest.pct >= 50 ? 'amber' : 'neutral'}
            sub={p.hottest ? `${Math.round(p.hottest.pct)}% of the cost${hottest.relation ? ` · ${hottest.relation}` : ''}` : undefined}
            icon={<Flame />}
          />
        </div>

        <SqlBlock sql={p.query} actions={<CopyButton text={p.query} label="Copy" size="xs" />} />

        <SectionCard
          title="Plan"
          description="Estimated by EXPLAIN (FORMAT JSON) on a sampled execution; bars show each step's own share of the cost"
          bodyClassName="py-2"
        >
          <div className="overflow-x-auto">
            <div className="min-w-[46rem]">
              <PlanTree node={p.root} depth={0} total={total} hottestId={hottest.id} />
            </div>
          </div>
        </SectionCard>

        {raw && <CodeBlock code={rawText} label="EXPLAIN (FORMAT JSON)" />}
      </div>
    </>
  );
}

function PlanTree({ node, depth, total, hottestId }: { node: DbmPlanNode; depth: number; total: number; hottestId: number }) {
  const pct = (node.selfCost / total) * 100;
  const hot = node.id === hottestId && node.selfCost > 0;
  const meta = [node.parentRelationship && node.parentRelationship !== 'Outer' ? node.parentRelationship : null, node.joinType && `${node.joinType} join`, node.strategy]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <div className={clsx('group grid grid-cols-[minmax(0,1fr)_14rem_6rem] items-start gap-4 px-4 py-2', hot ? 'bg-rose-500/[0.06]' : 'hover:bg-zinc-800/20')}>
        <div className="min-w-0" style={{ paddingLeft: depth * 20 }}>
          <div className="flex min-w-0 items-center gap-2">
            {depth > 0 && <span className="text-zinc-600">↳</span>}
            <span className={clsx('truncate text-[13px] font-medium', hot ? 'text-rose-200' : 'text-zinc-100')}>{nodeLabel(node)}</span>
            {node.alias && node.alias !== node.relation && <span className="shrink-0 text-xs text-zinc-500">as {node.alias}</span>}
            {meta && <span className="shrink-0 text-xs text-zinc-500">{meta}</span>}
            {hot && (
              <Badge tone="rose" icon={<Flame />}>
                hottest
              </Badge>
            )}
          </div>
          {node.details.length > 0 && (
            <div className={clsx('mt-1 space-y-0.5', depth > 0 && 'pl-5')}>
              {node.details.map((d, i) => (
                <div key={i} className="font-mono text-[11.5px] break-words text-zinc-500">
                  {d}
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="pt-0.5">
          <div className="flex items-center gap-2">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
              <div className="h-full rounded-full" style={{ width: `${Math.max(pct > 0 ? 1 : 0, Math.min(100, pct))}%`, background: hot ? '#fb7185' : pct >= 20 ? '#fb923c' : '#818cf8' }} />
            </div>
            <span className="tabular w-10 shrink-0 text-right text-xs text-zinc-400">{pct >= 1 ? Math.round(pct) : pct > 0 ? '<1' : 0}%</span>
          </div>
          <div className="tabular mt-0.5 text-[11px] text-zinc-500" title={`startup ${node.startupCost} · total ${node.totalCost}`}>
            self {formatCost(node.selfCost)} · total {formatCost(node.totalCost)}
          </div>
        </div>
        <div className="tabular pt-0.5 text-right text-xs text-zinc-300">
          {pluralize(node.rows, 'row')}
          <div className="text-[11px] text-zinc-500">{node.width} B wide</div>
        </div>
      </div>
      {node.children.map((c) => (
        <PlanTree key={c.id} node={c} depth={depth + 1} total={total} hottestId={hottestId} />
      ))}
    </>
  );
}
