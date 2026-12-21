// API client and react-query hooks for autofix (/api/v1/autofix).
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  AutofixConnection,
  AutofixConnectionInput,
  AutofixConnectionTest,
  AutofixCreateInput,
  AutofixMetrics,
  AutofixOverview,
  AutofixPolicy,
  AutofixRetryStep,
  AutofixSession,
  AutofixSessionList,
  AutofixSource,
  AutofixStatus,
} from '@shared/autofix';
import type { AiSettingsView } from '@shared/assistant';
import { http } from '../../lib/api';

const B = '/autofix';
const enc = encodeURIComponent;

export const AF_KEY = ['autofix'] as const;

export interface SessionQuery {
  /** "active", or comma-separated statuses. */
  status?: string;
  source?: AutofixSource;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface SessionRef {
  id: string;
  status: AutofixStatus;
  createdAt: string;
}

export const autofixApi = {
  overview: () => http.get<AutofixOverview>(`${B}/overview`),
  metrics: (days: number) => http.get<AutofixMetrics>(`${B}/metrics`, { days }),

  sessions: (q: SessionQuery) => http.get<AutofixSessionList>(`${B}/sessions`, { ...q }),
  sessionsFor: (source: AutofixSource, sourceRef: string) => http.get<{ sessions: SessionRef[] }>(`${B}/sessions/for`, { source, sourceRef }),
  session: (id: string) => http.get<AutofixSession>(`${B}/sessions/${enc(id)}`),
  create: (input: AutofixCreateInput) => http.post<AutofixSession & { created: boolean }>(`${B}/sessions`, input),
  approve: (id: string) => http.post<AutofixSession>(`${B}/sessions/${enc(id)}/approve`),
  reject: (id: string, reason?: string) => http.post<AutofixSession>(`${B}/sessions/${enc(id)}/reject`, { reason: reason || undefined }),
  retry: (id: string, step: AutofixRetryStep) => http.post<AutofixSession>(`${B}/sessions/${enc(id)}/retry`, { step }),
  refresh: (id: string) => http.post<AutofixSession>(`${B}/sessions/${enc(id)}/refresh`),

  policy: () => http.get<AutofixPolicy>(`${B}/policy`),
  savePolicy: (p: Partial<AutofixPolicy>) => http.put<AutofixPolicy>(`${B}/policy`, p),

  connections: () => http.get<{ connections: AutofixConnection[] }>(`${B}/connections`),
  createConnection: (c: AutofixConnectionInput) => http.post<AutofixConnection>(`${B}/connections`, c),
  updateConnection: (id: string, c: Partial<AutofixConnectionInput>) => http.patch<AutofixConnection>(`${B}/connections/${enc(id)}`, c),
  deleteConnection: (id: string) => http.del(`${B}/connections/${enc(id)}`),
  testConnection: (id: string) => http.post<AutofixConnectionTest>(`${B}/connections/${enc(id)}/test`),

  /** Assistant providers, to pick the autofix model (admins). */
  aiSettings: () => http.get<AiSettingsView>('/assistant/settings'),
};

const LIVE: readonly AutofixStatus[] = ['running', 'opening'];

export const useAutofixOverview = () => useQuery({ queryKey: [...AF_KEY, 'overview'], queryFn: autofixApi.overview, staleTime: 30_000 });

export const useAutofixMetrics = (days: number) =>
  useQuery({ queryKey: [...AF_KEY, 'metrics', days], queryFn: () => autofixApi.metrics(days), placeholderData: keepPreviousData });

export const useAutofixSessions = (q: SessionQuery) =>
  useQuery({
    queryKey: [...AF_KEY, 'sessions', q],
    queryFn: () => autofixApi.sessions(q),
    placeholderData: keepPreviousData,
    refetchInterval: (query) => (query.state.data?.sessions.some((s) => LIVE.includes(s.status)) ? 2_000 : 30_000),
  });

/** Polls quickly while a step runs, slowly while a pull request waits on CI or review. */
export const useAutofixSession = (id: string | undefined) =>
  useQuery({
    queryKey: [...AF_KEY, 'session', id],
    queryFn: () => autofixApi.session(id!),
    enabled: Boolean(id),
    refetchInterval: (query) => {
      const s = query.state.data;
      if (!s) return false;
      if (LIVE.includes(s.status)) return 1_500;
      return s.status === 'pr_open' ? 30_000 : false;
    },
  });

export const useSessionsFor = (source: AutofixSource, sourceRef: string | null | undefined) =>
  useQuery({
    queryKey: [...AF_KEY, 'for', source, sourceRef],
    queryFn: () => autofixApi.sessionsFor(source, sourceRef!),
    enabled: Boolean(sourceRef),
    staleTime: 15_000,
    refetchInterval: (query) => (query.state.data?.sessions.some((s) => LIVE.includes(s.status)) ? 2_000 : false),
  });

export const useAutofixPolicy = () => useQuery({ queryKey: [...AF_KEY, 'policy'], queryFn: autofixApi.policy });

export const useAutofixConnections = () => useQuery({ queryKey: [...AF_KEY, 'connections'], queryFn: autofixApi.connections });
