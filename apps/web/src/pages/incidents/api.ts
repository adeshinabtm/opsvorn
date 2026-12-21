import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  IncidentAnalytics,
  IncidentCounts,
  IncidentDetail,
  IncidentImpact,
  IncidentListItem,
  IncidentPostmortem,
  IncidentResponder,
  IncidentRule,
  IncidentSettings,
  IncidentSeverity,
  IncidentState,
  IncidentStatus,
  IncidentTask,
  IncidentTaskWithIncident,
  IncidentTimelineEntry,
  LinkKind,
  PostmortemStatus,
  TIMELINE_GROUPS,
} from '@shared/incidents';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

export type IncidentSort = 'default' | 'newest' | 'oldest' | 'severity' | 'updated';
export type TimelineGroup = keyof typeof TIMELINE_GROUPS;

/** Filters understood by GET /incidents and /incidents/counts. Lists are comma separated. */
export interface IncidentQuery {
  state?: string;
  severity?: string;
  serviceId?: string;
  /** A user id or "me". */
  commanderId?: string;
  q?: string;
  from?: string;
  to?: string;
  statusPageId?: string;
  alertId?: number;
  monitorId?: string;
  tag?: string;
  customerImpact?: boolean;
  status?: 'open' | 'resolved';
  sort?: IncidentSort;
  limit?: number;
  offset?: number;
}

export interface DeclareInput {
  title?: string;
  severity?: IncidentSeverity;
  summary?: string;
  customerImpact?: boolean;
  impactScope?: string;
  serviceIds?: string[];
  tags?: string[];
  commanderId?: string | null;
  roles?: Record<string, string>;
  private?: boolean;
  statusPageId?: string | null;
  publicTitle?: string | null;
  impact?: IncidentImpact;
  componentIds?: string[];
  status?: IncidentStatus;
  message?: string | null;
  fromAlertId?: number;
  fromMonitorId?: string;
  alertIds?: number[];
  monitorIds?: string[];
  page?: { policyIds?: string[]; userIds?: string[]; message?: string };
  notifyChannelIds?: string[];
}

export interface IncidentPatch {
  title?: string;
  publicTitle?: string | null;
  severity?: IncidentSeverity;
  state?: IncidentState;
  summary?: string;
  rootCause?: string;
  customerImpact?: boolean;
  impactScope?: string;
  impactStartedAt?: string | null;
  impactEndedAt?: string | null;
  serviceIds?: string[];
  tags?: string[];
  commanderId?: string | null;
  roles?: Record<string, string | null>;
  detectedAt?: string | null;
  private?: boolean;
  statusPageId?: string | null;
  impact?: IncidentImpact;
  componentIds?: string[];
  /** Posted as a public update together with the change (status-page incidents). */
  publicMessage?: string | null;
}

export type NoteInput =
  | { type: 'note'; body: string; at?: string; starred?: boolean }
  | { type: 'link'; url: string; title?: string; kind?: LinkKind; body?: string; at?: string; starred?: boolean };

export interface TaskInput {
  title: string;
  description?: string;
  followUp?: boolean;
  assigneeId?: string | null;
  dueAt?: string | null;
  done?: boolean;
}

export interface RuleInput {
  name: string;
  enabled?: boolean;
  match?: Partial<IncidentRule['match']>;
  actions?: Partial<IncidentRule['actions']>;
}

const enc = encodeURIComponent;
const base = (ref: string) => `/incidents/${enc(ref)}`;

