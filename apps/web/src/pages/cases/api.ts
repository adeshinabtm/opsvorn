import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CaseAnalytics,
  CaseConnection,
  CaseDetail,
  CaseFilters,
  CaseLinkKind,
  CaseListItem,
  CasePriority,
  CaseProjectSummary,
  CaseRule,
  CaseSourceKind,
  CaseStatusDef,
  CaseTemplate,
  CaseView,
  ConnectionKind,
  IncidentIntegrations,
  ProjectSync,
  SlaTarget,
} from '@shared/cases';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

export interface LinkInput {
  kind: CaseLinkKind;
  ref: string;
  title?: string;
  url?: string;
}

export interface CaseInput {
  projectId: string;
  title?: string;
  description?: string;
  status?: string;
  priority?: CasePriority;
  assigneeId?: string | null;
  team?: string | null;
  labels?: string[];
  dueAt?: string | null;
  source?: { kind: CaseSourceKind; ref?: string; title?: string; url?: string };
  links?: LinkInput[];
  templateId?: string;
  watcherIds?: string[];
}

export interface CasePatch {
  title?: string;
  description?: string;
  status?: string;
  priority?: CasePriority;
  assigneeId?: string | null;
  team?: string | null;
  labels?: string[];
  addLabels?: string[];
  removeLabels?: string[];
  dueAt?: string | null;
}

export type BulkPatch = Omit<CasePatch, 'title' | 'description' | 'labels'>;

export interface ProjectInput {
  key?: string;
  name?: string;
  description?: string;
  statuses?: Array<Omit<CaseStatusDef, 'key'> & { key?: string }>;
  slas?: Partial<Record<CasePriority, SlaTarget>>;
  notifyChannelIds?: string[];
  defaultAssigneeId?: string | null;
  defaultTeam?: string | null;
  archived?: boolean;
  sync?: Partial<ProjectSync>;
}

export type RuleInput = Partial<Omit<CaseRule, 'id' | 'fired' | 'lastFiredAt'>>;

export interface ViewInput {
  name?: string;
  shared?: boolean;
  layout?: 'list' | 'board';
  filters?: CaseFilters;
}

export type TemplateInput = Partial<Omit<CaseTemplate, 'id' | 'createdAt'>>;

export interface ConnectionInput {
  kind?: ConnectionKind;
  name?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
  /** A string sets a secret, null clears it, a missing key keeps it. */
  secrets?: Record<string, string | null>;
}

export interface ConnectionOption {
  id: string;
  kind: ConnectionKind;
  name: string;
  enabled: boolean;
  status: CaseConnection['status'];
}

export interface CaseFacets {
  labels: Array<{ label: string; count: number }>;
  teams: string[];
}

export interface CasePage {
  items: CaseListItem[];
  total: number;
}

const enc = encodeURIComponent;
const base = (ref: string) => `/cases/${enc(ref)}`;
const projectBase = (id: string) => `/case-projects/${enc(id)}`;
const integrationsBase = (incident: string) => `/incidents/${enc(incident)}/integrations`;

/** Filters as GET /cases query parameters (lists are comma separated). */
export function filtersToQuery(f: CaseFilters): Record<string, string | undefined> {
  const list = (v?: string[]) => (v?.length ? v.join(',') : undefined);
  return {
    q: f.q?.trim() || undefined,
    projectId: f.projectId || undefined,
    statuses: list(f.statuses),
    categories: list(f.categories),
    priorities: list(f.priorities),
    assignees: list(f.assignees),
    teams: list(f.teams),
    labels: list(f.labels),
    sla: f.sla,
    sources: list(f.sources),
    watching: f.watching ? 'true' : undefined,
    sort: f.sort,
  };
}

