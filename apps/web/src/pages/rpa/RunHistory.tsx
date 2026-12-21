import { useInfiniteQuery } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';
import type { RpaRun } from '@shared/rpa';
import { QueryState } from '../../components/data';
import { Button } from '../../components/ui';
import { isActive, rpaApi, type RunsQuery } from './api';
import { RunsTable } from './parts';

const PAGE = 50;

/** Run history newest first, with "Load older runs" paging by queue time. */
export function RunHistory({ query, showBot, empty }: { query: Omit<RunsQuery, 'before' | 'limit'>; showBot?: boolean; empty: ReactNode }) {
  const runs = useInfiniteQuery({
    queryKey: ['rpa', 'runs', 'history', query],
    queryFn: ({ pageParam }) => rpaApi.runs({ ...query, before: pageParam, limit: PAGE }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: RpaRun[]) => (last.length === PAGE ? last[last.length - 1]!.queuedAt : undefined),
    refetchInterval: (q) => (q.state.data?.pages[0]?.some((r) => isActive(r.status)) ? 3_000 : 15_000),
  });
  return (
    <QueryState query={runs}>
      {(data) => {
        const list = data.pages.flat();
        return (
          <>
            <RunsTable runs={list} showBot={showBot} empty={empty} />
            {runs.hasNextPage && (
              <div className="flex justify-center border-t border-zinc-800/70 py-3">
                <Button size="sm" variant="ghost" icon={<ChevronDown className="size-3.5" />} loading={runs.isFetchingNextPage} onClick={() => void runs.fetchNextPage()}>
                  Load older runs
                </Button>
              </div>
            )}
          </>
        );
      }}
    </QueryState>
  );
}
