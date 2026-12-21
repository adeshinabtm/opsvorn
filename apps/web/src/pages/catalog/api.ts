import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  CatalogGaps,
  CatalogListResponse,
  CreateServiceResult,
  DefinitionImportResult,
  EntityChanges,
  EntityConflict,
  EntityDetail,
  EntityField,
  EntityGraph,
  EntityHealth,
  EntityInput,
  EntityKind,
  EntityScorecard,
  GitSource,
  GitSyncResult,
  RulePreview,
  ScorecardRule,
  ScorecardRuleInput,
  ScorecardsOverview,
} from '@shared/catalog';
import type { ServiceTier } from '@shared/insights';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';

export interface ListQuery {
  q?: string;
  kind?: EntityKind | null;
  sort?: string;
  limit?: number;
  offset?: number;
}

export interface PageResult {
  alertId: number;
  created: boolean;
  serviceId: string;
  serviceName: string;
}

export interface GitSourceInput {
  name: string;
  repo: string;
  branch?: string;
  path?: string;
  apiUrl?: string;
  /** Undefined keeps the stored token, null removes it. */
  token?: string | null;
  intervalMinutes?: number;
  enabled?: boolean;
}

export type EscalationTargetInput = { type: 'user' | 'schedule' | 'channel'; id: string };

export interface CreateServiceInput {
  name: string;
  title?: string | null;
  description?: string;
  owner?: string | null;
  tier?: ServiceTier | null;
  lifecycle?: string | null;
  system?: string | null;
  language?: string | null;
  runbookUrl?: string | null;
  repoUrl?: string | null;
  docsUrl?: string | null;
  chatChannel?: string | null;
  tags?: string[];
  oncall: { mode: 'none' } | { mode: 'existing'; serviceId: string } | { mode: 'new'; policyId?: string | null; targets?: EscalationTargetInput[] };
  monitors?: { latencyP95Ms?: number | null; errorRatePct?: number | null };
}

export interface CatalogConflictRow extends EntityConflict {
  ref: string;
  kind: EntityKind;
  name: string;
  git: EntityDetail['git'];
}

export interface EvaluateResult {
  entities: number;
  results: number;
  evaluatedAt: number;
}

const enc = encodeURIComponent;
const entityBase = (kind: string, name: string) => `/catalog/entities/${kind}/${enc(name)}`;
const listParams = (q: ListQuery) => ({ q: q.q?.trim() || undefined, kind: q.kind ?? undefined, sort: q.sort, limit: q.limit, offset: q.offset || undefined });

