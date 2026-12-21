// Client and TanStack Query hooks for the error tracking API (/api/v1/errors).
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { http, type Query } from '../../lib/api';
import type {
  AffectedUser,
  AlertPreviewHit,
  AlertRule,
  AlertRuleInput,
  Assignees,
  ErrorOverview,
  ErrorProject,
  ErrorSources,
  ErrorWebhook,
  EventListItem,
  EventPage,
  FingerprintRule,
  IssueDetail,
  IssueFacets,
  IssueList,
  IssuePatch,
  IssueSort,
  IssueTab,
  OwnershipRule,
  ReleaseCompare,
  ReleaseDetail,
  ReleaseHealth,
  SavedFilter,
  SimilarIssue,
  SourceMapItem,
  Writeup,
} from './types';

const enc = encodeURIComponent;

export interface InboxParams extends Query {
  q: string;
  /** Omitted: the server picks unresolved, or all when the search filters on status. */
  status?: IssueTab;
  sort: IssueSort;
  from: number;
  to: number;
  limit: number;
  offset: number;
}

export type FingerprintRuleInput = Pick<FingerprintRule, 'name' | 'enabled' | 'position' | 'matchers' | 'fingerprint' | 'title'>;
export type OwnershipRuleInput = Pick<OwnershipRule, 'kind' | 'pattern' | 'owners' | 'enabled' | 'position'>;
export interface ProjectInput {
  name: string;
  service: string;
  env?: string | null;
  platform?: string | null;
}
export interface WebhookInput {
  name: string;
  url: string;
  secret?: string | null;
  events: string[];
  enabled: boolean;
}

