import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  ArchiveReason,
  MitreCoverage,
  SiemBacktestResult,
  SiemContentPack,
  SiemEntityDetail,
  SiemEntitySummary,
  SiemEntityType,
  SiemForwarderStatus,
  SiemHistogram,
  SiemIntelImportResult,
  SiemIntelIndicator,
  SiemIntelList,
  SiemIntelMatch,
  SiemOverview,
  SiemPreviewResult,
  SiemRule,
  SiemRuleDefinition,
  SiemRuleInput,
  SiemRuleVersion,
  SiemSettings,
  SiemSeverity,
  SiemSignalDetail,
  SiemSignalFacets,
  SiemSignalList,
  SiemSuppressionEntry,
  SignalStatus,
} from '@shared/siem';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

// ------------------------------------------------------------------------------------ types

export type SignalSort = 'lastSeen' | 'firstSeen' | 'severity' | 'count';

export interface SignalFilter {
  from: number;
  to: number;
  q?: string;
  status?: SignalStatus[];
  severity?: SiemSeverity[];
  rule?: string[];
  tactic?: string[];
  entityType?: SiemEntityType[];
  /** `type:value` */
  entity?: string;
  /** User ids, or `none` for unassigned. */
  assignee?: string[];
  source?: string[];
}

export interface SignalPatch {
  status?: SignalStatus;
  archiveReason?: ArchiveReason | null;
  assigneeId?: string | null;
  severity?: SiemSeverity;
  comment?: string;
}

export interface SiemRunStats {
  rules: number;
  detections: number;
  signalsCreated: number;
  errors: string[];
  durationMs: number;
}

export interface RuleRunResult {
  ruleId: string;
  name: string;
  from: number;
  to: number;
  detections: number;
  signalsCreated: number;
  signalsUpdated: number;
  durationMs: number;
  error: string | null;
  warnings: string[];
  partial: boolean;
}

export interface RuleExport {
  format: 'opsvorn.siem.rules';
  version: 1;
  exportedAt: string;
  rules: (SiemRuleInput & { key?: string | null })[];
}

export interface RuleImportResult {
  created: SiemRule[];
  errors: { index: number; name: string; message: string }[];
}

export interface SuppressionInput {
  name: string;
  ruleId?: string | null;
  query: string;
  reason?: string;
  enabled?: boolean;
  /** Epoch ms, or null for never. */
  expiresAt?: number | null;
}

export interface IntelListInput {
  name: string;
  description?: string;
  enabled?: boolean;
  severity?: SiemSeverity;
}

export interface IndicatorInput {
  value: string;
  threat?: string;
  confidence?: number | null;
  description?: string;
}

export interface SettingsResponse {
  settings: SiemSettings;
  forwarder: SiemForwarderStatus;
}

// ------------------------------------------------------------------------------------ client

const csv = (v: readonly string[] | undefined) => (v?.length ? v.join(',') : undefined);
const enc = encodeURIComponent;

const filterQuery = (f: SignalFilter) => ({
  from: Math.floor(f.from),
  to: Math.ceil(f.to),
  q: f.q || undefined,
  status: csv(f.status),
  severity: csv(f.severity),
  rule: csv(f.rule),
  tactic: csv(f.tactic),
  entityType: csv(f.entityType),
  entity: f.entity || undefined,
  assignee: csv(f.assignee),
  source: csv(f.source),
});

