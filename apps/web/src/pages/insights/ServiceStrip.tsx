import { Radar } from 'lucide-react';
import { Link } from 'react-router';
import { Card } from '../../components/ui';
import { useInsightFeed } from './api';
import { groupEpisodes, InsightLine } from './meta';

const MINUTE = 60_000;

/** Open insights of one telemetry service (APM service page); renders nothing when there are none. */
export function ServiceInsightsStrip({ service, env, from, to, limit = 3 }: { service: string; env?: string | null; from: number; to: number; limit?: number }) {
  const feed = useInsightFeed({
    from: Math.floor(from / MINUTE) * MINUTE,
    to: Math.ceil(to / MINUTE) * MINUTE,
    service,
    env: env || null,
    status: ['open'],
    limit: 20,
  });
  const stories = feed.data?.stories ?? [];
  if (!stories.length) return null;
  const total = feed.data?.total ?? stories.length;
  const qs = new URLSearchParams({ service, ...(env ? { env } : {}) });
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-zinc-800/70 px-4 py-2">
        <span className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
          <Radar className="size-4 text-violet-300" />
          {total} open insight{total === 1 ? '' : 's'} for this service
        </span>
        <Link to={`/insights?${qs.toString()}`} className="text-xs text-accent-300 hover:underline">
          Open in Insights →
        </Link>
      </div>
      <ul className="divide-y divide-zinc-800/60">
        {stories.slice(0, limit).map((s) => {
          const related = groupEpisodes(s.members, s.lead.key).length;
          return (
            <li key={s.id}>
              <InsightLine
                insight={s.lead}
                showService={false}
                extra={
                  related > 0 ? (
                    <span className="tabular mt-1 shrink-0 rounded-full bg-zinc-800 px-1.5 py-px text-[10.5px] text-zinc-400" title="Related insights in the same story">
                      +{related} related
                    </span>
                  ) : undefined
                }
              />
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