export const errorsApi = {
  issues: (q: InboxParams) => http.get<IssueList>('/errors/issues', q),
  overview: (q: Pick<InboxParams, 'q' | 'from' | 'to'>) => http.get<ErrorOverview>('/errors/overview', q),
  facets: () => http.get<IssueFacets>('/errors/facets'),
  assignees: () => http.get<Assignees>('/errors/assignees'),
  bulk: (ids: string[], patch: IssuePatch) => http.post<{ updated: number; missing: string[] }>('/errors/issues/bulk', { ids, patch }),
  merge: (ids: string[], target?: string) => http.post<{ target: { id: string; shortId: number; title: string }; merged: number }>('/errors/issues/merge', { ids, target }),

  issue: (ref: string) => http.get<IssueDetail>(`/errors/issues/${enc(ref)}`),
  update: (ref: string, patch: IssuePatch) => http.patch<IssueDetail>(`/errors/issues/${enc(ref)}`, patch),
  remove: (ref: string) => http.del(`/errors/issues/${enc(ref)}`),
  events: (ref: string, q: { limit?: number; cursor?: string | null; env?: string; release?: string; source?: string } = {}) =>
    http.get<{ events: EventListItem[]; next: string | null }>(`/errors/issues/${enc(ref)}/events`, q),
  event: (ref: string, which: string) => http.get<EventPage>(`/errors/issues/${enc(ref)}/events/${enc(which)}`),
  users: (ref: string) => http.get<{ users: AffectedUser[] }>(`/errors/issues/${enc(ref)}/users`, { limit: 100 }),
  similar: (ref: string) => http.get<{ issues: SimilarIssue[] }>(`/errors/issues/${enc(ref)}/similar`),
  writeup: (ref: string, flavor: Writeup['flavor']) => http.get<Writeup>(`/errors/issues/${enc(ref)}/writeup`, { flavor }),
  unmerge: (ref: string, fingerprints: string[]) => http.post<{ issues: Array<{ id: string; shortId: number; fingerprint: string }> }>(`/errors/issues/${enc(ref)}/unmerge`, { fingerprints }),
  comment: (ref: string, text: string) => http.post(`/errors/issues/${enc(ref)}/comments`, { text }),
  editComment: (ref: string, id: string, text: string) => http.patch(`/errors/issues/${enc(ref)}/comments/${enc(id)}`, { text }),
  deleteComment: (ref: string, id: string) => http.del(`/errors/issues/${enc(ref)}/comments/${enc(id)}`),
  addLink: (ref: string, link: { kind: string; url: string; title?: string }) => http.post(`/errors/issues/${enc(ref)}/links`, link),
  removeLink: (ref: string, kind: string, id: string) => http.del(`/errors/issues/${enc(ref)}/links/${enc(kind)}/${enc(id)}`),
  openCase: (ref: string, kind: 'case' | 'incident') => http.post<{ link: { kind: string; id: string; url: string; title?: string } }>(`/errors/issues/${enc(ref)}/case`, { kind }),

  savedFilters: () => http.get<{ filters: SavedFilter[] }>('/errors/saved-filters'),
  saveFilter: (f: { name: string; query: string; sort?: IssueSort }) => http.post<SavedFilter>('/errors/saved-filters', f),
  deleteFilter: (id: string) => http.del(`/errors/saved-filters/${enc(id)}`),

  fingerprintRules: () => http.get<{ rules: FingerprintRule[] }>('/errors/fingerprint-rules'),
  createFingerprintRule: (r: FingerprintRuleInput) => http.post<FingerprintRule>('/errors/fingerprint-rules', r),
  updateFingerprintRule: (id: string, r: FingerprintRuleInput) => http.put<FingerprintRule>(`/errors/fingerprint-rules/${enc(id)}`, r),
  deleteFingerprintRule: (id: string) => http.del(`/errors/fingerprint-rules/${enc(id)}`),

  ownershipRules: () => http.get<{ rules: OwnershipRule[] }>('/errors/ownership-rules'),
  createOwnershipRule: (r: OwnershipRuleInput) => http.post<OwnershipRule>('/errors/ownership-rules', r),
  updateOwnershipRule: (id: string, r: OwnershipRuleInput) => http.put<OwnershipRule>(`/errors/ownership-rules/${enc(id)}`, r),
  deleteOwnershipRule: (id: string) => http.del(`/errors/ownership-rules/${enc(id)}`),
  importCodeowners: (text: string) => http.post<{ rules: number; skipped: Array<{ line: number; text: string; reason: string }> }>('/errors/ownership-rules/codeowners', { text }),

  alertRules: () => http.get<{ rules: AlertRule[] }>('/errors/alert-rules'),
  previewAlertRule: (r: Pick<AlertRuleInput, 'trigger' | 'threshold' | 'windowMinutes' | 'filters'>) => http.post<{ issues: AlertPreviewHit[] }>('/errors/alert-rules/preview', r),
  createAlertRule: (r: AlertRuleInput) => http.post<AlertRule>('/errors/alert-rules', r),
  updateAlertRule: (id: string, r: AlertRuleInput) => http.put<AlertRule>(`/errors/alert-rules/${enc(id)}`, r),
  deleteAlertRule: (id: string) => http.del(`/errors/alert-rules/${enc(id)}`),

  projects: () => http.get<{ projects: ErrorProject[] }>('/errors/projects'),
  createProject: (p: ProjectInput) => http.post<ErrorProject>('/errors/projects', p),
  rotateProject: (id: number) => http.post<ErrorProject>(`/errors/projects/${id}/rotate`),
  deleteProject: (id: number) => http.del(`/errors/projects/${id}`),

  webhooks: () => http.get<{ webhooks: ErrorWebhook[] }>('/errors/webhooks'),
  createWebhook: (w: WebhookInput) => http.post<ErrorWebhook>('/errors/webhooks', w),
  updateWebhook: (id: string, w: WebhookInput) => http.put<ErrorWebhook>(`/errors/webhooks/${enc(id)}`, w),
  deleteWebhook: (id: string) => http.del(`/errors/webhooks/${enc(id)}`),
  testWebhook: (id: string) => http.post<{ status: number | null; error: string | null }>(`/errors/webhooks/${enc(id)}/test`),

  sourceMaps: () => http.get<{ sourceMaps: SourceMapItem[] }>('/errors/sourcemaps'),
  deleteSourceMap: (id: string) => http.del(`/errors/sourcemaps/${enc(id)}`),
  sources: () => http.get<ErrorSources>('/errors/sources'),

  releases: (q: { service?: string; env?: string; q?: string; limit?: number }) => http.get<{ releases: ReleaseHealth[] }>('/errors/releases', q),
  releaseServices: () => http.get<{ services: string[] }>('/errors/releases/services'),
  release: (service: string, version: string, env?: string) => http.get<ReleaseDetail>('/errors/releases/detail', { service, version, env }),
  compare: (service: string, a: string, b: string, env?: string) => http.get<ReleaseCompare>('/errors/releases/compare', { service, a, b, env }),
};