export const siemApi = {
  overview: (from: number, to: number) => http.get<SiemOverview>('/security/overview', { from: Math.floor(from), to: Math.ceil(to) }),
  run: () => http.post<SiemRunStats>('/security/run'),

  signals: (f: SignalFilter, opts: { sort?: SignalSort; limit?: number; cursor?: string | null } = {}) =>
    http.get<SiemSignalList>('/security/signals', { ...filterQuery(f), sort: opts.sort, limit: opts.limit, cursor: opts.cursor ?? undefined }),
  facets: (f: SignalFilter) => http.get<SiemSignalFacets>('/security/signals/facets', filterQuery(f)),
  histogram: (f: SignalFilter, step?: number) => http.get<SiemHistogram>('/security/signals/histogram', { ...filterQuery(f), step }),
  signal: (id: string) => http.get<SiemSignalDetail>(`/security/signals/${enc(id)}`),
  updateSignal: (id: string, patch: SignalPatch) => http.patch<SiemSignalDetail>(`/security/signals/${enc(id)}`, patch),
  bulkSignals: (ids: string[], patch: Omit<SignalPatch, 'comment'>) => http.post<{ updated: number }>('/security/signals/bulk', { ids, ...patch }),
  comment: (id: string, text: string) => http.post<unknown>(`/security/signals/${enc(id)}/comments`, { text }),
  pageSignal: (id: string, serviceId: string | null) => http.post<SiemSignalDetail>(`/security/signals/${enc(id)}/page`, { serviceId }),

  rules: () => http.get<{ rules: SiemRule[] }>('/security/rules'),
  rule: (id: string) => http.get<SiemRule>(`/security/rules/${enc(id)}`),
  createRule: (input: SiemRuleInput) => http.post<SiemRule>('/security/rules', input),
  updateRule: (id: string, input: SiemRuleInput) => http.put<SiemRule>(`/security/rules/${enc(id)}`, input),
  deleteRule: (id: string) => http.del<void>(`/security/rules/${enc(id)}`),
  enableRule: (id: string, enabled: boolean) => http.post<SiemRule>(`/security/rules/${enc(id)}/enable`, { enabled }),
  cloneRule: (id: string) => http.post<SiemRule>(`/security/rules/${enc(id)}/clone`),
  restoreDefault: (id: string) => http.post<SiemRule>(`/security/rules/${enc(id)}/restore-default`),
  versions: (id: string) => http.get<{ versions: SiemRuleVersion[] }>(`/security/rules/${enc(id)}/versions`),
  restoreVersion: (id: string, version: number) => http.post<SiemRule>(`/security/rules/${enc(id)}/versions/${version}/restore`),
  runRule: (id: string, since?: number) => http.post<RuleRunResult>(`/security/rules/${enc(id)}/run`, since === undefined ? {} : { since }),
  exportRules: (ids?: string[]) => http.get<RuleExport>('/security/rules/export', { ids: csv(ids) }),
  importRules: (doc: unknown) => http.post<RuleImportResult>('/security/rules/import', doc),
  preview: (body: { definition: SiemRuleDefinition; suppression?: { query?: string }; from: number; to: number }) =>
    http.post<SiemPreviewResult>('/security/rules/preview', body),
  backtest: (body: { rule: SiemRuleInput; ruleId?: string | null; from: number; to: number }) => http.post<SiemBacktestResult>('/security/rules/backtest', body),

  packs: () => http.get<{ packs: SiemContentPack[] }>('/security/packs'),
  enablePack: (pack: string, enabled: boolean) => http.post<{ changed: number }>(`/security/packs/${enc(pack)}/enable`, { enabled }),
  mitre: (from: number, to: number) => http.get<MitreCoverage>('/security/mitre', { from: Math.floor(from), to: Math.ceil(to) }),

  entities: (q: { from: number; to: number; type?: SiemEntityType | null; q?: string; limit?: number }) =>
    http.get<{ entities: SiemEntitySummary[] }>('/security/entities', { from: Math.floor(q.from), to: Math.ceil(q.to), type: q.type ?? undefined, q: q.q || undefined, limit: q.limit }),
  entity: (type: SiemEntityType, value: string, from: number, to: number) =>
    http.get<SiemEntityDetail>(`/security/entities/${enc(type)}/${enc(value)}`, { from: Math.floor(from), to: Math.ceil(to) }),

  intelLists: () => http.get<{ lists: SiemIntelList[] }>('/security/intel/lists'),
  intelList: (id: string) => http.get<SiemIntelList>(`/security/intel/lists/${enc(id)}`),
  createIntelList: (input: IntelListInput) => http.post<SiemIntelList>('/security/intel/lists', input),
  updateIntelList: (id: string, input: Partial<IntelListInput>) => http.patch<SiemIntelList>(`/security/intel/lists/${enc(id)}`, input),
  deleteIntelList: (id: string) => http.del<void>(`/security/intel/lists/${enc(id)}`),
  indicators: (id: string, q: { q?: string; limit?: number; cursor?: string | null }) =>
    http.get<{ indicators: SiemIntelIndicator[]; nextCursor: string | null }>(`/security/intel/lists/${enc(id)}/indicators`, {
      q: q.q || undefined,
      limit: q.limit,
      cursor: q.cursor ?? undefined,
    }),
  addIndicators: (id: string, indicators: IndicatorInput[], replace = false) =>
    http.post<SiemIntelImportResult>(`/security/intel/lists/${enc(id)}/indicators`, { indicators, replace }),
  deleteIndicators: (id: string, values: string[]) => http.post<{ deleted: number }>(`/security/intel/lists/${enc(id)}/indicators/delete`, { values }),
  importCsv: (id: string, csvText: string, replace = false) => http.post<SiemIntelImportResult>(`/security/intel/lists/${enc(id)}/import`, { csv: csvText, replace }),
  lookup: (value: string) => http.get<{ matches: SiemIntelMatch[] }>('/security/intel/lookup', { value }),

  suppressions: () => http.get<{ suppressions: SiemSuppressionEntry[] }>('/security/suppressions'),
  createSuppression: (input: SuppressionInput) => http.post<SiemSuppressionEntry>('/security/suppressions', input),
  updateSuppression: (id: string, input: Partial<SuppressionInput>) => http.patch<SiemSuppressionEntry>(`/security/suppressions/${enc(id)}`, input),
  deleteSuppression: (id: string) => http.del<void>(`/security/suppressions/${enc(id)}`),

  settings: () => http.get<SettingsResponse>('/security/settings'),
  saveSettings: (patch: Partial<SiemSettings>) => http.put<SettingsResponse>('/security/settings', patch),
  runForwarder: () => http.post<{ forwarded: number; forwarder: SiemForwarderStatus }>('/security/forwarder/run'),
};

