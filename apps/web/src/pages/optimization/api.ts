// API client and react-query hooks for resource optimization (/api/v1/optimization).
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  ChangeStatus,
  NodeInfo,
  NodePool,
  OptChange,
  OptOverview,
  OptPolicy,
  OptPolicyInput,
  OptRisk,
  OptRun,
  OptSettings,
  OptSnapshot,
  PatchFormat,
  PolicyMatch,
  PullRequestInfo,
  RecommendationStatus,
  VerificationStatus,
  WorkloadDetail,
  WorkloadKind,
  WorkloadListResponse,
  WorkloadRecommendation,
} from '@shared/optimization';
import { http } from '../../lib/api';

const enc = encodeURIComponent;

export type WorkloadSort = 'savings' | 'cost' | 'risk' | 'name' | 'efficiency' | 'confidence';

export interface WorkloadQuery {
  cluster?: string;
  namespace?: string;
  kind?: WorkloadKind;
  /** Comma-separated actions. */
  action?: string;
  status?: RecommendationStatus | 'all';
  risk?: OptRisk;
  q?: string;
  sort?: WorkloadSort;
  limit?: number;
  offset?: number;
}

export interface NodeQuery {
  cluster?: string;
  pool?: string;
  state?: NodeInfo['state'];
}

export interface ChangeQuery {
  status?: ChangeStatus;
  verify?: VerificationStatus;
  cluster?: string;
  key?: string;
  limit?: number;
}

export type ApplyChoice = 'patch' | 'kubectl' | 'helm' | 'manual';

export interface PatchResponse {
  format: PatchFormat;
  content: string;
  filename: string;
}

export interface PullRequestResult {
  pullRequest: PullRequestInfo;
  change: OptChange | null;
  snapshot: string | null;
}

export interface PolicyPreview {
  matched: number;
  total: number;
  sample: Array<{ id: string; cluster: string; namespace: string; kind: WorkloadKind; name: string }>;
}

export type OptSettingsPatch = Partial<Omit<OptSettings, 'pullRequest'>> & {
  pullRequest?: Partial<Omit<OptSettings['pullRequest'], 'tokenSet'>>;
  /** A new GitHub token, or null to clear it; omit to keep the stored one. */
  githubToken?: string | null;
};

export type SnapshotInput =
  | { kind: 'manifests'; name?: string; cluster: string; content: unknown }
  | { kind: 'repo'; name?: string; cluster?: string; files: Array<{ path: string; content: string }> };

export interface SnapshotResult {
  snapshot: OptSnapshot;
  summary: { kinds: Record<string, number>; workloads: number; nodes: number; dropped: number; warnings: string[] };
}

export interface SnapshotFiles {
  snapshot: OptSnapshot;
  files: Array<{ path: string; bytes: number }>;
}

export interface NodesResponse {
  nodes: NodeInfo[];
  pools: NodePool[];
  currency: string;
}

const base = '/optimization';

