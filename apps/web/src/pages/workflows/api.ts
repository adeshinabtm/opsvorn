import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  ApprovalRecord,
  ConnectionKind,
  ConnectionSummary,
  RunDetail,
  RunStatus,
  RunSummary,
  ValidationIssue,
  WorkflowDefinition,
  WorkflowDetail,
  WorkflowEventRecord,
  WorkflowOptions,
  WorkflowSaveResult,
  WorkflowSummary,
  WorkflowTemplateInfo,
  WorkflowVersionInfo,
} from '@shared/workflows';
import { ACTIVE_RUN_STATUSES } from '@shared/workflows';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

export interface WorkflowMeta {
  name: string;
  description?: string;
  team?: string;
  tags?: string[];
  enabled?: boolean;
  runbook?: boolean;
}

export interface WorkflowListQuery {
  q?: string;
  trigger?: string;
  enabled?: 'true' | 'false';
  runbook?: boolean;
}

export interface RunListQuery {
  workflowId?: string;
  status?: string;
  trigger?: string;
  alertId?: number;
  incidentId?: string;
  before?: number;
  limit?: number;
}

export interface ConnectionInput {
  name: string;
  kind: ConnectionKind;
  description?: string;
  config?: Record<string, unknown>;
  /** Only changed secrets; null clears one. */
  secrets?: Record<string, string | null>;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  durationMs: number;
}

export interface RunInput {
  inputs?: Record<string, unknown>;
  alertId?: number;
  incidentId?: string;
}

export const wfApi = {
  list: (q: WorkflowListQuery = {}) => http.get<WorkflowSummary[]>('/workflows', { ...q, runbook: q.runbook ? 'true' : undefined }),
  get: (id: string) => http.get<WorkflowDetail>(`/workflows/${id}`),
  create: (body: WorkflowMeta & { definition?: WorkflowDefinition; note?: string }) => http.post<WorkflowSaveResult>('/workflows', body),
  save: (id: string, body: WorkflowMeta & { definition: WorkflowDefinition; baseVersion?: number; note?: string }) => http.put<WorkflowSaveResult>(`/workflows/${id}`, body),
  patch: (id: string, body: Partial<WorkflowMeta>) => http.patch<WorkflowDetail>(`/workflows/${id}`, body),
  remove: (id: string) => http.del<void>(`/workflows/${id}`),
  duplicate: (id: string) => http.post<WorkflowSaveResult>(`/workflows/${id}/duplicate`, {}),
  validate: (definition: WorkflowDefinition) => http.post<{ issues: ValidationIssue[] }>('/workflows/validate', { definition }),
  options: () => http.get<WorkflowOptions>('/workflows/options'),
  templates: () => http.get<WorkflowTemplateInfo[]>('/workflows/templates'),
  fromTemplate: (key: string) => http.post<WorkflowSaveResult>(`/workflows/templates/${key}`, {}),
  versions: (id: string) => http.get<WorkflowVersionInfo[]>(`/workflows/${id}/versions`),
  version: (id: string, version: number) => http.get<Omit<WorkflowVersionInfo, 'stepCount' | 'triggerType'> & { definition: WorkflowDefinition }>(`/workflows/${id}/versions/${version}`),
  restore: (id: string, version: number) => http.post<WorkflowSaveResult>(`/workflows/${id}/versions/${version}/restore`, {}),
  run: (id: string, body: RunInput) => http.post<RunSummary>(`/workflows/${id}/run`, body),
  rotateWebhook: (id: string, signing: boolean) => http.post<{ url: string; token: string; secret: string | null }>(`/workflows/${id}/webhook`, { signing }),
  runs: (q: RunListQuery = {}) => http.get<RunSummary[]>('/workflows/runs', { ...q }),
  runDetail: (id: string) => http.get<RunDetail>(`/workflows/runs/${id}`),
  cancel: (id: string) => http.post<RunSummary>(`/workflows/runs/${id}/cancel`, {}),
  rerun: (id: string, body: { fromStep?: string | null; latest?: boolean }) => http.post<RunSummary>(`/workflows/runs/${id}/rerun`, body),
  approvals: (q: { status?: 'pending' | 'decided' | 'all'; mine?: boolean } = {}) =>
    http.get<ApprovalRecord[]>('/workflows/approvals', { status: q.status, mine: q.mine ? 'true' : undefined }),
  decide: (id: string, decision: 'approve' | 'reject', comment: string) => http.post<ApprovalRecord>(`/workflows/approvals/${id}`, { decision, comment }),
  events: (limit = 100) => http.get<WorkflowEventRecord[]>('/workflows/events', { limit }),
  connections: () => http.get<ConnectionSummary[]>('/workflows/connections'),
  createConnection: (body: ConnectionInput) => http.post<ConnectionSummary>('/workflows/connections', body),
  updateConnection: (id: string, body: ConnectionInput) => http.put<ConnectionSummary>(`/workflows/connections/${id}`, body),
  deleteConnection: (id: string) => http.del<void>(`/workflows/connections/${id}`),
  testConnection: (id: string) => http.post<ConnectionTestResult>(`/workflows/connections/${id}/test`, {}),
  testDraft: (body: ConnectionInput & { id?: string }) => http.post<ConnectionTestResult>('/workflows/connections/test', body),
};

