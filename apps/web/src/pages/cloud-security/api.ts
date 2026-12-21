// API client and TanStack Query hooks for the cloud security posture area (/api/v1/posture/...).
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  AttackPath,
  ComplianceFrameworkDetail,
  ComplianceFrameworkSummary,
  CustomRuleInput,
  FrameworkId,
  IacFileInput,
  IacScanDetail,
  IacScanSource,
  IacScanSummary,
  IdentityRisksResponse,
  PostureAccount,
  PostureFindingDetail,
  PostureFindingsResponse,
  PostureGroupsResponse,
  PostureMeta,
  PostureOverview,
  PostureResourceDetail,
  PostureResourcesResponse,
  PostureRuleDetail,
  PostureRuleSummary,
  PostureScan,
  PostureSettings,
  PostureSeverity,
  RulePreviewResponse,
} from '@shared/posture';
import { ApiError, http, type Query } from '../../lib/api';

export const REFRESH_MS = 30_000;
export const PAGE_SIZE = 50;

/** Explorer filters shared by the findings list, its CSV export and bulk mute (`query`). */
export const FINDING_FILTERS = ['state', 'severity', 'provider', 'account', 'region', 'rule', 'framework', 'category', 'owner', 'service', 'resourceType', 'resource', 'q', 'since'] as const;
export const RESOURCE_FILTERS = ['provider', 'account', 'type', 'region', 'severity', 'owner', 'service', 'exposed', 'open', 'deleted', 'q'] as const;

/** The subset of URL parameters in `keys`, as a plain object. */
export function pickParams(params: URLSearchParams, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) {
    const v = params.get(k);
    if (v) out[k] = v;
  }
  return out;
}

export const toQueryString = (q: Record<string, string>) => new URLSearchParams(q).toString();

export interface MuteBody {
  ids?: string[];
  query?: Record<string, string>;
  reason: string;
  until?: string | null;
  durationDays?: number;
}

export interface IacScanBody {
  name?: string;
  files: IacFileInput[];
  failOn?: PostureSeverity | 'none';
  source?: IacScanSource;
}

/** `evaluated` is false while re-evaluation is still running in the background. */
export interface RuleChange {
  rule: PostureRuleDetail;
  evaluated: boolean;
}

export type AccountPatch = Partial<{ enabled: boolean; owner: string | null; serviceId: string | null }>;
export type ScanResponse = PostureScan | { running: true };

const enc = encodeURIComponent;

export const postureApi = {
  overview: () => http.get<PostureOverview>('/posture/overview'),
  meta: () => http.get<PostureMeta>('/posture/meta'),
  findings: (q: Query) => http.get<PostureFindingsResponse>('/posture/findings', q),
  groups: (q: Query) => http.get<PostureGroupsResponse>('/posture/findings', q),
  finding: (id: string) => http.get<PostureFindingDetail>(`/posture/findings/${enc(id)}`),
  mute: (body: MuteBody) => http.post<{ count: number; ids: string[] }>('/posture/findings/mute', body),
  unmute: (body: { ids?: string[]; query?: Record<string, string> }) => http.post<{ count: number; ids: string[] }>('/posture/findings/unmute', body),
  resources: (q: Query) => http.get<PostureResourcesResponse>('/posture/resources', q),
  resource: (id: string) => http.get<PostureResourceDetail>(`/posture/resources/${enc(id)}`),
  identity: () => http.get<IdentityRisksResponse>('/posture/identity'),
  attackPaths: () => http.get<AttackPath[]>('/posture/attack-paths'),
  compliance: () => http.get<ComplianceFrameworkSummary[]>('/posture/compliance'),
  framework: (fw: FrameworkId) => http.get<ComplianceFrameworkDetail>(`/posture/compliance/${enc(fw)}`),
  rules: () => http.get<PostureRuleSummary[]>('/posture/rules'),
  rule: (id: string) => http.get<PostureRuleDetail>(`/posture/rules/${enc(id)}`),
  patchRule: (id: string, body: { enabled?: boolean; severity?: PostureSeverity | null }) =>
    http.patch<RuleChange>(`/posture/rules/${enc(id)}`, body),
  previewRule: (body: CustomRuleInput) => http.post<RulePreviewResponse>('/posture/rules/preview', body),
  createRule: (body: CustomRuleInput) => http.post<RuleChange>('/posture/rules/custom', body),
  updateRule: (customId: string, body: CustomRuleInput) => http.put<RuleChange>(`/posture/rules/custom/${enc(customId)}`, body),
  deleteRule: (customId: string) => http.del<{ ok: boolean; ruleId: string }>(`/posture/rules/custom/${enc(customId)}`),
  iacScans: () => http.get<IacScanSummary[]>('/posture/iac/scans', { limit: 100 }),
  iacScan: (id: string) => http.get<IacScanDetail>(`/posture/iac/scans/${enc(id)}`),
  createIacScan: (body: IacScanBody) => http.post<IacScanDetail>('/posture/iac/scans', body),
  accounts: () => http.get<PostureAccount[]>('/posture/accounts'),
  patchAccount: (id: string, body: AccountPatch) => http.patch<PostureAccount>(`/posture/accounts/${enc(id)}`, body),
  scanAccount: (id: string) => http.post<ScanResponse>(`/posture/accounts/${enc(id)}/scan`),
  scans: (account?: string) => http.get<PostureScan[]>('/posture/scans', { account, limit: 50 }),
  settings: () => http.get<PostureSettings>('/posture/settings'),
  saveSettings: (body: Partial<PostureSettings>) => http.put<PostureSettings>('/posture/settings', body),
};

