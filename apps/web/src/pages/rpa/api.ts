import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  RpaApproval,
  RpaBot,
  RpaBotListItem,
  RpaBotSettings,
  RpaDataset,
  RpaDatasetColumn,
  RpaDatasetRow,
  RpaDefinition,
  RpaDiffEntry,
  RpaFileInfo,
  RpaHealth,
  RpaOverview,
  RpaPickerResult,
  RpaQueue,
  RpaQueueItem,
  RpaRun,
  RpaRunDetail,
  RpaRunDiff,
  RpaScheduleConfig,
  RpaTemplate,
  RpaTrigger,
  RpaTriggerType,
  RpaVaultEntry,
  RpaVaultType,
  RpaVersion,
} from '@shared/rpa';
import { http, request } from '../../lib/api';

export type RpaTriggerWithToken = RpaTrigger & { token?: string; url?: string };
export interface ImportResult {
  inserted: number;
  updated: number;
  skipped: number;
  total: number;
}
export interface CsvPreview {
  delimiter: string;
  columns: RpaDatasetColumn[];
  rows: Array<Record<string, string>>;
  total: number;
}
export interface RunsQuery {
  botId?: string;
  status?: string;
  trigger?: string;
  before?: string;
  limit?: number;
  includeDebug?: boolean;
}
export interface BotInput {
  name?: string;
  description?: string;
  ownerTeam?: string;
  serviceId?: string | null;
  tags?: string[];
  settings?: Partial<RpaBotSettings>;
  enabled?: boolean;
  draft?: RpaDefinition;
  expectedUpdatedAt?: string;
}
export interface VersionDetail {
  version: number;
  note: string;
  publishedAt: string;
  publishedByName: string | null;
  definition: RpaDefinition;
}
export interface BotExport {
  format: string;
  version: number;
  name?: string;
  bot: { name: string; description?: string; ownerTeam?: string; tags?: string[]; settings?: unknown; definition: unknown };
  triggers?: Array<{ type: RpaTriggerType; name?: string; config: Record<string, unknown> }>;
}
export type ApprovalFilter = 'pending' | 'approved' | 'rejected' | 'expired' | 'all';

const q = (v: Record<string, string | number | boolean | undefined | null>) => v;