/** Query key prefixes, so one invalidation refreshes every view of a kind. */
export const WF = {
  list: 'wf-list',
  one: 'wf',
  runs: 'wf-runs',
  run: 'wf-run',
  approvals: 'wf-approvals',
  events: 'wf-events',
  connections: 'wf-connections',
  versions: 'wf-versions',
  options: 'wf-options',
  templates: 'wf-templates',
} as const;

/** Everything a run or a save can change. */
export const RUN_INVALIDATE = [WF.runs, WF.run, WF.list, WF.one, WF.approvals];

const isActive = (s: RunStatus) => ACTIVE_RUN_STATUSES.includes(s);

export const useWorkflows = (q: WorkflowListQuery = {}) =>
  useQuery({ queryKey: [WF.list, q], queryFn: () => wfApi.list(q), placeholderData: keepPreviousData, refetchInterval: 30_000 });

export const useWorkflow = (id: string | undefined) => useQuery({ queryKey: [WF.one, id], queryFn: () => wfApi.get(id!), enabled: Boolean(id) });

export const useWorkflowOptions = () => useQuery({ queryKey: [WF.options], queryFn: wfApi.options, staleTime: 60_000 });

export const useTemplates = () => useQuery({ queryKey: [WF.templates], queryFn: wfApi.templates, staleTime: Infinity });

export const useVersions = (id: string | undefined) => useQuery({ queryKey: [WF.versions, id], queryFn: () => wfApi.versions(id!), enabled: Boolean(id) });

export const useRuns = (q: RunListQuery, opts: { enabled?: boolean } = {}) =>
  useQuery({
    queryKey: [WF.runs, q],
    queryFn: () => wfApi.runs(q),
    placeholderData: keepPreviousData,
    enabled: opts.enabled ?? true,
    // Poll quickly while something is running so the list follows along.
    refetchInterval: (query) => ((query.state.data ?? []).some((r) => isActive(r.status)) ? 2_000 : 20_000),
  });

export const useRun = (id: string | undefined) =>
  useQuery({
    queryKey: [WF.run, id],
    queryFn: () => wfApi.runDetail(id!),
    enabled: Boolean(id),
    refetchInterval: (query) => (query.state.data && isActive(query.state.data.status) ? 1_200 : false),
  });

export const useApprovals = (status: 'pending' | 'decided' | 'all' = 'pending') =>
  useQuery({ queryKey: [WF.approvals, status], queryFn: () => wfApi.approvals({ status }), refetchInterval: 15_000 });

export const useEvents = () => useQuery({ queryKey: [WF.events], queryFn: () => wfApi.events(150), refetchInterval: 10_000 });

export const useConnections = () => useQuery({ queryKey: [WF.connections], queryFn: wfApi.connections });

export function useDecide(onDone?: (a: ApprovalRecord) => void) {
  return useAction((v: { id: string; decision: 'approve' | 'reject'; comment: string }) => wfApi.decide(v.id, v.decision, v.comment), {
    invalidate: RUN_INVALIDATE,
    success: (a) => (a.status === 'approved' ? 'Approved; the run continues' : 'Rejected'),
    onSuccess: onDone,
  });
}
