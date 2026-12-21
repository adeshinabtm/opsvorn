import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  CodeFindingDetail,
  CodeFindingsPage,
  CodeRepoDetail,
  CodeRepoSummary,
  CodeRuleInfo,
  CodeScanSubmitResult,
  CodeScanSummary,
  CodeSecOverview,
  CodeSecretSummary,
  CodeSecSettings,
  CodeSeverity,
  FindingEvent,
  GateResult,
  IgnoreReason,
  SecretDetectorInfo,
} from '@shared/codesec';
import { ApiError, http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

export const BASE = '/code-security';
const KEY = 'codesec';

export const FINDING_SORTS = ['priority', 'severity', 'newest', 'oldest', 'sla', 'path', 'updated'] as const;
export type FindingSort = (typeof FINDING_SORTS)[number];

export type FindingQuery = {
  repo?: string;
  branch?: string;
  scan?: string;
  onlyNew?: boolean;
  state?: string;
  severity?: string;
  kind?: 'sast' | 'secret';
  rule?: string;
  tool?: string;
  cwe?: string;
  language?: string;
  reachable?: boolean;
  assignee?: string;
  q?: string;
  path?: string;
  slaBreached?: boolean;
  secret?: string;
  sort?: FindingSort;
  limit?: number;
  offset?: number;
};

export type ScanQuery = { repo?: string; branch?: string; pr?: number; kind?: 'sast' | 'sarif' | 'history'; status?: string; limit?: number; offset?: number };

export const useCodeOverview = () =>
  useQuery({ queryKey: [KEY, 'overview'], queryFn: () => http.get<CodeSecOverview>(`${BASE}/overview`), refetchInterval: 60_000 });

export const useCodeRepos = () =>
  useQuery({ queryKey: [KEY, 'repos'], queryFn: () => http.get<{ items: CodeRepoSummary[] }>(`${BASE}/repos`).then((r) => r.items), refetchInterval: 60_000 });

export const useCodeRepo = (id: string | undefined) =>
  useQuery({ queryKey: [KEY, 'repo', id], queryFn: () => http.get<CodeRepoDetail>(`${BASE}/repos/${id}`), enabled: Boolean(id), refetchInterval: 30_000 });

export const useCodeScans = (q: ScanQuery, enabled = true) =>
  useQuery({
    queryKey: [KEY, 'scans', q],
    queryFn: () => http.get<{ items: CodeScanSummary[]; total: number }>(`${BASE}/scans`, q),
    placeholderData: keepPreviousData,
    refetchInterval: 15_000,
    enabled,
  });

export const useCodeScan = (id: string | undefined) =>
  useQuery({
    queryKey: [KEY, 'scan', id],
    queryFn: () => http.get<CodeScanSummary>(`${BASE}/scans/${id}`),
    enabled: Boolean(id),
    refetchInterval: (q) => (q.state.data && (q.state.data.status === 'queued' || q.state.data.status === 'running') ? 2_000 : 30_000),
  });

export const useScanGate = (id: string | undefined, enabled = true) =>
  useQuery({ queryKey: [KEY, 'scan-gate', id], queryFn: () => http.get<GateResult>(`${BASE}/scans/${id}/gate`), enabled: Boolean(id) && enabled });

export const useCodeFindings = (q: FindingQuery, enabled = true) =>
  useQuery({
    queryKey: [KEY, 'findings', q],
    queryFn: () => http.get<CodeFindingsPage>(`${BASE}/findings`, q),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
    enabled,
  });

export const useCodeFinding = (id: string | undefined) =>
  useQuery({ queryKey: [KEY, 'finding', id], queryFn: () => http.get<CodeFindingDetail>(`${BASE}/findings/${id}`), enabled: Boolean(id) });

export const useCodeRules = () => useQuery({ queryKey: [KEY, 'rules'], queryFn: () => http.get<{ items: CodeRuleInfo[] }>(`${BASE}/rules`).then((r) => r.items) });

export const useSecretDetectors = () =>
  useQuery({ queryKey: [KEY, 'detectors'], queryFn: () => http.get<{ items: SecretDetectorInfo[] }>(`${BASE}/detectors`).then((r) => r.items), staleTime: Infinity });

export const useCodeSecrets = (q: { repo?: string; active?: boolean }) =>
  useQuery({
    queryKey: [KEY, 'secrets', q],
    queryFn: () => http.get<{ items: CodeSecretSummary[] }>(`${BASE}/secrets`, q).then((r) => r.items),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });

export const useCodeSettings = () => useQuery({ queryKey: [KEY, 'settings'], queryFn: () => http.get<CodeSecSettings>(`${BASE}/settings`) });

// ------------------------------------------------------------------ mutations

export interface FindingPatch {
  ignore?: { reason: Exclude<IgnoreReason, 'inline'>; comment?: string | null; until?: string | null } | null;
  assigneeId?: string | null;
  severity?: CodeSeverity | null;
}

export const useUpdateFinding = (id: string, success?: string) =>
  useAction((patch: FindingPatch) => http.patch<CodeFindingDetail>(`${BASE}/findings/${id}`, patch), { invalidate: [KEY], success });

export const useBulkUpdateFindings = () =>
  useAction((vars: FindingPatch & { ids: string[] }) => http.patch<{ updated: number }>(`${BASE}/findings`, vars), {
    invalidate: [KEY],
    success: (d) => `Updated ${d.updated} finding${d.updated === 1 ? '' : 's'}`,
  });

export const useAddComment = (id: string) =>
  useAction((text: string) => http.post<FindingEvent>(`${BASE}/findings/${id}/comments`, { text }), { invalidate: [[KEY, 'finding', id]], success: 'Comment added' });

export const useUpdateRepo = (id: string) =>
  useAction((patch: { services?: string[]; defaultBranch?: string; team?: string | null; url?: string | null }) => http.patch<CodeRepoSummary>(`${BASE}/repos/${id}`, patch), {
    invalidate: [KEY],
    success: 'Repository updated',
  });

export const useDeleteRepo = () => useAction((id: string) => http.del<void>(`${BASE}/repos/${id}`), { invalidate: [KEY], success: 'Repository deleted' });

export const useRefreshContext = (id: string) =>
  useAction(() => http.post<{ result: { services: string[]; reachable: number; updated: number }; repo: CodeRepoDetail }>(`${BASE}/repos/${id}/context`), {
    invalidate: [KEY],
    success: (d) => `Runtime context refreshed: ${d.result.reachable} finding${d.result.reachable === 1 ? '' : 's'} reachable in production`,
  });

export const useUpdateRule = () =>
  useAction((vars: { id: string; enabled?: boolean; severityOverride?: CodeSeverity | null }) => {
    const { id, ...body } = vars;
    return http.patch<CodeRuleInfo>(`${BASE}/rules/${encodeURIComponent(id)}`, body);
  }, { invalidate: [KEY] });

export const validateRules = (source: string) => http.post<{ valid: boolean; error: string | null; rules: CodeRuleInfo[] }>(`${BASE}/rules/validate`, { source });

export const useCreateCustomRules = () =>
  useAction((source: string) => http.post<{ items: CodeRuleInfo[] }>(`${BASE}/rules/custom`, { source }), {
    invalidate: [KEY],
    success: (d) => `Added ${d.items.length} custom rule${d.items.length === 1 ? '' : 's'}`,
  });

export const useUpdateCustomRule = () =>
  useAction((vars: { id: string; source: string }) => http.put<CodeRuleInfo>(`${BASE}/rules/custom/${encodeURIComponent(vars.id)}`, { source: vars.source }), {
    invalidate: [KEY],
    success: 'Rule saved',
  });

export const useDeleteCustomRule = () =>
  useAction((id: string) => http.del<void>(`${BASE}/rules/custom/${encodeURIComponent(id)}`), { invalidate: [KEY], success: 'Rule deleted' });

export const useSaveCodeSettings = () =>
  useAction((patch: Partial<CodeSecSettings>) => http.put<CodeSecSettings>(`${BASE}/settings`, patch), { invalidate: [KEY], success: 'Settings saved' });

/** Uploads a SARIF log (JSON or gzip) as raw bytes; the metadata travels in the query string. */
export async function uploadSarif(file: Blob, meta: Record<string, string | number | undefined>): Promise<CodeScanSubmitResult> {
  const qs = new URLSearchParams({ wait: '1' });
  for (const [k, v] of Object.entries(meta)) if (v !== undefined && v !== '') qs.set(k, String(v));
  let res: Response;
  try {
    res = await fetch(`/api/v1${BASE}/sarif?${qs}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream', accept: 'application/json' },
      body: file,
    });
  } catch {
    throw new ApiError(0, 'Network error: could not reach the Opsvorn server');
  }
  const data = (await res.json().catch(() => ({}))) as CodeScanSubmitResult & { error?: string; errors?: string[] };
  if (!res.ok) {
    const detail = data.errors?.length ? `: ${data.errors.slice(0, 3).join('; ')}` : '';
    throw new ApiError(res.status, `${data.error ?? `Upload failed (${res.status})`}${detail}`);
  }
  return data;
}

export const sarifExportUrl = (q: FindingQuery) => {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '' && v !== null) qs.set(k, String(v));
  const s = qs.toString();
  return `/api/v1${BASE}/sarif${s ? `?${s}` : ''}`;
};

export const CLI_URL = `/api/v1${BASE}/cli/vigil-scan.mjs`;