export const rpaApi = {
  overview: () => http.get<RpaOverview>('/rpa/overview'),
  templates: () => http.get<RpaTemplate[]>('/rpa/templates'),
  env: () => http.get<{ vars: Record<string, string> }>('/rpa/env'),
  saveEnv: (vars: Record<string, string>) => http.put<{ vars: Record<string, string> }>('/rpa/env', { vars }),

  bots: () => http.get<RpaBotListItem[]>('/rpa/bots'),
  bot: (id: string) => http.get<RpaBot>(`/rpa/bots/${id}`),
  createBot: (body: BotInput & { name: string; templateId?: string }) => http.post<RpaBot>('/rpa/bots', body),
  importBot: (doc: BotExport) => http.post<{ bot: RpaBot; warnings: string[]; tokens: Array<{ triggerId: string; token: string; url: string }> }>('/rpa/bots/import', doc),
  updateBot: (id: string, body: BotInput) => http.patch<RpaBot>(`/rpa/bots/${id}`, body),
  deleteBot: (id: string) => http.del<void>(`/rpa/bots/${id}`),
  cloneBot: (id: string, name?: string) => http.post<RpaBot>(`/rpa/bots/${id}/clone`, name ? { name } : {}),
  publish: (id: string, note: string) => http.post<RpaBot>(`/rpa/bots/${id}/publish`, { note }),
  versions: (id: string) => http.get<RpaVersion[]>(`/rpa/bots/${id}/versions`),
  version: (id: string, v: number) => http.get<VersionDetail>(`/rpa/bots/${id}/versions/${v}`),
  diff: (id: string, from?: string, to?: string) => http.get<{ from: string; to: string; changes: RpaDiffEntry[] }>(`/rpa/bots/${id}/diff`, q({ from, to })),
  rollback: (id: string, version: number) => http.post<RpaBot>(`/rpa/bots/${id}/rollback`, { version }),
  health: (id: string, days: number) => http.get<RpaHealth>(`/rpa/bots/${id}/health`, { days }),

  startRun: (id: string, body: { inputs?: Record<string, unknown>; priority?: 'low' | 'normal' | 'high' }) => http.post<RpaRun>(`/rpa/bots/${id}/runs`, body),
  startBatch: (
    id: string,
    body: { datasetId: string; inputs?: Record<string, unknown>; mapping?: Record<string, string>; limit?: number; priority?: 'low' | 'normal' | 'high' },
  ) =>
    http.post<{ batchId: string; runs: number; runIds: string[]; skipped: number }>(`/rpa/bots/${id}/runs/batch`, body),
  debug: (id: string, body: { definition?: RpaDefinition; inputs?: Record<string, unknown>; untilStepId?: string | null }) => http.post<RpaRun>(`/rpa/bots/${id}/debug`, body),
  picker: (id: string, body: { url?: string; untilStepId?: string; definition?: RpaDefinition; inputs?: Record<string, unknown> }) =>
    http.post<RpaRun>(`/rpa/bots/${id}/picker`, body),
  snapshot: (runId: string) => http.get<RpaPickerResult>(`/rpa/runs/${runId}/snapshot`),
  runs: (query: RunsQuery) => http.get<RpaRun[]>('/rpa/runs', q({ ...query, includeDebug: query.includeDebug ? 'true' : undefined })),
  run: (id: string) => http.get<RpaRunDetail>(`/rpa/runs/${id}`),
  runDiff: (id: string) => http.get<RpaRunDiff>(`/rpa/runs/${id}/diff`),
  cancelRun: (id: string) => http.post<{ status: string }>(`/rpa/runs/${id}/cancel`, {}),
  rerun: (id: string, inputs?: Record<string, unknown>) => http.post<RpaRun>(`/rpa/runs/${id}/rerun`, inputs ? { inputs } : {}),

  assets: (botId: string) => http.get<RpaFileInfo[]>(`/rpa/bots/${botId}/assets`),
  uploadAsset: (botId: string, body: { name: string; mime?: string; data: string }) => http.post<RpaFileInfo>(`/rpa/bots/${botId}/assets`, body),
  deleteAsset: (botId: string, fileId: string) => http.del<void>(`/rpa/bots/${botId}/assets/${fileId}`),

  triggers: (botId: string) => http.get<RpaTrigger[]>(`/rpa/bots/${botId}/triggers`),
  createTrigger: (botId: string, body: { type: RpaTriggerType; name?: string; enabled?: boolean; config: Record<string, unknown> }) =>
    http.post<RpaTriggerWithToken>(`/rpa/bots/${botId}/triggers`, body),
  updateTrigger: (id: string, body: { name?: string; enabled?: boolean; config?: Record<string, unknown> }) => http.patch<RpaTrigger>(`/rpa/triggers/${id}`, body),
  deleteTrigger: (id: string) => http.del<void>(`/rpa/triggers/${id}`),
  rotateTrigger: (id: string) => http.post<RpaTriggerWithToken>(`/rpa/triggers/${id}/rotate`, {}),
  previewSchedule: (body: Partial<RpaScheduleConfig> & { count?: number }) =>
    http.post<{ ok: boolean; times: string[]; timezone?: string; error?: string }>('/rpa/schedules/preview', body),

  approvals: (status: ApprovalFilter, botId?: string) => http.get<RpaApproval[]>('/rpa/approvals', q({ status, botId, limit: 200 })),
  approval: (id: string) => http.get<RpaApproval>(`/rpa/approvals/${id}`),
  decide: (id: string, approved: boolean, comment?: string) => http.post<RpaApproval>(`/rpa/approvals/${id}/decision`, { approved, comment: comment || undefined }),

  datasets: () => http.get<RpaDataset[]>('/rpa/datasets'),
  dataset: (id: string) => http.get<RpaDataset>(`/rpa/datasets/${id}`),
  previewCsv: (csv: string) => http.post<CsvPreview>('/rpa/datasets/preview', { csv }),
  createDataset: (body: { name: string; description?: string; columns?: RpaDatasetColumn[]; uniqueKey?: string | null; csv?: string }) =>
    http.post<RpaDataset & { import: ImportResult }>('/rpa/datasets', body),
  updateDataset: (id: string, body: { name?: string; description?: string; columns?: RpaDatasetColumn[]; uniqueKey?: string | null; renames?: Record<string, string> }) =>
    http.patch<RpaDataset>(`/rpa/datasets/${id}`, body),
  deleteDataset: (id: string, force = false) => request<void>('DELETE', `/rpa/datasets/${id}`, undefined, { force: force ? 'true' : undefined }),
  rows: (id: string, query: { offset: number; limit: number; q?: string }) => http.get<{ total: number; rows: RpaDatasetRow[] }>(`/rpa/datasets/${id}/rows`, q(query)),
  addRows: (id: string, rows: Array<Record<string, unknown>>, mode: 'append' | 'upsert' | 'replace' = 'append') => http.post<ImportResult>(`/rpa/datasets/${id}/rows`, { rows, mode }),
  importCsv: (id: string, csv: string, mode: 'append' | 'upsert' | 'replace') => http.post<ImportResult>(`/rpa/datasets/${id}/import`, { csv, mode }),
  updateRow: (id: string, rowId: number, data: Record<string, unknown>) => http.patch<RpaDatasetRow>(`/rpa/datasets/${id}/rows/${rowId}`, { data }),
  deleteRows: (id: string, ids: number[]) => http.post<{ deleted: number }>(`/rpa/datasets/${id}/rows/delete`, { ids }),

  vault: () => http.get<RpaVaultEntry[]>('/rpa/vault'),
  createVault: (body: { name: string; type: RpaVaultType; description?: string; access?: 'all' | 'selected'; botIds?: string[]; fields: Record<string, string> }) =>
    http.post<RpaVaultEntry>('/rpa/vault', body),
  updateVault: (id: string, body: { description?: string; access?: 'all' | 'selected'; botIds?: string[]; fields?: Record<string, string> }) =>
    http.patch<RpaVaultEntry>(`/rpa/vault/${id}`, body),
  deleteVault: (id: string, force = false) => request<void>('DELETE', `/rpa/vault/${id}`, undefined, { force: force ? 'true' : undefined }),

  queues: () => http.get<RpaQueue[]>('/rpa/queues'),
  queue: (id: string) => http.get<RpaQueue>(`/rpa/queues/${id}`),
  createQueue: (body: { name: string; description?: string; botId?: string | null; maxAttempts?: number; slaMinutes?: number | null }) => http.post<RpaQueue>('/rpa/queues', body),
  updateQueue: (id: string, body: { name?: string; description?: string; botId?: string | null; maxAttempts?: number; slaMinutes?: number | null }) =>
    http.patch<RpaQueue>(`/rpa/queues/${id}`, body),
  deleteQueue: (id: string) => http.del<void>(`/rpa/queues/${id}`),
  queueItems: (id: string, status?: string) => http.get<RpaQueueItem[]>(`/rpa/queues/${id}/items`, q({ status, limit: 200 })),
  addQueueItems: (id: string, items: Array<{ reference?: string; data?: Record<string, unknown>; priority?: 'low' | 'normal' | 'high'; deadline?: string | null }>) =>
    http.post<{ added: number; ids: string[] }>(`/rpa/queues/${id}/items`, { items }),
  retryQueueItem: (id: string, itemId: string) => http.post<RpaQueueItem>(`/rpa/queues/${id}/items/${itemId}/retry`, {}),
  deleteQueueItem: (id: string, itemId: string) => http.del<void>(`/rpa/queues/${id}/items/${itemId}`),
};

