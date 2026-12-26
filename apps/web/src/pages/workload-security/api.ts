// Client for /api/v1/workload. Everything the agent saw is in the logs (source:workload), so lists use the log search.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { WorkloadOverview } from '@shared/workload';
import { http } from '../../lib/api';

export const useWorkloadOverview = (from: number, to: number) =>
  useQuery({
    queryKey: ['workload', 'overview', from, to],
    queryFn: () => http.get<WorkloadOverview>('/workload/overview', { from, to }),
    placeholderData: keepPreviousData,
  });
