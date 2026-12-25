import { clsx } from 'clsx';
import { Radar, ShieldCheck } from 'lucide-react';
import { INSIGHT_SEVERITIES } from '@shared/insights';
import { EmptyState, ErrorState, SectionCard } from '../../components/data';
import { SEVERITY_META } from '../../components/status';
import { ButtonLink } from '../../components/ui';
import { relativeTime } from '../../lib/format';
import { useInsightSummary } from './api';
import { groupEpisodes, InsightLine } from './meta';

/** Overview card: open anomaly stories, most severe first. `hideWaiting` renders nothing until there is data to compare. */
export function InsightsOverviewCard({ limit = 4, hideWaiting = false }: { limit?: number; hideWaiting?: boolean }) {
  const { data, error, refetch } = useInsightSummary();
  const stories = data?.stories ?? [];
  const lastRun = data?.lastRun;
  const waiting = !stories.length && !lastRun?.services;
  if (hideWaiting && waiting) return null;
  return (
    <SectionCard
      title="Insights"
      description={lastRun ? `Anomaly detection · checked ${relativeTime(lastRun.at)}` : 'Anomaly detection across APM, errors and logs'}
      icon={<Radar />}
      bodyClassName=""
      actions={
        <ButtonLink to="/insights" size="xs" variant="ghost">
          View all
        </ButtonLink>
      }
    >
      {error ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : !data ? (
        <div className="h-24 animate-pulse bg-zinc-800/10" />
      ) : waiting ? (
        <EmptyState compact icon={<Radar />} title="Waiting for data" description="Once your services send traces, errors or logs, unusual changes appear here." />
      ) : !stories.length ? (
        <EmptyState
          compact
          icon={<ShieldCheck />}
          title="Nothing unusual"
          description="Error rates, latency, new errors, log patterns and deployments look normal."
        />
      ) : (
        <>
          <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-zinc-800/60 px-4 py-2 text-xs">
            {INSIGHT_SEVERITIES.filter((s) => data.bySeverity[s]).map((s) => (
              <span key={s} className="inline-flex items-center gap-1.5 text-zinc-400">
                <span className={clsx('size-1.5 rounded-full', SEVERITY_META[s].bar)} />
                <span className="tabular font-medium text-zinc-200">{data.bySeverity[s]}</span>
                {SEVERITY_META[s].label.toLowerCase()}
              </span>
            ))}
          </div>
          <ul className="divide-y divide-zinc-800/60">
            {stories.slice(0, limit).map((s) => {
              const related = groupEpisodes(s.members, s.lead.key).length;
              return (
                <li key={s.id}>
                  <InsightLine
                    insight={s.lead}
                    extra={
                      related > 0 ? (
                        <span className="tabular mt-1 shrink-0 rounded-full bg-zinc-800 px-1.5 py-px text-[10.5px] text-zinc-400" title="Related insights in the same story">
                          +{related}
                        </span>
                      ) : undefined
                    }
                  />
                </li>
              );
            })}
          </ul>
          {stories.length > limit && (
            <div className="border-t border-zinc-800/60 px-4 py-2 text-xs text-zinc-500">
              and {stories.length - limit} more open {stories.length - limit === 1 ? 'story' : 'stories'}
            </div>
          )}
        </>
      )}
    </SectionCard>
  );
}