export const catalogApi = {
  list: (q: ListQuery) => http.get<CatalogListResponse>('/catalog/entities', listParams(q)),
  entity: (kind: string, name: string) => http.get<EntityDetail>(entityBase(kind, name)),
  create: (body: EntityInput & { kind: EntityKind; name: string }) => http.post<EntityDetail>('/catalog/entities', body),
  update: (kind: string, name: string, body: EntityInput) => http.patch<EntityDetail>(entityBase(kind, name), body),
  remove: (kind: string, name: string) => http.del<void>(entityBase(kind, name)),
  health: (kind: string, name: string, from: number, to: number) => http.get<EntityHealth>(`${entityBase(kind, name)}/health`, { from, to }),
  graph: (kind: string, name: string, depth: number) => http.get<EntityGraph>(`${entityBase(kind, name)}/graph`, { depth }),
  changes: (kind: string, name: string, from: number, to: number) => http.get<EntityChanges>(`${entityBase(kind, name)}/changes`, { from, to }),
  scorecard: (kind: string, name: string) => http.get<EntityScorecard>(`${entityBase(kind, name)}/scorecard`),
  definition: (kind: string, name: string, format: 'backstage' | 'datadog') => http.get<string>(`${entityBase(kind, name)}/definition`, { format }),
  page: (kind: string, name: string, body: { summary?: string; details?: string; severity?: string }) => http.post<PageResult>(`${entityBase(kind, name)}/page`, body),
  resolveConflict: (kind: string, name: string, field: EntityField, use: 'git' | 'local') =>
    http.post<EntityDetail>(`${entityBase(kind, name)}/conflicts/resolve`, { field, use }),
  conflicts: () => http.get<{ conflicts: CatalogConflictRow[] }>('/catalog/conflicts'),

  importDefinitions: (body: { content: string; dryRun: boolean; label?: string }) => http.post<DefinitionImportResult>('/catalog/definitions', body),

  scorecards: (days = 30) => http.get<ScorecardsOverview>('/catalog/scorecards', { days }),
  evaluate: () => http.post<EvaluateResult>('/catalog/scorecards/evaluate'),
  preview: (expression: string, kinds: EntityKind[]) => http.post<RulePreview>('/catalog/scorecards/preview', { expression, kinds }),
  rules: () => http.get<{ rules: ScorecardRule[] }>('/catalog/rules'),
  createRule: (r: ScorecardRuleInput) => http.post<ScorecardRule>('/catalog/rules', r),
  updateRule: (id: string, r: Partial<ScorecardRuleInput>) => http.patch<ScorecardRule>(`/catalog/rules/${enc(id)}`, r),
  deleteRule: (id: string) => http.del<void>(`/catalog/rules/${enc(id)}`),

  gitSources: () => http.get<{ sources: GitSource[] }>('/catalog/git-sources'),
  createGitSource: (s: GitSourceInput) => http.post<GitSource>('/catalog/git-sources', s),
  updateGitSource: (id: string, s: Partial<GitSourceInput>) => http.patch<GitSource>(`/catalog/git-sources/${enc(id)}`, s),
  deleteGitSource: (id: string) => http.del<{ detached: number }>(`/catalog/git-sources/${enc(id)}`),
  syncGitSource: (id: string, force = false) => http.post<GitSyncResult>(`/catalog/git-sources/${enc(id)}/sync`, { force }),

  gaps: () => http.get<CatalogGaps>('/catalog/gaps'),
  createService: (body: CreateServiceInput) => http.post<CreateServiceResult>('/catalog/actions/create-service', body),
};

/** Same-origin download link for the CSV export of a list query. */
export function csvUrl(q: ListQuery): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(listParams({ ...q, limit: undefined, offset: undefined }))) if (v !== undefined && v !== '') qs.set(k, String(v));
  const s = qs.toString();
  return `/api/v1/catalog/export.csv${s ? `?${s}` : ''}`;
}

// ------------------------------------------------------------------ queries

export const useCatalogList = (q: ListQuery) =>
  useQuery({ queryKey: ['catalog', 'list', q], queryFn: () => catalogApi.list(q), placeholderData: keepPreviousData, refetchInterval: 60_000 });

export interface CatalogRefOption {
  ref: string;
  kind: EntityKind;
  name: string;
  title: string | null;
}

/** Every entity ref, for owner / system / relation pickers. */
export const useCatalogRefs = (enabled = true) =>
  useQuery({
    queryKey: ['catalog', 'refs'],
    queryFn: async (): Promise<CatalogRefOption[]> =>
      (await catalogApi.list({ limit: 5000, sort: 'name' })).entities.map((e) => ({ ref: e.ref, kind: e.kind, name: e.name, title: e.title })),
    enabled,
    staleTime: 60_000,
  });

export const useEntity = (kind: string | undefined, name: string | undefined) =>
  useQuery({ queryKey: ['catalog', 'entity', kind, name], queryFn: () => catalogApi.entity(kind!, name!), enabled: Boolean(kind && name), refetchInterval: 60_000 });

export const useEntityHealth = (kind: string, name: string, from: number, to: number) =>
  useQuery({ queryKey: ['catalog', 'health', kind, name, from, to], queryFn: () => catalogApi.health(kind, name, from, to), placeholderData: keepPreviousData });