// ------------------------------------------------------------------------------------ queries

const POLL = 30_000;
/** Round the range to the minute so relative ranges that advance every few seconds share a cache entry. */
const minute = (t: number, up = false) => (up ? Math.ceil(t / 60_000) : Math.floor(t / 60_000)) * 60_000;
const rounded = <T extends { from: number; to: number }>(f: T): T => ({ ...f, from: minute(f.from), to: minute(f.to, true) });

export const useSiemOverview = (from: number, to: number) => {
  const r = rounded({ from, to });
  return useQuery({ queryKey: ['siem', 'overview', r], queryFn: () => siemApi.overview(r.from, r.to), placeholderData: keepPreviousData, refetchInterval: POLL });
};

export const useSignals = (f: SignalFilter, opts: { sort?: SignalSort; limit?: number; cursor?: string | null } = {}) => {
  const r = rounded(f);
  return useQuery({ queryKey: ['siem', 'signals', r, opts], queryFn: () => siemApi.signals(r, opts), placeholderData: keepPreviousData, refetchInterval: POLL });
};

export const useSignalFacets = (f: SignalFilter) => {
  const r = rounded(f);
  return useQuery({ queryKey: ['siem', 'facets', r], queryFn: () => siemApi.facets(r), placeholderData: keepPreviousData, refetchInterval: POLL });
};

export const useSignalHistogram = (f: SignalFilter, step?: number) => {
  const r = rounded(f);
  return useQuery({ queryKey: ['siem', 'histogram', r, step], queryFn: () => siemApi.histogram(r, step), placeholderData: keepPreviousData, refetchInterval: POLL });
};

