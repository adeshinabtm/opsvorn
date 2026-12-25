import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { http } from '../../lib/api';

// Shapes of the /api/v1/gitops endpoints (apps/server/src/api/gitops.ts).

export type Role = 'viewer' | 'responder' | 'admin';
export type ChangeAction = 'create' | 'update' | 'delete' | 'noop';
export type PlanStatus = 'planned' | 'pending_approval' | 'applying' | 'applied' | 'partial' | 'failed' | 'invalid' | 'noop' | 'discarded' | 'superseded';
export type SourceType = 'github' | 'https' | 'directory';
export type DriftStatus = 'in_sync' | 'drifted' | 'missing' | 'error';

export interface UserRef {
  id: string;
  name: string;
}

export interface DiffEntry {
  path: string;
  op: 'add' | 'remove' | 'replace';
  before?: unknown;
  after?: unknown;
  /** The values are stand-ins for secret values. */
  secret?: boolean;
}

export interface PlanSummary {
  create: number;
  adopt: number;
  update: number;
  delete: number;
  noop: number;
  errors: number;
  warnings: number;
}

export interface PlanIssue {
  message: string;
  kind?: string;
  name?: string;
  file?: string;
  index?: number;
}

export interface PlanChange {
  kind: string;
  name: string;
  display: string;
  action: ChangeAction;
  adopt?: boolean;
  renamedFrom?: string;
  takeOver?: boolean;
  id: string | null;
  file?: string;
  index?: number;
  diff: DiffEntry[];
  warnings: string[];
}

export interface ApplyItem {
  kind: string;
  name: string;
  action: ChangeAction;
  id: string | null;
  ok: boolean;
  error?: string;
  skipped?: string;
}

export interface PlanBrief {
  id: string;
  sourceId: string | null;
  sourceName: string | null;
  origin: string;
  status: PlanStatus;
  trigger: string | null;
  commit: string | null;
  commitMessage: string | null;
  commitAuthor: string | null;
  ref: string | null;
  prune: boolean;
  summary: Partial<PlanSummary>;
  error: string | null;
  errorCount: number;
  warningCount: number;
  createdBy: UserRef | null;
  appliedBy: UserRef | null;
  createdAt: string;
  appliedAt: string | null;
}

/** A stored plan (GET /plans/:id) or a transient one (POST /plan with save: false). */
export interface PlanDetail {
  id: string | null;
  transient?: boolean;
  sourceId: string | null;
  sourceName?: string | null;
  origin: string;
  status: PlanStatus;
  trigger?: string | null;
  commit: string | null;
  commitMessage?: string | null;
  commitAuthor?: string | null;
  ref?: string | null;
  prune: boolean;
  pruneKinds: string[];
  summary: Partial<PlanSummary>;
  changes: PlanChange[];
  errors: PlanIssue[];
  warnings: PlanIssue[];
  results?: ApplyItem[];
  error?: string | null;
  createdByUser?: UserRef | null;
  appliedByUser?: UserRef | null;
  createdAt?: string;
  appliedAt?: string | null;
  hasDocuments?: boolean;
}

export interface KindInfo {
  kind: string;
  plural: string;
  apiVersion: string;
  category: string;
  description: string;
  nameField: string;
  dependsOn: string[];
  readRole: Role;
  writeRole: Role;
  immutable: string[];
  example: { apiVersion: string; kind: string; metadata: { name: string; labels?: Record<string, string> }; spec: Record<string, unknown> };
  managed: number;
  drifted: number;
}

export interface SourceView {
  id: string;
  name: string;
  type: SourceType;
  config: Record<string, unknown> & { variables?: Record<string, string> };
  enabled: boolean;
  autoApply: boolean;
  prune: boolean;
  pollMinutes: number;
  revertDrift: boolean;
  notifyOnDrift: boolean;
  notifyChannelIds: string[];
  pageServiceId: string | null;
  runAsUserId: string | null;
  lastSyncAt: string | null;
  lastCommit: string | null;
  lastStatus: string;
  lastError: string | null;
  nextSyncAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  hasToken: boolean;
  hasWebhookSecret: boolean;
  webhookUrl: string;
  managed: number;
  drifted: number;
}