export const useEntityGraph = (kind: string, name: string, depth: number) =>
  useQuery({ queryKey: ['catalog', 'graph', kind, name, depth], queryFn: () => catalogApi.graph(kind, name, depth), placeholderData: keepPreviousData });

export const useEntityChanges = (kind: string, name: string, from: number, to: number) =>
  useQuery({ queryKey: ['catalog', 'changes', kind, name, from, to], queryFn: () => catalogApi.changes(kind, name, from, to), placeholderData: keepPreviousData });

export const useEntityScorecard = (kind: string, name: string) =>
  useQuery({ queryKey: ['catalog', 'scorecard', kind, name], queryFn: () => catalogApi.scorecard(kind, name) });

export const useEntityDefinition = (kind: string, name: string, format: 'backstage' | 'datadog', enabled = true) =>
  useQuery({ queryKey: ['catalog', 'definition', kind, name, format], queryFn: () => catalogApi.definition(kind, name, format), enabled, retry: false });

export const useCatalogConflicts = () => useQuery({ queryKey: ['catalog', 'conflicts'], queryFn: async () => (await catalogApi.conflicts()).conflicts });

export const useScorecards = (days = 30) => useQuery({ queryKey: ['catalog', 'scorecards', days], queryFn: () => catalogApi.scorecards(days), refetchInterval: 5 * 60_000 });

export const useRules = () => useQuery({ queryKey: ['catalog', 'rules'], queryFn: async () => (await catalogApi.rules()).rules });

