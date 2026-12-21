import { useQuery } from '@tanstack/react-query';
import type { Drain, DrainCreateInput, DrainPlatform, DrainUpdateInput, DrainWithToken } from '@shared/drains';
import { http } from '../../../../lib/api';

/** Platform drains shared by the Heroku, Vercel, Netlify and Cloudflare pages. */
export const drainApi = {
  list: (platform?: DrainPlatform) => http.get<Drain[]>('/drains', platform ? { platform } : undefined),
  get: (id: string) => http.get<Drain>(`/drains/${id}`),
  create: (input: DrainCreateInput) => http.post<DrainWithToken>('/drains', input),
  update: (id: string, input: DrainUpdateInput) => http.patch<Drain>(`/drains/${id}`, input),
  remove: (id: string) => http.del(`/drains/${id}`),
  /** Issues a new URL; the old one stops working immediately. */
  rotate: (id: string) => http.post<DrainWithToken>(`/drains/${id}/rotate`),
};

export const drainsKey = (platform: DrainPlatform) => ['drains', platform] as const;

export const useDrains = (platform: DrainPlatform) =>
  useQuery({
    queryKey: drainsKey(platform),
    queryFn: () => drainApi.list(platform),
    refetchInterval: 15_000,
  });
