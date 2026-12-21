import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ApiError, http, type Query } from '../../lib/api';
import type {
  ApiInventory,
  ApiSpecSummary,
  AppsecFinding,
  AppsecOverview,
  AppsecPackage,
  AppsecSbom,
  AppsecScan,
  AppsecSettings,
  AppsecSettingsResponse,
  AttackEvent,
  AttackRuleInfo,
  AttackSignal,
  AttackStats,
  CveBulletin,
  CveFilter,
  DenylistEntry,
  DigestPreview,
  FindingDetail,
  FindingList,
  FindingUpdate,
  LibraryList,
  LicenseSummary,
  RuleTestResult,
  RuntimeDependency,
  SbomIngestResult,
  ScanResult,
  SignalDetail,
  SignalStatus,
  VulnRecord,
} from '../../../../server/src/security/appsec/types';

export type * from '../../../../server/src/security/appsec/types';

export interface SignalList {
  signals: AttackSignal[];
  total: number;
  counts: { status: Record<string, number>; severity: Record<string, number>; rule: Record<string, number> };
}

export interface SpecOperation {
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  deprecated: boolean;
  secured: boolean;
}

export interface ReconcileCounts {
  opened: number;
  reopened: number;
  fixed: number;
  open: number;
}

export interface OsvSyncResult {
  services: number;
  packages: number;
  queried: number;
  fetched: number;
  error: string | null;
  findings: ReconcileCounts;
}

export interface ChannelResult {
  channelId: string;
  name: string;
  ok: boolean;
  skipped?: boolean;
  error?: string;
}

export interface ScannerRun {
  spans: number;
  logs: number;
  requests: number;
  endpoints: number;
  detections: number;
  signalsOpened: number;
  paged: number;
  blocked: number;
  runtimePackages: number;
}

export interface RuleCatalog {
  attack: AttackRuleInfo[];
  iac: Array<{ id: string; title: string; severity: AppsecFinding['severity']; target: string; remediation: string }>;
  secrets: Array<{ id: string; title: string; severity: AppsecFinding['severity']; remediation: string }>;
}

export type SettingsPatch = Partial<Omit<AppsecSettings, 'detection' | 'denylist' | 'digest' | 'cveNotices'>> & {
  detection?: Partial<AppsecSettings['detection']>;
  denylist?: Partial<AppsecSettings['denylist']>;
  digest?: Partial<AppsecSettings['digest']>;
  cveNotices?: Partial<AppsecSettings['cveNotices']>;
};

export type DenylistFormat = 'json' | 'text' | 'nginx' | 'haproxy' | 'envoy';

/** Posts a file as-is (zip archives and other binary uploads the JSON client cannot send). */
async function postRaw<T>(path: string, body: Blob, contentType: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': contentType, accept: 'application/json' }, body });
  } catch {
    throw new ApiError(0, 'Network error: could not reach the Opsvorn server');
  }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string; message?: string };
      message = data.error ?? data.message ?? message;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