export const useRulePreview = (expression: string, kinds: EntityKind[], enabled: boolean) =>
  useQuery({
    queryKey: ['catalog', 'preview', expression, kinds],
    queryFn: () => catalogApi.preview(expression, kinds),
    enabled: enabled && Boolean(expression.trim()),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

export const useGitSources = () => useQuery({ queryKey: ['catalog', 'git-sources'], queryFn: async () => (await catalogApi.gitSources()).sources, refetchInterval: 60_000 });

export const useGaps = () => useQuery({ queryKey: ['catalog', 'gaps'], queryFn: catalogApi.gaps, refetchInterval: 5 * 60_000 });

// ------------------------------------------------------------------ actions

/** Entity edits also change the service definitions insights and APM read. */
const ENTITY_KEYS = ['catalog', 'service-ownership', 'service-definitions'];

export function useSaveEntity(kind: EntityKind, name: string, opts: { create?: boolean; onDone?: (e: EntityDetail) => void } = {}) {
  return useAction((input: EntityInput) => (opts.create ? catalogApi.create({ ...input, kind, name }) : catalogApi.update(kind, name, input)), {
    invalidate: ENTITY_KEYS,
    success: (e) => (opts.create ? `Added ${e.ref} to the catalog` : 'Definition saved'),
    onSuccess: (e) => opts.onDone?.(e),
  });
}

export function useDeleteEntity(onDone?: () => void) {
  return useAction((e: { kind: string; name: string }) => catalogApi.remove(e.kind, e.name), {
    invalidate: ENTITY_KEYS,
    success: (_, e) => `Removed the definition of ${e.kind}:${e.name}`,
    onSuccess: () => onDone?.(),
  });
}

export function usePageEntity(kind: string, name: string, onDone?: (r: PageResult) => void) {
  return useAction((body: { summary?: string; details?: string; severity?: string }) => catalogApi.page(kind, name, body), {
    invalidate: ['catalog', 'alerts', 'overview'],
    success: (r) => (r.created ? `Paged ${r.serviceName}` : `Added to the open alert on ${r.serviceName}`),
    onSuccess: (r) => onDone?.(r),
  });
}

export function useResolveConflict(kind: string, name: string) {
  return useAction((v: { field: EntityField; use: 'git' | 'local' }) => catalogApi.resolveConflict(kind, name, v.field, v.use), {
    invalidate: ENTITY_KEYS,
    success: (_, v) => (v.use === 'git' ? 'Kept the value from git' : 'Kept the local value'),
  });
}

export const useEvaluate = () =>
  useAction(() => catalogApi.evaluate(), {
    invalidate: ['catalog'],
    success: (r) => `Scored ${r.entities} entities`,
  });

export function useSaveRule(id: string | null, onDone?: (r: ScorecardRule) => void) {
  return useAction((r: ScorecardRuleInput) => (id ? catalogApi.updateRule(id, r) : catalogApi.createRule(r)), {
    invalidate: ['catalog'],
    success: (r) => (id ? `Saved "${r.name}"` : `Added "${r.name}"`),
    onSuccess: (r) => onDone?.(r),
  });
}

export const useToggleRule = () =>
  useAction((v: { id: string; enabled: boolean }) => catalogApi.updateRule(v.id, { enabled: v.enabled }), {
    invalidate: ['catalog'],
    success: (r) => `${r.enabled ? 'Enabled' : 'Disabled'} "${r.name}"`,
  });

export const useDeleteRule = () => useAction((id: string) => catalogApi.deleteRule(id), { invalidate: ['catalog'], success: 'Rule deleted' });

export function useSaveGitSource(id: string | null, onDone?: (s: GitSource) => void) {
  return useAction((s: GitSourceInput) => (id ? catalogApi.updateGitSource(id, s) : catalogApi.createGitSource(s)), {
    invalidate: ['catalog'],
    success: (s) => (id ? `Saved ${s.name}` : `Added ${s.name}; it syncs within a minute`),
    onSuccess: (s) => onDone?.(s),
  });
}

export const useToggleGitSource = () =>
  useAction((v: { id: string; enabled: boolean }) => catalogApi.updateGitSource(v.id, { enabled: v.enabled }), {
    invalidate: ['catalog'],
    success: (s) => `${s.enabled ? 'Enabled' : 'Paused'} ${s.name}`,
  });

export const useDeleteGitSource = () =>
  useAction((id: string) => catalogApi.deleteGitSource(id), {
    invalidate: ENTITY_KEYS,
    success: (r) => (r.detached ? `Git source removed; ${r.detached} entities are now edited in Opsvorn` : 'Git source removed'),
  });

export function useSyncGitSource(onDone?: (r: GitSyncResult, id: string) => void) {
  return useAction((v: { id: string; force?: boolean }) => catalogApi.syncGitSource(v.id, v.force), {
    invalidate: ENTITY_KEYS,
    success: (r) =>
      r.status === 'error'
        ? undefined
        : r.status === 'unchanged'
          ? 'Already up to date'
          : `Synced ${r.files} files · ${r.created} new, ${r.updated} updated${r.conflicts ? `, ${r.conflicts} conflicts` : ''}`,
    onSuccess: (r, v) => {
      if (r.status === 'error') toast.error(r.error ?? 'Sync failed');
      onDone?.(r, v.id);
    },
  });
}

export function useImportDefinitions(onDone?: (r: DefinitionImportResult) => void) {
  return useAction((body: { content: string; dryRun: boolean; label?: string }) => catalogApi.importDefinitions(body), {
    invalidate: (_, v) => (v.dryRun ? [] : ENTITY_KEYS),
    success: (r) => {
      if (r.dryRun) return undefined;
      const n = r.items.filter((i) => i.action === 'create' || i.action === 'update').length;
      return n ? `Imported ${n} ${n === 1 ? 'entity' : 'entities'}` : 'Nothing to change';
    },
    onSuccess: (r) => onDone?.(r),
  });
}

export function useCreateService(onDone?: (r: CreateServiceResult) => void) {
  return useAction((body: CreateServiceInput) => catalogApi.createService(body), {
    invalidate: [...ENTITY_KEYS, 'services', 'policies', 'monitors'],
    success: (r) => `Created ${r.ref}`,
    onSuccess: (r) => onDone?.(r),
  });
}
