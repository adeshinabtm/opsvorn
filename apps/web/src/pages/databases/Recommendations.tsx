import { clsx } from 'clsx';
import { CheckCircle2, ExternalLink, Lightbulb, RotateCcw, XCircle } from 'lucide-react';
import { useEffect, useMemo } from 'react';
import { Link } from 'react-router';
import {
  DBM_RECOMMENDATION_KINDS,
  DBM_RECOMMENDATION_LABELS,
  type DbmRecommendation,
  type DbmRecommendationKind,
  type DbmRecommendationStatus,
} from '@shared/dbm';
import { CodeBlock, EmptyState, PageHeader, QueryState } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { FixWithOpsvorn } from '../autofix/FixButton';
import { dbmApi, useDbmInstances, useDbmRecommendations } from './api';
import { Ago, caption, DbmNav, instancePath, InstancePicker, NoInstances, queryPath, RecSeverityBadge, useDbmLink, useDbmParam } from './util';

type StatusFilter = DbmRecommendationStatus | 'all';
const STATUSES: StatusFilter[] = ['open', 'dismissed', 'resolved', 'all'];
const SEVERITY_RANK = { critical: 0, warning: 1, info: 2 } as const;

export default function Recommendations() {
  useDocumentTitle('Recommendations · Database Monitoring');
  const instances = useDbmInstances();
  const [statusParam, setStatus] = useDbmParam('status', 'open');
  const [kindParam, setKind] = useDbmParam('kind');
  const [instance, setInstance] = useDbmParam('instance');
  const [focus] = useDbmParam('focus');
  const status = (STATUSES as string[]).includes(statusParam) ? (statusParam as StatusFilter) : 'open';
  const kind = (DBM_RECOMMENDATION_KINDS as readonly string[]).includes(kindParam) ? (kindParam as DbmRecommendationKind) : undefined;
  const recs = useDbmRecommendations({ instanceId: instance || undefined, status, kind });
  const sorted = useMemo(
    () => [...(recs.data ?? [])].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.lastSeenAt - a.lastSeenAt),
    [recs.data],
  );

  useEffect(() => {
    if (!focus || !recs.data) return;
    document.getElementById(`rec-${focus}`)?.scrollIntoView({ block: 'center' });
  }, [focus, recs.data]);

  const none = instances.data && !instances.data.length;
  return (
    <>
      <PageHeader
        icon={<Lightbulb />}
        title="Recommendations"
        description="Every 5 minutes Opsvorn checks indexes, bloat, cache hit ratio, replication, transaction ID age, connection use and temp file spills, and tells you how to fix what it finds."
      />
      <DbmNav />
      {none ? (
        <Card>
          <NoInstances />
        </Card>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <SegmentedControl<StatusFilter>
              value={status}
              onChange={(v) => setStatus(v)}
              options={[
                { value: 'open', label: 'Open' },
                { value: 'dismissed', label: 'Dismissed' },
                { value: 'resolved', label: 'Resolved' },
                { value: 'all', label: 'All' },
              ]}
            />
            <Select
              aria-label="Kind"
              className="w-52"
              value={kind ?? ''}
              onChange={(e) => setKind(e.target.value)}
              placeholder="All kinds"
              options={DBM_RECOMMENDATION_KINDS.map((k) => ({ value: k, label: DBM_RECOMMENDATION_LABELS[k] }))}
            />
            <InstancePicker instances={instances.data ?? []} value={instance} onChange={setInstance} />
            {recs.data && (
              <span className="ml-auto text-xs text-zinc-500">
                {sorted.length} recommendation{sorted.length === 1 ? '' : 's'}
              </span>
            )}
          </div>
          <QueryState query={recs}>
            {() =>
              sorted.length ? (
                <div className="space-y-3">
                  {sorted.map((r) => (
                    <RecommendationCard key={r.id} r={r} focused={r.id === focus} />
                  ))}
                </div>
              ) : (
                <Card>
                  <EmptyState
                    icon={<CheckCircle2 />}
                    title={status === 'open' ? 'Nothing to fix' : `No ${status === 'all' ? '' : `${status} `}recommendations`}
                    description={
                      status === 'open'
                        ? 'No open recommendations for these filters. Opsvorn re-checks every 5 minutes and resolves recommendations on its own once the cause is gone.'
                        : 'Try another status, kind or instance.'
                    }
                  />
                </Card>
              )
            }
          </QueryState>
        </>
      )}
    </>
  );
}

function RecommendationCard({ r, focused }: { r: DbmRecommendation; focused: boolean }) {
  const link = useDbmLink();
  const responder = useCan('responder');
  const dismiss = useAction(() => dbmApi.dismiss(r.id), { invalidate: [['dbm']], success: 'Recommendation dismissed' });
  const reopen = useAction(() => dbmApi.reopen(r.id), { invalidate: [['dbm']], success: 'Recommendation reopened' });
  return (
    <Card id={`rec-${r.id}`} className={clsx('scroll-mt-24 p-4', focused && 'ring-1 ring-accent-500/60', r.status !== 'open' && 'opacity-80')}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <RecSeverityBadge severity={r.severity} />
            <Badge tone="slate">{DBM_RECOMMENDATION_LABELS[r.kind]}</Badge>
            {r.status === 'dismissed' && <Badge tone="neutral">Dismissed</Badge>}
            {r.status === 'resolved' && (
              <Badge tone="emerald" icon={<CheckCircle2 />}>
                Resolved {r.resolvedAt ? <Ago ts={r.resolvedAt} /> : null}
              </Badge>
            )}
          </div>
          <h3 className="mt-2 text-[14px] font-semibold text-zinc-100">{r.title}</h3>
          <div className="mt-1 text-xs text-zinc-500">
            {caption(
              r.instanceName && (
                <Link to={link(instancePath(r.instanceId))} className="text-zinc-400 hover:text-zinc-200">
                  {r.instanceName}
                </Link>
              ),
              <span className="font-mono text-zinc-400">{r.target}</span>,
              <>
                first seen <Ago ts={r.firstSeenAt} />
              </>,
              <>
                checked <Ago ts={r.lastSeenAt} />
              </>,
            )}
          </div>
        </div>
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
          {r.signature && (
            <Link
              to={link(queryPath(r.signature), { instance: r.instanceId })}
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
            >
              View query <ExternalLink className="size-3" />
            </Link>
          )}
          {r.status === 'open' && r.fix && looksLikeSql(r.fix) && <FixWithOpsvorn source="dbm" sourceRef={r.id} size="xs" />}
          {responder && r.status === 'open' && (
            <Button size="xs" variant="ghost" icon={<XCircle />} loading={dismiss.isPending} onClick={() => dismiss.mutate()}>
              Dismiss
            </Button>
          )}
          {responder && r.status === 'dismissed' && (
            <Button size="xs" variant="ghost" icon={<RotateCcw />} loading={reopen.isPending} onClick={() => reopen.mutate()}>
              Reopen
            </Button>
          )}
        </div>
      </div>
      <p className="mt-3 max-w-4xl text-[13px] leading-relaxed text-zinc-300">{r.why}</p>
      {r.fix && <CodeBlock code={r.fix} label={looksLikeSql(r.fix) ? 'Fix' : 'What to do'} wrap className="mt-3" />}
    </Card>
  );
}

function looksLikeSql(text: string): boolean {
  return /^\s*(create|drop|alter|vacuum|analyze|reindex|select|set|cluster|--)\b/i.test(text);
}