export const appsecApi = {
  overview: () => http.get<AppsecOverview>('/appsec/overview'),
  settings: () => http.get<AppsecSettingsResponse>('/appsec/settings'),
  saveSettings: (patch: SettingsPatch) => http.put<{ settings: AppsecSettings }>('/appsec/settings', patch),
  previewCves: (filter: CveFilter) => http.post<{ total: number; items: CveBulletin[] }>('/appsec/cve-notices/preview', filter),
  digestPreview: () => http.get<DigestPreview>('/appsec/digest/preview'),
  sendDigest: () => http.post<{ preview: DigestPreview; results: ChannelResult[] }>('/appsec/digest/send', {}),
  runScanner: () => http.post<ScannerRun>('/appsec/scanner/run', {}),

  findings: (q: Query) => http.get<FindingList>('/appsec/findings', q),
  finding: (id: string) => http.get<FindingDetail>(`/appsec/findings/${id}`),
  updateFinding: (id: string, patch: FindingUpdate) => http.patch<FindingDetail>(`/appsec/findings/${id}`, patch),
  bulkUpdate: (ids: string[], patch: FindingUpdate) => http.post<{ updated: number }>('/appsec/findings/bulk', { ids, ...patch }),
  createCase: (id: string) => http.post<{ caseId: string; caseUrl: string; created: boolean }>(`/appsec/findings/${id}/case`, {}),

  sboms: (q: Query) => http.get<{ sboms: AppsecSbom[]; total: number }>('/appsec/sboms', q),
  sbom: (id: string) => http.get<{ sbom: AppsecSbom; packages: AppsecPackage[] }>(`/appsec/sboms/${id}`),
  uploadSbom: (body: { service: string; filename: string; content: string; format?: string }) => http.post<SbomIngestResult>('/appsec/sboms', body),
  deleteSbom: (id: string) => http.del<{ service: string; current: boolean }>(`/appsec/sboms/${id}`),
  rescan: (service: string) => http.post<{ findings: ReconcileCounts }>(`/appsec/services/${enc(service)}/rescan`, {}),
  libraries: (q: Query) => http.get<LibraryList>('/appsec/libraries', q),
  licenses: () => http.get<{ deny: string[]; licenses: LicenseSummary[] }>('/appsec/licenses'),
  runtimeDependencies: (service?: string) => http.get<{ dependencies: RuntimeDependency[] }>('/appsec/runtime-dependencies', { service }),
  vulnerability: (id: string) => http.get<{ vuln: VulnRecord; findings: AppsecFinding[]; total: number }>(`/appsec/vulnerabilities/${enc(id)}`),
  osvSync: () => http.post<OsvSyncResult>('/appsec/osv/sync', { force: true }),
  osvImport: (file: File) => postRaw<{ imported: number; skipped: number; sync: OsvSyncResult }>('/appsec/osv/import', file, file.name.endsWith('.zip') ? 'application/zip' : 'text/plain'),

  inventory: (q: Query) => http.get<ApiInventory>('/appsec/api/endpoints', q),
  specs: () => http.get<{ specs: ApiSpecSummary[] }>('/appsec/api/specs'),
  spec: (service: string) => http.get<{ spec: ApiSpecSummary; raw: string; operations: SpecOperation[] }>(`/appsec/api/specs/${enc(service)}`),
  putSpec: (service: string, content: string) => http.put<ApiSpecSummary>(`/appsec/api/specs/${enc(service)}`, { content }),
  deleteSpec: (service: string) => http.del<void>(`/appsec/api/specs/${enc(service)}`),

  signals: (q: Query) => http.get<SignalList>('/appsec/signals', q),
  signal: (id: string) => http.get<SignalDetail>(`/appsec/signals/${id}`),
  updateSignal: (id: string, patch: { status?: SignalStatus; note?: string | null }) => http.patch<AttackSignal>(`/appsec/signals/${id}`, patch),
  blockSignal: (id: string, body: { minutes?: number | null; reason?: string }) => http.post<{ entry: DenylistEntry | null; created: boolean }>(`/appsec/signals/${id}/block`, body),
  attacks: (q: Query) => http.get<{ events: AttackEvent[]; nextCursor: number | null }>('/appsec/attacks', q),
  attackStats: (q: Query) => http.get<AttackStats>('/appsec/attacks/stats', q),
  rules: () => http.get<RuleCatalog>('/appsec/rules'),
  testRules: (body: { url?: string; userAgent?: string; body?: string; status?: number }) => http.post<RuleTestResult>('/appsec/rules/test', body),

  denylist: () => http.get<{ enabled: boolean; autoBlock: boolean; entries: DenylistEntry[] }>('/appsec/denylist'),
  addDenylist: (body: { values: string[]; reason?: string; minutes?: number | null }) => http.post<{ created: number; updated: number; entries: DenylistEntry[] }>('/appsec/denylist', body),
  updateDenylist: (id: string, body: { reason?: string; minutes?: number | null }) => http.patch<DenylistEntry>(`/appsec/denylist/${id}`, body),
  removeDenylist: (id: string) => http.del<void>(`/appsec/denylist/${id}`),
  denylistExport: async (format: DenylistFormat) => {
    const out = await http.get<unknown>('/appsec/denylist/export', { format });
    return typeof out === 'string' ? out : JSON.stringify(out, null, 2);
  },

  scans: (q: Query) => http.get<{ scans: AppsecScan[]; total: number }>('/appsec/scans', q),
  scan: (body: { kind: 'iac' | 'secrets'; service?: string; filename?: string; format?: string; content: string }) => http.post<ScanResult>('/appsec/scans', body),
};