export const casesApi = {
  list: (f: CaseFilters, page: { limit?: number; offset?: number } = {}) => http.get<CasePage>('/cases', { ...filtersToQuery(f), ...page }),
  exportUrl: (f: CaseFilters) => {
    const qs = new URLSearchParams(Object.entries(filtersToQuery(f)).filter((e): e is [string, string] => Boolean(e[1]))).toString();
    return `/api/v1/cases/export.csv${qs ? `?${qs}` : ''}`;
  },
  facets: () => http.get<CaseFacets>('/cases/facets'),
  analytics: (q: { days: number; projectId?: string }) => http.get<CaseAnalytics>('/cases/analytics', q),

  get: (ref: string) => http.get<CaseDetail>(base(ref)),
  create: (body: CaseInput) => http.post<CaseDetail>('/cases', body),
  update: (ref: string, body: CasePatch) => http.patch<CaseDetail>(base(ref), body),
  remove: (ref: string) => http.del(base(ref)),
  bulk: (body: { ids: string[]; patch?: BulkPatch; delete?: boolean }) =>
    http.post<{ updated: number; failed: Array<{ id: string; ok: boolean; error?: string }> }>('/cases/bulk', body),

  comment: (ref: string, body: string) => http.post<CaseDetail>(`${base(ref)}/comments`, { body }),
  editComment: (ref: string, id: string, body: string) => http.patch<CaseDetail>(`${base(ref)}/comments/${enc(id)}`, { body }),
  deleteComment: (ref: string, id: string) => http.del<CaseDetail>(`${base(ref)}/comments/${enc(id)}`),
  link: (ref: string, body: LinkInput) => http.post<CaseDetail>(`${base(ref)}/links`, body),
  unlink: (ref: string, id: string) => http.del<CaseDetail>(`${base(ref)}/links/${enc(id)}`),
  watch: (ref: string, on: boolean) => (on ? http.post<CaseDetail>(`${base(ref)}/watch`, {}) : http.del<CaseDetail>(`${base(ref)}/watch`)),
  addWatchers: (ref: string, userIds: string[]) => http.post<CaseDetail>(`${base(ref)}/watchers`, { userIds }),
  removeWatcher: (ref: string, userId: string) => http.del<CaseDetail>(`${base(ref)}/watchers/${enc(userId)}`),
  attach: (ref: string, body: { name: string; contentType: string; data: string }) => http.post<CaseDetail>(`${base(ref)}/attachments`, body),
  attachmentUrl: (ref: string, id: string, inline = false) => `/api/v1${base(ref)}/attachments/${enc(id)}${inline ? '?inline=1' : ''}`,
  deleteAttachment: (ref: string, id: string) => http.del<CaseDetail>(`${base(ref)}/attachments/${enc(id)}`),
  createTicket: (ref: string, body: { connectionId?: string | null; externalKey?: string | null }) => http.post<CaseDetail>(`${base(ref)}/tickets`, body),
  refreshTicket: (ref: string, id: string) => http.post<CaseDetail>(`${base(ref)}/tickets/${enc(id)}/refresh`, {}),
  unlinkTicket: (ref: string, id: string) => http.del<CaseDetail>(`${base(ref)}/tickets/${enc(id)}`),

  projects: (archived = false) => http.get<CaseProjectSummary[]>('/case-projects', { archived: archived ? 1 : undefined }),
  project: (id: string) => http.get<CaseProjectSummary>(projectBase(id)),
  createProject: (body: ProjectInput) => http.post<CaseProjectSummary>('/case-projects', body),
  updateProject: (id: string, body: ProjectInput) => http.patch<CaseProjectSummary>(projectBase(id), body),
  deleteProject: (id: string) => http.del(projectBase(id)),
  createRule: (projectId: string, body: RuleInput) => http.post<CaseRule[]>(`${projectBase(projectId)}/rules`, body),
  updateRule: (projectId: string, ruleId: string, body: RuleInput) => http.patch<CaseRule[]>(`${projectBase(projectId)}/rules/${enc(ruleId)}`, body),
  deleteRule: (projectId: string, ruleId: string) => http.del<CaseRule[]>(`${projectBase(projectId)}/rules/${enc(ruleId)}`),
  reorderRules: (projectId: string, ids: string[]) => http.post<CaseRule[]>(`${projectBase(projectId)}/rules/reorder`, { ids }),

  views: () => http.get<CaseView[]>('/case-views'),
  createView: (body: ViewInput) => http.post<CaseView>('/case-views', body),
  updateView: (id: string, body: ViewInput) => http.patch<CaseView>(`/case-views/${enc(id)}`, body),
  deleteView: (id: string) => http.del(`/case-views/${enc(id)}`),

  templates: () => http.get<CaseTemplate[]>('/case-templates'),
  createTemplate: (body: TemplateInput) => http.post<CaseTemplate>('/case-templates', body),
  updateTemplate: (id: string, body: TemplateInput) => http.patch<CaseTemplate>(`/case-templates/${enc(id)}`, body),
  deleteTemplate: (id: string) => http.del(`/case-templates/${enc(id)}`),

  connectionOptions: () => http.get<ConnectionOption[]>('/case-connections/options'),
  connections: () => http.get<CaseConnection[]>('/case-connections'),
  createConnection: (body: ConnectionInput) => http.post<CaseConnection>('/case-connections', body),
  updateConnection: (id: string, body: ConnectionInput) => http.patch<CaseConnection>(`/case-connections/${enc(id)}`, body),
  deleteConnection: (id: string) => http.del(`/case-connections/${enc(id)}`),
  testConnection: (id: string) => http.post<{ ok: boolean; message: string; connection: CaseConnection }>(`/case-connections/${enc(id)}/test`, {}),
  rotateHook: (id: string) => http.post<CaseConnection>(`/case-connections/${enc(id)}/rotate-hook`, {}),

  integrations: (incident: string) => http.get<IncidentIntegrations>(integrationsBase(incident)),
  addIntegration: (incident: string, body: { kind: 'slack' | 'teams' | 'bridge' | 'ticket'; connectionId?: string | null; externalKey?: string | null }) =>
    http.post<IncidentIntegrations>(integrationsBase(incident), body),
  refreshIntegration: (incident: string, linkId: string) => http.post<IncidentIntegrations>(`${integrationsBase(incident)}/${enc(linkId)}/refresh`, {}),
  removeIntegration: (incident: string, linkId: string) => http.del<IncidentIntegrations>(`${integrationsBase(incident)}/${enc(linkId)}`),
};