export const incidentsApi = {
  list: (q: IncidentQuery) => http.get<IncidentListItem[]>('/incidents', { ...q }),
  counts: (q: IncidentQuery) => http.get<IncidentCounts>('/incidents/counts', { ...q, sort: undefined, limit: undefined, offset: undefined }),
  analytics: (q: { from?: string; to?: string; serviceId?: string; severity?: string }) => http.get<IncidentAnalytics>('/incidents/analytics', q),
  followUps: (q: { status?: 'open' | 'done' | 'all'; assigneeId?: string; all?: boolean; limit?: number }) =>
    http.get<IncidentTaskWithIncident[]>('/incidents/follow-ups', { ...q, all: q.all ? 1 : undefined }),

  settings: () => http.get<IncidentSettings>('/incidents/settings'),
  saveRoles: (roles: Array<{ key?: string; name: string; description: string }>) => http.put<IncidentSettings>('/incidents/settings/roles', { roles }),
  createRule: (body: RuleInput) => http.post<IncidentRule>('/incidents/settings/rules', body),
  updateRule: (id: string, body: Partial<RuleInput>) => http.patch<IncidentRule>(`/incidents/settings/rules/${enc(id)}`, body),
  deleteRule: (id: string) => http.del(`/incidents/settings/rules/${enc(id)}`),

  declare: (body: DeclareInput) => http.post<IncidentDetail>('/incidents', body),
  get: (ref: string) => http.get<IncidentDetail>(base(ref)),
  update: (ref: string, body: IncidentPatch) => http.patch<IncidentDetail>(base(ref), body),
  remove: (ref: string) => http.del(base(ref)),
  postUpdate: (ref: string, body: { status: IncidentStatus; message: string }) => http.post<IncidentDetail>(`${base(ref)}/updates`, body),

  timeline: (ref: string, q: { group?: TimelineGroup | ''; starred?: boolean }) =>
    http.get<IncidentTimelineEntry[]>(`${base(ref)}/timeline`, { group: q.group || undefined, starred: q.starred ? 1 : undefined }),
  addNote: (ref: string, body: NoteInput) => http.post<IncidentTimelineEntry>(`${base(ref)}/timeline`, body),
  editNote: (ref: string, entryId: string, body: { body?: string; at?: string; url?: string; title?: string; kind?: LinkKind }) =>
    http.patch<IncidentTimelineEntry>(`${base(ref)}/timeline/${enc(entryId)}`, body),
  deleteNote: (ref: string, entryId: string) => http.del(`${base(ref)}/timeline/${enc(entryId)}`),
  star: (ref: string, entryId: string, starred: boolean) => http.post<IncidentTimelineEntry>(`${base(ref)}/timeline/${enc(entryId)}/star`, { starred }),

  tasks: (ref: string) => http.get<IncidentTask[]>(`${base(ref)}/tasks`),
  createTask: (ref: string, body: TaskInput) => http.post<IncidentTask>(`${base(ref)}/tasks`, body),
  updateTask: (ref: string, taskId: string, body: Partial<TaskInput>) => http.patch<IncidentTask>(`${base(ref)}/tasks/${enc(taskId)}`, body),
  deleteTask: (ref: string, taskId: string) => http.del(`${base(ref)}/tasks/${enc(taskId)}`),

  responders: (ref: string) => http.get<IncidentResponder[]>(`${base(ref)}/responders`),
  page: (ref: string, body: { policyIds: string[]; userIds: string[]; message?: string }) =>
    http.post<{ paged: number; alreadyPaged: number; responders: IncidentResponder[] }>(`${base(ref)}/responders`, body),
  repage: (ref: string, rid: string) => http.post<IncidentResponder[]>(`${base(ref)}/responders/${enc(rid)}/repage`, {}),
  release: (ref: string, rid: string) => http.post<IncidentResponder[]>(`${base(ref)}/responders/${enc(rid)}/release`, {}),

  linkAlert: (ref: string, alertId: number) => http.post<IncidentDetail>(`${base(ref)}/alerts`, { alertId }),
  unlinkAlert: (ref: string, alertId: number) => http.del<IncidentDetail>(`${base(ref)}/alerts/${alertId}`),
  linkMonitor: (ref: string, monitorId: string) => http.post<IncidentDetail>(`${base(ref)}/monitors`, { monitorId }),
  unlinkMonitor: (ref: string, monitorId: string) => http.del<IncidentDetail>(`${base(ref)}/monitors/${enc(monitorId)}`),

  postmortem: (ref: string) => http.get<IncidentPostmortem>(`${base(ref)}/postmortem`),
  generatePostmortem: (ref: string, overwrite = false) => http.post<IncidentPostmortem>(`${base(ref)}/postmortem/generate`, { overwrite }),
  savePostmortem: (ref: string, body: { content?: string; status?: PostmortemStatus }) => http.put<IncidentPostmortem>(`${base(ref)}/postmortem`, body),
  exportUrl: (ref: string) => `/api/v1${base(ref)}/postmortem/export`,
};