/** No retries for answers that will not change (bad filters, deleted records). */
const retry = (count: number, err: unknown) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 2;

export const useOverview = () => useQuery({ queryKey: ['posture', 'overview'], queryFn: postureApi.overview, refetchInterval: REFRESH_MS, retry });
export const useMeta = () => useQuery({ queryKey: ['posture', 'meta'], queryFn: postureApi.meta, staleTime: 60_000, retry });

export function useFindings(q: Record<string, string>, enabled = true) {
  return useQuery({
    queryKey: ['posture', 'findings', 'list', q],
    queryFn: () => postureApi.findings(q),
    placeholderData: keepPreviousData,
    refetchInterval: REFRESH_MS,
    retry,
    enabled,
  });
}

export function useFindingGroups(q: Record<string, string>, enabled = true) {
  return useQuery({
    queryKey: ['posture', 'findings', 'groups', q],
    queryFn: () => postureApi.groups(q),
    placeholderData: keepPreviousData,
    refetchInterval: REFRESH_MS,
    retry,
    enabled,
  });
}

export const useFinding = (id: string | undefined) =>
  useQuery({ queryKey: ['posture', 'finding', id], queryFn: () => postureApi.finding(id!), enabled: Boolean(id), refetchInterval: REFRESH_MS, retry });

export function useResources(q: Record<string, string>) {
  return useQuery({ queryKey: ['posture', 'resources', q], queryFn: () => postureApi.resources(q), placeholderData: keepPreviousData, refetchInterval: REFRESH_MS, retry });
}

export const useResource = (id: string | undefined) =>
  useQuery({ queryKey: ['posture', 'resource', id], queryFn: () => postureApi.resource(id!), enabled: Boolean(id), refetchInterval: REFRESH_MS, retry });

export const useIdentity = () => useQuery({ queryKey: ['posture', 'identity'], queryFn: postureApi.identity, refetchInterval: REFRESH_MS, retry });
export const useAttackPaths = () => useQuery({ queryKey: ['posture', 'attack-paths'], queryFn: postureApi.attackPaths, refetchInterval: REFRESH_MS, retry });
export const useCompliance = () => useQuery({ queryKey: ['posture', 'compliance'], queryFn: postureApi.compliance, refetchInterval: REFRESH_MS, retry });
export const useFramework = (fw: FrameworkId | undefined) =>
  useQuery({ queryKey: ['posture', 'compliance', fw], queryFn: () => postureApi.framework(fw!), enabled: Boolean(fw), refetchInterval: REFRESH_MS, retry });
export const useRules = () => useQuery({ queryKey: ['posture', 'rules'], queryFn: postureApi.rules, retry });
export const useRule = (id: string | undefined) => useQuery({ queryKey: ['posture', 'rule', id], queryFn: () => postureApi.rule(id!), enabled: Boolean(id), retry });
export const useIacScans = () => useQuery({ queryKey: ['posture', 'iac'], queryFn: postureApi.iacScans, refetchInterval: REFRESH_MS, retry });
export const useIacScan = (id: string | undefined) => useQuery({ queryKey: ['posture', 'iac', id], queryFn: () => postureApi.iacScan(id!), enabled: Boolean(id), retry });
export const useAccounts = () => useQuery({ queryKey: ['posture', 'accounts'], queryFn: postureApi.accounts, refetchInterval: 10_000, retry });
export const useScans = (account?: string) => useQuery({ queryKey: ['posture', 'scans', account ?? 'all'], queryFn: () => postureApi.scans(account), refetchInterval: 10_000, retry });
export const usePostureSettings = () => useQuery({ queryKey: ['posture', 'settings'], queryFn: postureApi.settings, retry });