export const optApi = {
  overview: () => http.get<OptOverview>(`${base}/overview`),
  workloads: (q: WorkloadQuery) => http.get<WorkloadListResponse>(`${base}/workloads`, { ...q }),
  workload: (id: string) => http.get<WorkloadDetail>(`${base}/workloads/${enc(id)}`),
  patch: (id: string, format: PatchFormat) => http.get<PatchResponse>(`${base}/workloads/${enc(id)}/patch`, { format }),
  apply: (id: string, body: { method: ApplyChoice; note?: string }) => http.post<OptChange>(`${base}/workloads/${enc(id)}/apply`, body),
  pullRequest: (id: string, body: { open: boolean; branch?: string }) => http.post<PullRequestResult>(`${base}/workloads/${enc(id)}/pull-request`, body),
  dismiss: (id: string, reason?: string) => http.post<WorkloadRecommendation>(`${base}/workloads/${enc(id)}/dismiss`, reason ? { reason } : {}),
  reopen: (id: string) => http.post<WorkloadRecommendation>(`${base}/workloads/${enc(id)}/reopen`, {}),

  run: () => http.post<OptRun>(`${base}/run`, {}),
  runs: (limit = 20) => http.get<{ runs: OptRun[] }>(`${base}/runs`, { limit }),

  nodes: (q: NodeQuery) => http.get<NodesResponse>(`${base}/nodes`, { ...q }),

  changes: (q: ChangeQuery) => http.get<{ changes: OptChange[] }>(`${base}/changes`, { ...q }),
  change: (id: string) => http.get<OptChange>(`${base}/changes/${enc(id)}`),
  verify: (id: string) => http.post<OptChange>(`${base}/changes/${enc(id)}/verify`, {}),
  revert: (id: string, note?: string) => http.post<OptChange>(`${base}/changes/${enc(id)}/revert`, note ? { note } : {}),
  markApplied: (id: string) => http.post<OptChange>(`${base}/changes/${enc(id)}/mark-applied`, {}),

  policies: () => http.get<{ policies: OptPolicy[] }>(`${base}/policies`),
  createPolicy: (body: OptPolicyInput) => http.post<OptPolicy>(`${base}/policies`, body),
  updatePolicy: (id: string, body: OptPolicyInput) => http.put<OptPolicy>(`${base}/policies/${enc(id)}`, body),
  deletePolicy: (id: string) => http.del<void>(`${base}/policies/${enc(id)}`),
  previewPolicy: (match: PolicyMatch) => http.post<PolicyPreview>(`${base}/policies/preview`, { match }),

  settings: () => http.get<OptSettings>(`${base}/settings`),
  saveSettings: (patch: OptSettingsPatch) => http.put<OptSettings>(`${base}/settings`, patch),

  snapshots: () => http.get<{ snapshots: OptSnapshot[] }>(`${base}/snapshots`),
  snapshot: (id: string) => http.get<SnapshotFiles>(`${base}/snapshots/${enc(id)}`),
  createSnapshot: (body: SnapshotInput) => http.post<SnapshotResult>(`${base}/snapshots`, body),
  deleteSnapshot: (id: string) => http.del<void>(`${base}/snapshots/${enc(id)}`),
};

/** Every optimization query lives under this key prefix, so one invalidation refreshes the section. */
export const OPT_KEY = ['optimization'] as const;

const live = { placeholderData: keepPreviousData } as const;

export const useOptOverview = () => useQuery({ queryKey: [...OPT_KEY, 'overview'], queryFn: optApi.overview, refetchInterval: 60_000 });
export const useWorkloads = (q: WorkloadQuery) => useQuery({ queryKey: [...OPT_KEY, 'workloads', q], queryFn: () => optApi.workloads(q), refetchInterval: 120_000, ...live });
export const useWorkload = (id: string | undefined) =>
  useQuery({ queryKey: [...OPT_KEY, 'workload', id], queryFn: () => optApi.workload(id!), enabled: Boolean(id) });
export const usePatch = (id: string | undefined, format: PatchFormat, enabled = true) =>
  useQuery({ queryKey: [...OPT_KEY, 'patch', id, format], queryFn: () => optApi.patch(id!, format), enabled: enabled && Boolean(id), retry: false, ...live });
export const useRuns = (limit = 20) => useQuery({ queryKey: [...OPT_KEY, 'runs', limit], queryFn: () => optApi.runs(limit), refetchInterval: 30_000 });
export const useNodes = (q: NodeQuery) => useQuery({ queryKey: [...OPT_KEY, 'nodes', q], queryFn: () => optApi.nodes(q), refetchInterval: 120_000, ...live });
export const useChanges = (q: ChangeQuery) => useQuery({ queryKey: [...OPT_KEY, 'changes', q], queryFn: () => optApi.changes(q), refetchInterval: 60_000, ...live });
export const useChange = (id: string | null | undefined) =>
  useQuery({ queryKey: [...OPT_KEY, 'change', id], queryFn: () => optApi.change(id!), enabled: Boolean(id) });
export const useOptPolicies = () => useQuery({ queryKey: [...OPT_KEY, 'policies'], queryFn: optApi.policies });
export const usePolicyPreview = (match: PolicyMatch, enabled = true) =>
  useQuery({ queryKey: [...OPT_KEY, 'policy-preview', match], queryFn: () => optApi.previewPolicy(match), enabled, retry: false, ...live });
export const useOptSettings = () => useQuery({ queryKey: [...OPT_KEY, 'settings'], queryFn: optApi.settings });
export const useSnapshots = () => useQuery({ queryKey: [...OPT_KEY, 'snapshots'], queryFn: optApi.snapshots });
export const useSnapshot = (id: string | null) =>
  useQuery({ queryKey: [...OPT_KEY, 'snapshot', id], queryFn: () => optApi.snapshot(id!), enabled: Boolean(id) });