/** Download URLs (served with content-disposition by the API). */
export const fileUrl = (id: string) => `/api/v1/rpa/files/${id}`;
export const artifactUrl = (name: string) => `/api/v1/artifacts/${encodeURIComponent(name)}`;
export const botExportUrl = (id: string, source: 'draft' | 'published' = 'published') => `/api/v1/rpa/bots/${id}/export?source=${source}`;
export const datasetExportUrl = (id: string) => `/api/v1/rpa/datasets/${id}/export`;

// ------------------------------------------------------------------ queries

export const ACTIVE_STATUSES = ['queued', 'running', 'waiting'];
export const isActive = (status: string | undefined) => Boolean(status && ACTIVE_STATUSES.includes(status));

export const useRpaOverview = () => useQuery({ queryKey: ['rpa', 'overview'], queryFn: rpaApi.overview, refetchInterval: 15_000 });
export const useRpaBots = () => useQuery({ queryKey: ['rpa', 'bots'], queryFn: rpaApi.bots, refetchInterval: 15_000 });
export const useRpaBot = (id: string | undefined) =>
  useQuery({ queryKey: ['rpa', 'bot', id], queryFn: () => rpaApi.bot(id!), enabled: Boolean(id), refetchInterval: 30_000 });
export const useRpaTemplates = () => useQuery({ queryKey: ['rpa', 'templates'], queryFn: rpaApi.templates, staleTime: Infinity });
export const useRpaRuns = (query: RunsQuery) =>
  useQuery({
    queryKey: ['rpa', 'runs', query],
    queryFn: () => rpaApi.runs(query),
    placeholderData: keepPreviousData,
    refetchInterval: (qr) => (qr.state.data?.some((r) => isActive(r.status)) ? 3_000 : 15_000),
  });