const live = { placeholderData: keepPreviousData, refetchOnWindowFocus: false } as const;

export const useIssues = (q: InboxParams) => useQuery({ queryKey: ['errors', 'issues', q], queryFn: () => errorsApi.issues(q), refetchInterval: 30_000, ...live });
export const useOverview = (q: Pick<InboxParams, 'q' | 'from' | 'to'>) =>
  useQuery({ queryKey: ['errors', 'overview', q], queryFn: () => errorsApi.overview(q), refetchInterval: 30_000, ...live });
export const useFacets = () => useQuery({ queryKey: ['errors', 'facets'], queryFn: errorsApi.facets, staleTime: 60_000 });
export const useAssignees = () => useQuery({ queryKey: ['errors', 'assignees'], queryFn: errorsApi.assignees, staleTime: 60_000 });
export const useSavedFilters = () => useQuery({ queryKey: ['errors', 'saved-filters'], queryFn: errorsApi.savedFilters });

export const useIssue = (ref: string) => useQuery({ queryKey: ['errors', 'issue', ref], queryFn: () => errorsApi.issue(ref), refetchInterval: 30_000 });
export const useIssueEvent = (ref: string, which: string) => useQuery({ queryKey: ['errors', 'issue', ref, 'event', which], queryFn: () => errorsApi.event(ref, which), ...live });
export const useIssueEvents = (ref: string, q: { cursor?: string | null; env?: string; release?: string; source?: string }) =>
  useQuery({ queryKey: ['errors', 'issue', ref, 'events', q], queryFn: () => errorsApi.events(ref, { ...q, limit: 50 }), ...live });
export const useIssueUsers = (ref: string) => useQuery({ queryKey: ['errors', 'issue', ref, 'users'], queryFn: () => errorsApi.users(ref) });
export const useSimilar = (ref: string) => useQuery({ queryKey: ['errors', 'issue', ref, 'similar'], queryFn: () => errorsApi.similar(ref) });

export const useFingerprintRules = () => useQuery({ queryKey: ['errors', 'fingerprint-rules'], queryFn: errorsApi.fingerprintRules });
export const useOwnershipRules = () => useQuery({ queryKey: ['errors', 'ownership-rules'], queryFn: errorsApi.ownershipRules });
export const useAlertRules = () => useQuery({ queryKey: ['errors', 'alert-rules'], queryFn: errorsApi.alertRules });
export const useProjects = () => useQuery({ queryKey: ['errors', 'projects'], queryFn: errorsApi.projects });
export const useWebhooks = (enabled: boolean) => useQuery({ queryKey: ['errors', 'webhooks'], queryFn: errorsApi.webhooks, enabled });
export const useSourceMaps = () => useQuery({ queryKey: ['errors', 'sourcemaps'], queryFn: errorsApi.sourceMaps });
export const useSources = () => useQuery({ queryKey: ['errors', 'sources'], queryFn: errorsApi.sources });

export const useReleases = (q: { service?: string; env?: string; q?: string }) => useQuery({ queryKey: ['errors', 'releases', q], queryFn: () => errorsApi.releases({ ...q, limit: 100 }), ...live });
export const useReleaseServices = () => useQuery({ queryKey: ['errors', 'release-services'], queryFn: errorsApi.releaseServices });
export const useRelease = (service: string, version: string, env?: string) =>
  useQuery({ queryKey: ['errors', 'release', service, version, env], queryFn: () => errorsApi.release(service, version, env), enabled: Boolean(service && version) });
export const useCompare = (service: string, a: string, b: string, env?: string) =>
  useQuery({ queryKey: ['errors', 'compare', service, a, b, env], queryFn: () => errorsApi.compare(service, a, b, env), enabled: Boolean(service && a && b && a !== b), ...live });