// Every key starts with 'cases', so one invalidation refreshes lists, boards, counts and analytics.
export const caseKeys = {
  all: ['cases'] as const,
  list: (f: CaseFilters, page: object) => ['cases', 'list', f, page] as const,
  detail: (ref: string) => ['cases', 'detail', ref] as const,
  facets: ['cases', 'facets'] as const,
  analytics: (q: object) => ['cases', 'analytics', q] as const,
  projects: (archived: boolean) => ['cases', 'projects', archived] as const,
  views: ['cases', 'views'] as const,
  templates: ['cases', 'templates'] as const,
  connectionOptions: ['cases', 'connection-options'] as const,
  connections: ['cases', 'connections'] as const,
};

export const integrationKey = (incident: string) => ['incident-integrations', incident] as const;

export const useCases = (f: CaseFilters, page: { limit: number; offset: number }, opts: { enabled?: boolean } = {}) =>
  useQuery({
    queryKey: caseKeys.list(f, page),
    queryFn: () => casesApi.list(f, page),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
    enabled: opts.enabled ?? true,
  });

export const useCase = (ref: string | undefined) =>
  useQuery({ queryKey: caseKeys.detail(ref ?? ''), queryFn: () => casesApi.get(ref!), enabled: Boolean(ref), refetchInterval: 30_000 });

export const useCaseProjects = (archived = false) =>
  useQuery({ queryKey: caseKeys.projects(archived), queryFn: () => casesApi.projects(archived), staleTime: 30_000 });

export const useCaseFacets = () => useQuery({ queryKey: caseKeys.facets, queryFn: casesApi.facets, staleTime: 60_000 });

export const useCaseViews = () => useQuery({ queryKey: caseKeys.views, queryFn: casesApi.views });

export const useCaseTemplates = () => useQuery({ queryKey: caseKeys.templates, queryFn: casesApi.templates, staleTime: 60_000 });

export const useConnectionOptions = () => useQuery({ queryKey: caseKeys.connectionOptions, queryFn: casesApi.connectionOptions, staleTime: 60_000 });

export const useConnections = (enabled = true) => useQuery({ queryKey: caseKeys.connections, queryFn: casesApi.connections, enabled });

export const useCaseAnalytics = (q: { days: number; projectId?: string }) =>
  useQuery({ queryKey: caseKeys.analytics(q), queryFn: () => casesApi.analytics(q), placeholderData: keepPreviousData });

export const useIncidentIntegrations = (incident: string) =>
  useQuery({ queryKey: integrationKey(incident), queryFn: () => casesApi.integrations(incident), refetchInterval: 30_000 });

/** Mutation returning the updated case: the detail cache is replaced right away and every case query refetches. */
export function useCaseAction<V = void>(
  ref: string,
  fn: (vars: V) => Promise<CaseDetail>,
  opts: { success?: string | ((d: CaseDetail, v: V) => string | undefined); onSuccess?: (d: CaseDetail, v: V) => void } = {},
) {
  const qc = useQueryClient();
  return useAction(fn, {
    invalidate: ['cases', 'incident-integrations'],
    success: opts.success,
    onSuccess: (d, v) => {
      qc.setQueryData(caseKeys.detail(ref), d);
      opts.onSuccess?.(d, v);
    },
  });
}

/** PATCH /cases/:ref with an optional toast. */
export const useUpdateCase = (ref: string, success?: string) => useCaseAction(ref, (body: CasePatch) => casesApi.update(ref, body), { success });

/** Mutation on an incident's collaboration panel; the panel cache is replaced with the response. */
export function useIntegrationAction<V = void>(incident: string, fn: (vars: V) => Promise<IncidentIntegrations>, success?: string | ((d: IncidentIntegrations, v: V) => string | undefined)) {
  const qc = useQueryClient();
  return useAction(fn, {
    invalidate: ['incidents', 'cases'],
    success,
    onSuccess: (d) => {
      qc.setQueryData(integrationKey(incident), d);
    },
  });
}

/** Reads a File as base64 (without the data: prefix) for the attachments API. */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result ?? '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsDataURL(file);
  });
}