export const useRpaRun = (id: string | undefined) =>
  useQuery({
    queryKey: ['rpa', 'run', id],
    queryFn: () => rpaApi.run(id!),
    enabled: Boolean(id),
    refetchInterval: (qr) => (!qr.state.data || isActive(qr.state.data.status) ? 1_500 : false),
  });
export const useRpaVersions = (botId: string) => useQuery({ queryKey: ['rpa', 'bot', botId, 'versions'], queryFn: () => rpaApi.versions(botId) });
export const useRpaHealth = (botId: string, days: number) =>
  useQuery({ queryKey: ['rpa', 'bot', botId, 'health', days], queryFn: () => rpaApi.health(botId, days), placeholderData: keepPreviousData, refetchInterval: 60_000 });
export const useRpaTriggers = (botId: string) => useQuery({ queryKey: ['rpa', 'bot', botId, 'triggers'], queryFn: () => rpaApi.triggers(botId), refetchInterval: 30_000 });
export const useRpaAssets = (botId: string) => useQuery({ queryKey: ['rpa', 'bot', botId, 'assets'], queryFn: () => rpaApi.assets(botId) });
export const useRpaApprovals = (status: ApprovalFilter, botId?: string) =>
  useQuery({ queryKey: ['rpa', 'approvals', status, botId], queryFn: () => rpaApi.approvals(status, botId), refetchInterval: 10_000, placeholderData: keepPreviousData });
export const useRpaDatasets = () => useQuery({ queryKey: ['rpa', 'datasets'], queryFn: rpaApi.datasets });
export const useRpaDataset = (id: string | undefined) => useQuery({ queryKey: ['rpa', 'dataset', id], queryFn: () => rpaApi.dataset(id!), enabled: Boolean(id) });
export const useRpaRows = (id: string, query: { offset: number; limit: number; q?: string }) =>
  useQuery({ queryKey: ['rpa', 'dataset', id, 'rows', query], queryFn: () => rpaApi.rows(id, query), placeholderData: keepPreviousData });
export const useRpaVault = () => useQuery({ queryKey: ['rpa', 'vault'], queryFn: rpaApi.vault });
export const useRpaEnv = () => useQuery({ queryKey: ['rpa', 'env'], queryFn: rpaApi.env });
export const useRpaQueues = () => useQuery({ queryKey: ['rpa', 'queues'], queryFn: rpaApi.queues, refetchInterval: 15_000 });
export const useRpaQueue = (id: string | undefined) =>
  useQuery({ queryKey: ['rpa', 'queue', id], queryFn: () => rpaApi.queue(id!), enabled: Boolean(id), refetchInterval: 10_000 });
export const useRpaQueueItems = (id: string, status?: string) =>
  useQuery({ queryKey: ['rpa', 'queue', id, 'items', status], queryFn: () => rpaApi.queueItems(id, status), refetchInterval: 10_000, placeholderData: keepPreviousData });