export interface SourceInput {
  name?: string;
  type?: SourceType;
  config?: Record<string, unknown>;
  token?: string | null;
  webhookSecret?: string | null;
  enabled?: boolean;
  autoApply?: boolean;
  prune?: boolean;
  pollMinutes?: number;
  revertDrift?: boolean;
  notifyOnDrift?: boolean;
  notifyChannelIds?: string[];
  pageServiceId?: string | null;
  runAsUserId?: string | null;
}

export interface SyncResult {
  status: string;
  planId?: string;
  commit?: string | null;
  error?: string | null;
  summary?: Partial<PlanSummary>;
}

export interface SourceTestResult {
  ok: boolean;
  unchanged?: boolean;
  error?: string;
  commit?: string;
  ref?: string | null;
  message?: string | null;
  author?: string | null;
  files?: string[];
  fileCount?: number;
  documents?: number;
  kinds?: Record<string, number>;
  errors?: PlanIssue[];
  warnings?: PlanIssue[];
}

export interface DriftSummary {
  total: number;
  in_sync: number;
  drifted: number;
  missing: number;
  error: number;
  lastCheckedAt: string | null;
}

export interface DriftItem {
  kind: string;
  name: string;
  resourceId: string;
  sourceId: string | null;
  sourceName: string | null;
  origin: string;
  path: string | null;
  commit: string | null;
  status: DriftStatus;
  drift: DiffEntry[];
  error: string | null;
  checkedAt: string | null;
  notifiedAt: string | null;
  appliedAt: string;
}

export interface DriftCheckResult {
  checked: number;
  inSync: number;
  drifted: number;
  missing: number;
  errors: number;
  error?: string;
}

export interface Overview {
  kinds: Array<{ kind: string; plural: string; category: string; description: string; managed: number; drifted: number; bySource: Record<string, number> }>;
  drift: DriftSummary;
  sources: SourceView[];
  recentPlans: PlanBrief[];
  pendingPlans: PlanBrief[];
}

export interface ResourceRow {
  kind: string;
  id: string;
  name: string;
  display: string;
  managed: boolean;
  origin: string | null;
  sourceId: string | null;
  sourceName: string | null;
  path: string | null;
  driftStatus: DriftStatus | null;
  appliedAt: string | null;
  missing?: boolean;
}

export interface ManagedInfo {
  managed: boolean;
  kind: string;
  resourceId: string;
  name?: string;
  origin?: string;
  source?: { id: string; name: string; type: SourceType; enabled: boolean } | null;
  path?: string | null;
  commit?: string | null;
  commitUrl?: string | null;
  fileUrl?: string | null;
  appliedAt?: string;
  appliedBy?: UserRef | null;
  labels?: Record<string, string>;
  drift?: { status: DriftStatus; checkedAt: string | null; error: string | null; entries: DiffEntry[] };
}

export interface ManagedListItem {
  resourceId: string;
  name: string;
  origin: string;
  sourceId: string | null;
  sourceName: string | null;
  driftStatus: DriftStatus;
  appliedAt: string;
}

export interface SecretView {
  name: string;
  description: string | null;
  keys: string[];
  createdAt: string;
  updatedAt: string;
  usedBy: Array<{ kind: string; name: string; keys: string[] }>;
}

export interface ImportNote {
  kind?: string;
  name?: string;
  message: string;
}

export interface ImportResponse {
  format: string;
  documents: unknown[];
  yaml: string;
  counts: Record<string, number>;
  todos: ImportNote[];
  skipped: ImportNote[];
  secrets: Array<{ name: string; key: string }>;
  secretsStored: Array<{ name: string; keys: string[]; created: boolean }>;
}

export interface ExportQuery {
  kinds?: string;
  managedOnly?: boolean;
  sourceId?: string;
  dependencies?: boolean;
  resources?: string;
  ids?: boolean;
}

export interface ExportFilesResult {
  files: Array<{ path: string; content: string }>;
  documents: number;
  secretsNeeded: Array<{ name: string; keys: string[]; usedBy: string[]; exists: boolean }>;
  warnings: string[];
  skippedKinds: Array<{ kind: string; reason: string }>;
}

export interface ValidateResult {
  valid: boolean;
  documents: number;
  kinds: Record<string, number>;
  errors: PlanIssue[];
  warnings: PlanIssue[];
  secrets: string[];
  env: string[];
}