// ------------------------------------------------------------------------------------------ queries

const live = { refetchInterval: 60_000 } as const;

export const useAppsecOverview = () => useQuery({ queryKey: ['appsec', 'overview'], queryFn: appsecApi.overview, ...live });
export const useAppsecSettings = () => useQuery({ queryKey: ['appsec', 'settings'], queryFn: appsecApi.settings });
export const useDigestPreview = (enabled: boolean) => useQuery({ queryKey: ['appsec', 'digest'], queryFn: appsecApi.digestPreview, enabled });

export const useFindings = (q: Query) => useQuery({ queryKey: ['appsec', 'findings', q], queryFn: () => appsecApi.findings(q), placeholderData: keepPreviousData, ...live });
export const useFinding = (id: string | null) => useQuery({ queryKey: ['appsec', 'finding', id], queryFn: () => appsecApi.finding(id!), enabled: Boolean(id) });

export const useSboms = (q: Query) => useQuery({ queryKey: ['appsec', 'sboms', q], queryFn: () => appsecApi.sboms(q), placeholderData: keepPreviousData });
export const useSbom = (id: string | null) => useQuery({ queryKey: ['appsec', 'sbom', id], queryFn: () => appsecApi.sbom(id!), enabled: Boolean(id) });
export const useLibraries = (q: Query) => useQuery({ queryKey: ['appsec', 'libraries', q], queryFn: () => appsecApi.libraries(q), placeholderData: keepPreviousData });
export const useLicenses = () => useQuery({ queryKey: ['appsec', 'licenses'], queryFn: appsecApi.licenses });
export const useRuntimeDependencies = (service?: string) =>
  useQuery({ queryKey: ['appsec', 'runtime', service ?? ''], queryFn: () => appsecApi.runtimeDependencies(service), placeholderData: keepPreviousData });
export const useVulnerability = (id: string) => useQuery({ queryKey: ['appsec', 'vulnerability', id], queryFn: () => appsecApi.vulnerability(id) });

export const useInventory = (q: Query) => useQuery({ queryKey: ['appsec', 'inventory', q], queryFn: () => appsecApi.inventory(q), placeholderData: keepPreviousData, ...live });
export const useSpecs = () => useQuery({ queryKey: ['appsec', 'specs'], queryFn: appsecApi.specs });
export const useSpec = (service: string | null) => useQuery({ queryKey: ['appsec', 'spec', service], queryFn: () => appsecApi.spec(service!), enabled: Boolean(service) });

export const useSignals = (q: Query) => useQuery({ queryKey: ['appsec', 'signals', q], queryFn: () => appsecApi.signals(q), placeholderData: keepPreviousData, refetchInterval: 30_000 });
export const useSignal = (id: string) => useQuery({ queryKey: ['appsec', 'signal', id], queryFn: () => appsecApi.signal(id), refetchInterval: 30_000 });
export const useAttackStats = (q: Query) => useQuery({ queryKey: ['appsec', 'attack-stats', q], queryFn: () => appsecApi.attackStats(q), placeholderData: keepPreviousData });
export const useAttackEvents = (q: Query) => useQuery({ queryKey: ['appsec', 'attacks', q], queryFn: () => appsecApi.attacks(q), placeholderData: keepPreviousData });
export const useRules = () => useQuery({ queryKey: ['appsec', 'rules'], queryFn: appsecApi.rules, staleTime: Infinity });

export const useDenylist = () => useQuery({ queryKey: ['appsec', 'denylist'], queryFn: appsecApi.denylist, ...live });
export const useDenylistExport = (format: DenylistFormat) =>
  useQuery({ queryKey: ['appsec', 'denylist-export', format], queryFn: () => appsecApi.denylistExport(format), placeholderData: keepPreviousData });

export const useScans = (q: Query) => useQuery({ queryKey: ['appsec', 'scans', q], queryFn: () => appsecApi.scans(q), placeholderData: keepPreviousData });