export const useSignal = (id: string | undefined) =>
  useQuery({ queryKey: ['siem', 'signal', id], queryFn: () => siemApi.signal(id!), enabled: Boolean(id), refetchInterval: POLL });

export const useSiemRules = () => useQuery({ queryKey: ['siem', 'rules'], queryFn: async () => (await siemApi.rules()).rules, refetchInterval: 60_000 });
export const useSiemRule = (id: string | undefined) => useQuery({ queryKey: ['siem', 'rule', id], queryFn: () => siemApi.rule(id!), enabled: Boolean(id) });
export const useRuleVersions = (id: string | undefined) =>
  useQuery({ queryKey: ['siem', 'rule', id, 'versions'], queryFn: async () => (await siemApi.versions(id!)).versions, enabled: Boolean(id) });

export const useRulePreview = (body: { definition: SiemRuleDefinition; suppression?: { query?: string }; from: number; to: number } | null) =>
  useQuery({
    queryKey: ['siem', 'preview', body],
    queryFn: () => siemApi.preview(body!),
    enabled: Boolean(body),
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000,
  });

export const useContentPacks = () => useQuery({ queryKey: ['siem', 'packs'], queryFn: async () => (await siemApi.packs()).packs, refetchInterval: 60_000 });

export const useMitreCoverage = (from: number, to: number) => {
  const r = rounded({ from, to });
  return useQuery({ queryKey: ['siem', 'mitre', r], queryFn: () => siemApi.mitre(r.from, r.to), placeholderData: keepPreviousData, refetchInterval: 60_000 });
};

export const useEntities = (q: { from: number; to: number; type?: SiemEntityType | null; q?: string; limit?: number }) => {
  const r = rounded(q);
  return useQuery({
    queryKey: ['siem', 'entities', r],
    queryFn: async () => (await siemApi.entities(r)).entities,
    placeholderData: keepPreviousData,
    refetchInterval: POLL,
  });
};

export const useEntity = (type: SiemEntityType | undefined, value: string | undefined, from: number, to: number) => {
  const r = rounded({ from, to });
  return useQuery({
    queryKey: ['siem', 'entity', type, value, r],
    queryFn: () => siemApi.entity(type!, value!, r.from, r.to),
    enabled: Boolean(type && value),
    placeholderData: keepPreviousData,
    refetchInterval: POLL,
  });
};

export const useIntelLists = () => useQuery({ queryKey: ['siem', 'intel', 'lists'], queryFn: async () => (await siemApi.intelLists()).lists });
export const useIntelList = (id: string | undefined) => useQuery({ queryKey: ['siem', 'intel', 'list', id], queryFn: () => siemApi.intelList(id!), enabled: Boolean(id) });
export const useIndicators = (id: string | undefined, q: { q?: string; limit?: number; cursor?: string | null }) =>
  useQuery({
    queryKey: ['siem', 'intel', 'indicators', id, q],
    queryFn: () => siemApi.indicators(id!, q),
    enabled: Boolean(id),
    placeholderData: keepPreviousData,
  });
export const useIntelLookup = (value: string) =>
  useQuery({ queryKey: ['siem', 'intel', 'lookup', value], queryFn: async () => (await siemApi.lookup(value)).matches, enabled: value.trim().length > 0, retry: false });

export const useSuppressions = () => useQuery({ queryKey: ['siem', 'suppressions'], queryFn: async () => (await siemApi.suppressions()).suppressions });
export const useSiemSettings = () => useQuery({ queryKey: ['siem', 'settings'], queryFn: siemApi.settings });

// ------------------------------------------------------------------------------------ actions

const SIEM = ['siem'];

export const useRunSiem = () =>
  useAction(() => siemApi.run(), {
    invalidate: SIEM,
    success: (s) =>
      `Evaluated ${s.rules} rule${s.rules === 1 ? '' : 's'} in ${s.durationMs < 1000 ? `${s.durationMs} ms` : `${(s.durationMs / 1000).toFixed(1)} s`} · ${s.signalsCreated} new signal${s.signalsCreated === 1 ? '' : 's'}`,
  });