// Every key starts with 'incidents' so the SSE 'incident' event (lib/live.ts) refreshes all of them.
export const incidentKeys = {
  all: ['incidents'] as const,
  list: (q: IncidentQuery) => ['incidents', 'list', q] as const,
  counts: (q: IncidentQuery) => ['incidents', 'counts', q] as const,
  detail: (ref: string) => ['incidents', 'detail', ref] as const,
  timeline: (ref: string, q: object) => ['incidents', 'timeline', ref, q] as const,
  tasks: (ref: string) => ['incidents', 'tasks', ref] as const,
  responders: (ref: string) => ['incidents', 'responders', ref] as const,
  postmortem: (ref: string) => ['incidents', 'postmortem', ref] as const,
  analytics: (q: object) => ['incidents', 'analytics', q] as const,
  followUps: (q: object) => ['incidents', 'follow-ups', q] as const,
  settings: ['incidents', 'settings'] as const,
};

/** Invalidated after any incident write (incidents show up on status pages and the overview too). */
export const INCIDENT_INVALIDATE = ['incidents', 'status-pages', 'status-page', 'overview'];

export const useIncidentList = (q: IncidentQuery, opts: { enabled?: boolean } = {}) =>
  useQuery({ queryKey: incidentKeys.list(q), queryFn: () => incidentsApi.list(q), placeholderData: keepPreviousData, enabled: opts.enabled ?? true });

export const useIncidentCounts = (q: IncidentQuery) =>
  useQuery({ queryKey: incidentKeys.counts(q), queryFn: () => incidentsApi.counts(q), placeholderData: keepPreviousData });

export const useIncident = (ref: string | undefined) =>
  useQuery({ queryKey: incidentKeys.detail(ref ?? ''), queryFn: () => incidentsApi.get(ref!), enabled: Boolean(ref) });

export const useTimeline = (ref: string, q: { group?: TimelineGroup | ''; starred?: boolean }) =>
  useQuery({ queryKey: incidentKeys.timeline(ref, q), queryFn: () => incidentsApi.timeline(ref, q), placeholderData: keepPreviousData });

export const useTasks = (ref: string) => useQuery({ queryKey: incidentKeys.tasks(ref), queryFn: () => incidentsApi.tasks(ref) });

export const useResponders = (ref: string) =>
  useQuery({ queryKey: incidentKeys.responders(ref), queryFn: () => incidentsApi.responders(ref), refetchInterval: 30_000 });

export const usePostmortem = (ref: string) => useQuery({ queryKey: incidentKeys.postmortem(ref), queryFn: () => incidentsApi.postmortem(ref) });

export const useIncidentAnalytics = (q: { from?: string; to?: string; serviceId?: string; severity?: string }) =>
  useQuery({ queryKey: incidentKeys.analytics(q), queryFn: () => incidentsApi.analytics(q), placeholderData: keepPreviousData });

export const useFollowUps = (q: { status?: 'open' | 'done' | 'all'; assigneeId?: string; all?: boolean }) =>
  useQuery({ queryKey: incidentKeys.followUps(q), queryFn: () => incidentsApi.followUps(q), placeholderData: keepPreviousData });

export const useIncidentSettings = () => useQuery({ queryKey: incidentKeys.settings, queryFn: incidentsApi.settings, staleTime: 60_000 });

/**
 * Mutation returning the updated incident: the detail cache is replaced right away (so the page
 * reflects the change before the refetch) and every incident query is invalidated.
 */
export function useIncidentAction<V>(
  ref: string,
  fn: (vars: V) => Promise<IncidentDetail>,
  opts: { success?: string | ((d: IncidentDetail, v: V) => string | undefined); onSuccess?: (d: IncidentDetail, v: V) => void; invalidate?: string[] } = {},
) {
  const qc = useQueryClient();
  return useAction(fn, {
    invalidate: [...INCIDENT_INVALIDATE, ...(opts.invalidate ?? [])],
    success: opts.success,
    onSuccess: (d, v) => {
      qc.setQueryData(incidentKeys.detail(ref), d);
      opts.onSuccess?.(d, v);
    },
  });
}

/** PATCH /incidents/:ref with a toast. */
export const useUpdateIncident = (ref: string, success?: string | ((d: IncidentDetail, v: IncidentPatch) => string | undefined)) =>
  useIncidentAction(ref, (body: IncidentPatch) => incidentsApi.update(ref, body), { success: success ?? 'Incident updated' });