export interface CliInfo {
  name: string;
  version: string;
  node: string;
  files: string[];
  install: string;
}

export interface OpenApiOperation {
  operationId?: string;
  tags?: string[];
  summary?: string;
  description?: string;
  parameters?: Array<{ name: string; in: string; required?: boolean; description?: string; schema?: unknown }>;
  requestBody?: { content?: Record<string, { schema?: unknown }> };
  responses?: Record<string, unknown>;
  'x-opsvorn-role'?: string;
}

export interface OpenApiDoc {
  openapi: string;
  info: { title: string; version: string; description?: string };
  tags?: Array<{ name: string; description?: string }>;
  paths: Record<string, Record<string, OpenApiOperation>>;
}

/** Documents to plan or apply, with the run options of POST /plan and POST /apply. */
export interface RunInput {
  yaml: string;
  prune?: boolean;
  takeOver?: boolean;
  env?: Record<string, string>;
}

const G = '/gitops';
const enc = encodeURIComponent;

export const gitopsApi = {
  kinds: () => http.get<{ kinds: KindInfo[] }>(`${G}/kinds`),
  overview: () => http.get<Overview>(`${G}/overview`),

  plans: (q: { sourceId?: string; status?: string; limit?: number; before?: string | null }) =>
    http.get<{ plans: PlanBrief[]; nextBefore: string | null }>(`${G}/plans`, q),
  plan: (id: string) => http.get<{ plan: PlanDetail }>(`${G}/plans/${enc(id)}`),
  applyPlan: (id: string) => http.post<{ plan: PlanDetail }>(`${G}/plans/${enc(id)}/apply`),
  discardPlan: (id: string) => http.post<{ plan: PlanDetail }>(`${G}/plans/${enc(id)}/discard`),
  preview: (body: RunInput) => http.post<{ plan: PlanDetail }>(`${G}/plan`, { ...body, save: false }),
  apply: (body: RunInput) => http.post<{ plan: PlanDetail }>(`${G}/apply`, body),
  validate: (yaml: string) => http.post<ValidateResult>(`${G}/validate`, { yaml }),

  sources: () => http.get<{ sources: SourceView[] }>(`${G}/sources`),
  createSource: (body: SourceInput) => http.post<{ source: SourceView }>(`${G}/sources`, body),
  updateSource: (id: string, body: SourceInput) => http.patch<{ source: SourceView }>(`${G}/sources/${enc(id)}`, body),
  deleteSource: (id: string) => http.del<{ ok: boolean; released: number }>(`${G}/sources/${enc(id)}`),
  syncSource: (id: string, force = false) => http.post<{ result: SyncResult; source: SourceView }>(`${G}/sources/${enc(id)}/sync`, { force, wait: true }),
  testSource: (body: { name?: string; type: SourceType; config: Record<string, unknown>; token?: string }) =>
    http.post<SourceTestResult>(`${G}/sources/test`, body),
  testSavedSource: (id: string) => http.post<SourceTestResult>(`${G}/sources/${enc(id)}/test`, {}),
  sourceHistory: (id: string) => http.get<{ plans: PlanBrief[] }>(`${G}/sources/${enc(id)}/history`, { limit: 25 }),

  drift: (q: { sourceId?: string; all?: boolean }) => http.get<{ items: DriftItem[]; summary: DriftSummary }>(`${G}/drift`, q),
  checkDrift: (body: { sourceId?: string | null } = {}) => http.post<{ result: DriftCheckResult; summary: DriftSummary }>(`${G}/drift/check`, body),

  resources: (kind?: string) =>
    http.get<{ items: ResourceRow[]; errors: Array<{ kind: string; error: string }> }>(`${G}/resources`, { kind }),
  deleteResource: (kind: string, name: string, force = false) =>
    http.del<{ kind: string; name: string; id: string; deleted: boolean }>(`${G}/resources/${enc(kind)}/${enc(name)}${force ? '?force=true' : ''}`),
  releaseResource: (kind: string, name: string) => http.post<{ released: { kind: string; name: string } }>(`${G}/resources/${enc(kind)}/${enc(name)}/release`),
  managed: (kind: string, id: string) => http.get<ManagedInfo>(`${G}/managed`, { kind, id }),
  managedList: (kind: string) => http.get<{ items: ManagedListItem[] }>(`${G}/managed`, { kind }),

  exportYaml: (q: ExportQuery) => http.get<string>(`${G}/export`, { ...q, format: 'yaml' }),
  exportFiles: (q: ExportQuery) => http.get<ExportFilesResult>(`${G}/export`, { ...q, format: 'files' }),

  secrets: () => http.get<{ secrets: SecretView[] }>(`${G}/secrets`),
  createSecret: (body: { name: string; description?: string; data: Record<string, string> }) => http.post<{ secret: { name: string } }>(`${G}/secrets`, body),
  updateSecret: (name: string, body: { description?: string; data?: Record<string, string | null> }) =>
    http.patch<{ secret: SecretView }>(`${G}/secrets/${enc(name)}`, body),
  deleteSecret: (name: string, force = false) => http.del<{ ok: boolean }>(`${G}/secrets/${enc(name)}${force ? '?force=true' : ''}`),

  importKuma: (body: { backup: unknown; secretName?: string; storeSecrets?: boolean }) => http.post<ImportResponse>(`${G}/import/uptime-kuma`, body),
  importFiles: (tool: string, body: { files: Array<{ name?: string; text: string }>; channelMap?: Record<string, string>; metricsFrom?: 'remote_write' | 'scrape'; secretName?: string; storeSecrets?: boolean }) =>
    http.post<ImportResponse>(`${G}/import/${tool}`, body),

  cli: () => http.get<CliInfo>(`${G}/cli`),
  openapi: () => http.get<OpenApiDoc>('/openapi.json'),
};