export const useUpdateSignal = (id: string) =>
  useAction((patch: SignalPatch) => siemApi.updateSignal(id, patch), {
    invalidate: SIEM,
    success: (_, p) =>
      p.status === 'archived' ? 'Signal archived' : p.status === 'under_review' ? 'Marked under review' : p.status === 'open' ? 'Signal reopened' : p.comment ? undefined : 'Signal updated',
  });

export const useBulkSignals = (onDone?: () => void) =>
  useAction((v: { ids: string[]; patch: Omit<SignalPatch, 'comment'> }) => siemApi.bulkSignals(v.ids, v.patch), {
    invalidate: SIEM,
    success: (r) => `Updated ${r.updated} signal${r.updated === 1 ? '' : 's'}`,
    onSuccess: () => onDone?.(),
  });

export const useCommentSignal = (id: string, onDone?: () => void) =>
  useAction((text: string) => siemApi.comment(id, text), { invalidate: [['siem', 'signal', id]], onSuccess: () => onDone?.() });

export const usePageSignal = (id: string, onDone?: () => void) =>
  useAction((serviceId: string | null) => siemApi.pageSignal(id, serviceId), {
    invalidate: [...SIEM, 'alerts', 'overview'],
    success: (d) => (d.alertId ? `Paged on-call · alert #${d.alertId}` : 'Paged on-call'),
    onSuccess: () => onDone?.(),
  });

export const useCreateRule = (onDone?: (r: SiemRule) => void) =>
  useAction((input: SiemRuleInput) => siemApi.createRule(input), { invalidate: SIEM, success: (r) => `Created “${r.name}”`, onSuccess: (r) => onDone?.(r) });

export const useUpdateRule = (id: string, onDone?: (r: SiemRule) => void) =>
  useAction((input: SiemRuleInput) => siemApi.updateRule(id, input), { invalidate: SIEM, success: (r) => `Saved “${r.name}” (version ${r.version})`, onSuccess: (r) => onDone?.(r) });

export const useDeleteRule = (onDone?: () => void) =>
  useAction((id: string) => siemApi.deleteRule(id), { invalidate: SIEM, success: 'Rule deleted', onSuccess: () => onDone?.() });

export const useEnableRule = () =>
  useAction((v: { id: string; enabled: boolean }) => siemApi.enableRule(v.id, v.enabled), {
    invalidate: SIEM,
    success: (r) => `${r.enabled ? 'Enabled' : 'Disabled'} “${r.name}”`,
  });

export const useCloneRule = (onDone?: (r: SiemRule) => void) =>
  useAction((id: string) => siemApi.cloneRule(id), { invalidate: SIEM, success: (r) => `Created “${r.name}”`, onSuccess: (r) => onDone?.(r) });

export const useRestoreDefault = () => useAction((id: string) => siemApi.restoreDefault(id), { invalidate: SIEM, success: (r) => `Restored the default “${r.name}”` });

export const useRestoreVersion = (id: string) =>
  useAction((version: number) => siemApi.restoreVersion(id, version), { invalidate: SIEM, success: (r, v) => `Restored version ${v} as version ${r.version}` });

export const useRunRule = () =>
  useAction((v: { id: string; since?: number }) => siemApi.runRule(v.id, v.since), {
    invalidate: SIEM,
    success: (r) =>
      r.error
        ? undefined
        : `${r.name}: ${r.detections} detection${r.detections === 1 ? '' : 's'}, ${r.signalsCreated} new signal${r.signalsCreated === 1 ? '' : 's'}${r.partial ? ' (more to catch up)' : ''}`,
  });

