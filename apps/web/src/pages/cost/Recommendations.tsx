import { clsx } from 'clsx';
import { ArrowRight, BadgePercent, CircleCheck, Container, Lightbulb, PiggyBank, Server, Siren, Tags, TriangleAlert } from 'lucide-react';
import { useSearchParams } from 'react-router';
import type { CostRecommendation } from '@shared/cost';
import { EmptyState, ErrorState, LoadingState, PageHeader, Stat, Tabs } from '../../components/data';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { useCostRecommendations } from './api';
import { CostNav, formatShare, money } from './parts';

type Group = 'all' | 'hosts' | 'kubernetes' | 'commitments' | 'tagging' | 'anomalies';

const GROUP_OF: Record<CostRecommendation['kind'], Exclude<Group, 'all'>> = {
  idle_host: 'hosts',
  rightsizing: 'kubernetes',
  commitment: 'commitments',
  untagged: 'tagging',
  unallocated: 'tagging',
  anomaly: 'anomalies',
};

const KIND_ICON: Record<CostRecommendation['kind'], typeof Server> = {
  idle_host: Server,
  rightsizing: Container,
  commitment: BadgePercent,
  untagged: Tags,
  unallocated: Tags,
  anomaly: Siren,
};

const SEVERITY = {
  high: { label: 'High', tone: 'rose', ring: 'bg-rose-500/10 text-rose-300 ring-rose-500/30' },
  warning: { label: 'Medium', tone: 'amber', ring: 'bg-amber-500/10 text-amber-300 ring-amber-500/30' },
  info: { label: 'Low', tone: 'sky', ring: 'bg-sky-500/10 text-sky-300 ring-sky-500/30' },
} as const;

export default function Recommendations() {
  useDocumentTitle('Cost savings');
  const report = useCostRecommendations();
  const [params, setParams] = useSearchParams();
  const raw = params.get('kind') as Group | null;
  const group: Group = raw && ['hosts', 'kubernetes', 'commitments', 'tagging', 'anomalies'].includes(raw) ? raw : 'all';

  const recs = report.data?.recommendations ?? [];
  const count = (g: Group) => (g === 'all' ? recs.length : recs.filter((r) => GROUP_OF[r.kind] === g).length);
  const shown = group === 'all' ? recs : recs.filter((r) => GROUP_OF[r.kind] === group);
  const potential = recs.reduce((a, r) => a + (r.savings ?? 0), 0);
  const high = recs.filter((r) => r.severity === 'high').length;
  const cov = report.data?.coverage;

  return (
    <>
      <PageHeader
        icon={<PiggyBank />}
        title="Savings"
        description="Ways to spend less, found in your bills and telemetry: idle hosts, missing commitments, untagged spend and open anomalies."
      />
      <CostNav />
      {report.error ? (
        <ErrorState error={report.error} onRetry={() => void report.refetch()} />
      ) : !report.data || !cov ? (
        <LoadingState />
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Potential savings" value={`${money(potential)}/mo`} sub={`from ${recs.filter((r) => r.savings).length} estimated items`} icon={<PiggyBank />} tone="emerald" />
            <Stat
              label="Commitment coverage"
              value={formatShare(cov.committedShare)}
              sub={cov.committedShare === null ? 'No compute usage in the last 30 days' : `${money(cov.committedCost)} committed, ${money(cov.onDemandCost)} on demand`}
              icon={<BadgePercent />}
              tone="sky"
            />
            <Stat label="Saved by discounts" value={money(cov.savings)} sub="off list price, last 30 days" tone="accent" />
            <Stat label="Recommendations" value={recs.length} sub={high ? `${high} high priority` : 'none high priority'} icon={<Lightbulb />} tone={high ? 'rose' : 'neutral'} />
          </div>

          <Tabs<Group>
            value={group}
            onChange={(g) =>
              setParams(
                (p) => {
                  const next = new URLSearchParams(p);
                  if (g === 'all') next.delete('kind');
                  else next.set('kind', g);
                  return next;
                },
                { replace: true },
              )
            }
            tabs={[
              { value: 'all', label: 'All', count: count('all') },
              { value: 'hosts', label: 'Idle hosts', count: count('hosts') },
              { value: 'kubernetes', label: 'Kubernetes', count: count('kubernetes') },
              { value: 'commitments', label: 'Commitments', count: count('commitments') },
              { value: 'tagging', label: 'Tagging', count: count('tagging') },
              { value: 'anomalies', label: 'Anomalies', count: count('anomalies') },
            ]}
          />

          {shown.length ? (
            <div className="space-y-2.5">
              {shown.map((r) => (
                <RecommendationRow key={r.id} rec={r} />
              ))}
            </div>
          ) : (
            <Card>
              <EmptyState
                icon={<CircleCheck />}
                title={group === 'all' ? 'Nothing to fix right now' : 'Nothing in this category'}
                description="Recommendations are recomputed from the latest bills, host metrics and anomalies every time you open this page."
              />
            </Card>
          )}
        </div>
      )}
    </>
  );
}

function RecommendationRow({ rec }: { rec: CostRecommendation }) {
  const Icon = KIND_ICON[rec.kind];
  const sev = SEVERITY[rec.severity];
  return (
    <Card className="flex items-start gap-4 p-4">
      <span className={clsx('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg ring-1 [&_svg]:size-4', sev.ring)}>
        <Icon />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium text-zinc-100">{rec.title}</span>
          <Badge tone={sev.tone} icon={rec.severity === 'high' ? <TriangleAlert /> : undefined}>
            {sev.label}
          </Badge>
        </div>
        <p className="mt-1 text-xs leading-relaxed text-zinc-400">{rec.detail}</p>
        {rec.resource && <div className="mt-1.5 truncate font-mono text-[11px] text-zinc-500">{rec.resource}</div>}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-2">
        {rec.savings !== null && rec.savings > 0 && (
          <div className="text-right">
            <div className="tabular text-[15px] font-semibold text-emerald-300">{money(rec.savings)}</div>
            <div className="text-[11px] text-zinc-500">per month</div>
          </div>
        )}
        {rec.href && (
          <ButtonLink to={rec.href} size="xs" variant="secondary" icon={<ArrowRight />}>
            Open
          </ButtonLink>
        )}
      </div>
    </Card>
  );
}