/** Export URL for plain links (downloads authenticate with the session cookie). */
export function exportUrl(q: ExportQuery & { format: 'yaml' | 'json' | 'tar'; download?: boolean }): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  return `/api/v1${G}/export?${qs.toString()}`;
}

// ------------------------------------------------------------------ queries

export const useKinds = () => useQuery({ queryKey: ['gitops', 'kinds'], queryFn: gitopsApi.kinds, staleTime: 60_000 });
export const useGitopsOverview = () => useQuery({ queryKey: ['gitops', 'overview'], queryFn: gitopsApi.overview, refetchInterval: 30_000 });
export const useSources = () => useQuery({ queryKey: ['gitops', 'sources'], queryFn: gitopsApi.sources, refetchInterval: 30_000 });
export const useSourceHistory = (id: string | null) =>
  useQuery({ queryKey: ['gitops', 'source-history', id], queryFn: () => gitopsApi.sourceHistory(id!), enabled: Boolean(id) });
export const usePlan = (id: string | null) =>
  useQuery({
    queryKey: ['gitops', 'plan', id],
    queryFn: () => gitopsApi.plan(id!),
    enabled: Boolean(id),
    refetchInterval: (q) => (q.state.data?.plan.status === 'applying' ? 2000 : false),
  });

export function usePlans(filters: { sourceId?: string; status?: string }) {
  return useInfiniteQuery({
    queryKey: ['gitops', 'plans', filters],
    queryFn: ({ pageParam }) => gitopsApi.plans({ ...filters, limit: 50, before: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextBefore,
    placeholderData: keepPreviousData,
  });
}

export const useDrift = (q: { sourceId?: string; all?: boolean }) =>
  useQuery({ queryKey: ['gitops', 'drift', q], queryFn: () => gitopsApi.drift(q), placeholderData: keepPreviousData, refetchInterval: 60_000 });
export const useResources = (kind?: string) =>
  useQuery({ queryKey: ['gitops', 'resources', kind ?? ''], queryFn: () => gitopsApi.resources(kind), placeholderData: keepPreviousData });
export const useSecrets = (enabled = true) => useQuery({ queryKey: ['gitops', 'secrets'], queryFn: gitopsApi.secrets, enabled });
export const useCliInfo = () => useQuery({ queryKey: ['gitops', 'cli'], queryFn: gitopsApi.cli, staleTime: 5 * 60_000 });
export const useOpenApi = () => useQuery({ queryKey: ['gitops', 'openapi'], queryFn: gitopsApi.openapi, staleTime: 5 * 60_000 });