export const useImportRules = (onDone?: (r: RuleImportResult) => void) =>
  useAction((doc: unknown) => siemApi.importRules(doc), {
    invalidate: SIEM,
    success: (r) => `Imported ${r.created.length} rule${r.created.length === 1 ? '' : 's'}${r.errors.length ? ` · ${r.errors.length} failed` : ''}`,
    onSuccess: (r) => onDone?.(r),
  });

export const useBacktest = () => useAction((body: { rule: SiemRuleInput; ruleId?: string | null; from: number; to: number }) => siemApi.backtest(body));

export const useEnablePack = () =>
  useAction((v: { pack: string; enabled: boolean }) => siemApi.enablePack(v.pack, v.enabled), {
    invalidate: SIEM,
    success: (r, v) => `${v.enabled ? 'Enabled' : 'Disabled'} ${r.changed} rule${r.changed === 1 ? '' : 's'}`,
  });

export const useCreateIntelList = (onDone?: (l: SiemIntelList) => void) =>
  useAction((input: IntelListInput) => siemApi.createIntelList(input), { invalidate: SIEM, success: (l) => `Created “${l.name}”`, onSuccess: (l) => onDone?.(l) });

export const useUpdateIntelList = (id: string, onDone?: () => void) =>
  useAction((input: Partial<IntelListInput>) => siemApi.updateIntelList(id, input), { invalidate: SIEM, success: 'List saved', onSuccess: () => onDone?.() });

export const useDeleteIntelList = (onDone?: () => void) =>
  useAction((id: string) => siemApi.deleteIntelList(id), { invalidate: SIEM, success: 'List deleted', onSuccess: () => onDone?.() });

const importSummary = (r: SiemIntelImportResult) =>
  `${r.added} added · ${r.updated} updated${r.skipped ? ` · ${r.skipped} skipped` : ''}${r.errors.length ? ` · ${r.errors.length} invalid` : ''}`;

export const useAddIndicators = (id: string, onDone?: (r: SiemIntelImportResult) => void) =>
  useAction((v: { indicators: IndicatorInput[]; replace?: boolean }) => siemApi.addIndicators(id, v.indicators, v.replace), {
    invalidate: SIEM,
    success: importSummary,
    onSuccess: (r) => onDone?.(r),
  });

export const useImportCsv = (id: string, onDone?: (r: SiemIntelImportResult) => void) =>
  useAction((v: { csv: string; replace?: boolean }) => siemApi.importCsv(id, v.csv, v.replace), { invalidate: SIEM, success: importSummary, onSuccess: (r) => onDone?.(r) });

export const useDeleteIndicators = (id: string, onDone?: () => void) =>
  useAction((values: string[]) => siemApi.deleteIndicators(id, values), {
    invalidate: SIEM,
    success: (r) => `Removed ${r.deleted} indicator${r.deleted === 1 ? '' : 's'}`,
    onSuccess: () => onDone?.(),
  });

export const useCreateSuppression = (onDone?: () => void) =>
  useAction((input: SuppressionInput) => siemApi.createSuppression(input), { invalidate: SIEM, success: (s) => `Created “${s.name}”`, onSuccess: () => onDone?.() });

export const useUpdateSuppression = (onDone?: () => void) =>
  useAction((v: { id: string; input: Partial<SuppressionInput> }) => siemApi.updateSuppression(v.id, v.input), {
    invalidate: SIEM,
    success: 'Suppression saved',
    onSuccess: () => onDone?.(),
  });

export const useDeleteSuppression = () => useAction((id: string) => siemApi.deleteSuppression(id), { invalidate: SIEM, success: 'Suppression deleted' });

export const useSaveSiemSettings = () => useAction((patch: Partial<SiemSettings>) => siemApi.saveSettings(patch), { invalidate: SIEM, success: 'Settings saved' });

export const useRunForwarder = () =>
  useAction(() => siemApi.runForwarder(), {
    invalidate: SIEM,
    success: (r) => `Forwarded ${r.forwarded} audit event${r.forwarded === 1 ? '' : 's'}`,
  });
