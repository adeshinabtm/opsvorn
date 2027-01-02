// Typed client for /api/v1/notebooks: list and detail queries, cell rendering, and the save and
// snapshot calls whose conflict responses carry the newer notebook.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  Cell,
  CellRenderResponse,
  Notebook,
  NotebookComment,
  NotebookInput,
  NotebookMention,
  NotebookReport,
  NotebookReportInput,
  NotebookShare,
  NotebookShareCreated,
  NotebookSummary,
  NotebookTemplateInfo,
  NotebookTime,
  NotebookVersion,
  NotebookVersionSummary,
  ShareExpiry,
} from '@shared/notebooks';
import { isFixedTime, isStaticCellType } from '@shared/notebooks';
import type { TemplateVariable, VariableValues } from '@shared/dashboards';
import { ApiError, http, navigationSignal } from '../../lib/api';

export type ListView = 'all' | 'mine' | 'favorites' | 'recent' | 'templates';

export interface ListQuery {
  view: ListView;
  q?: string;
  tag?: string;
  serviceId?: string;
  incidentId?: string;
  alertId?: number;
}

export interface Person {
  id: string;
  name: string;
  email: string;
}

export interface SnapshotResult {
  notebook: Notebook;
  taken: string[];
  skipped: Array<{ cellId: string; reason: string }>;
}

export interface ReportDelivery {
  url: string;
  emailed: number;
  channels: Array<{ channelId: string; name: string; ok: boolean; error?: string }>;
  error: string | null;
}

/** The notebook content a save sends (the description travels with it). */
export type NotebookDoc = NotebookInput & { description: string };

export const nbKeys = {
  all: ['notebooks'] as const,
  list: (q: ListQuery) => ['notebooks', 'list', q] as const,
  tags: ['notebooks', 'tags'] as const,
  templates: ['notebooks', 'templates'] as const,
  people: ['notebooks', 'people'] as const,
  mentions: ['notebooks', 'mentions'] as const,
  one: (id: string) => ['notebooks', 'one', id] as const,
  versions: (id: string) => ['notebooks', 'versions', id] as const,
  version: (id: string, v: number) => ['notebooks', 'version', id, v] as const,
  comments: (id: string) => ['notebooks', 'comments', id] as const,
  shares: (id: string) => ['notebooks', 'shares', id] as const,
  report: (id: string) => ['notebooks', 'report', id] as const,
};

/** A failed save or snapshot because someone else saved first; carries their version. */
export class NotebookConflict extends Error {
  constructor(
    message: string,
    readonly latest: Notebook,
  ) {
    super(message);
  }
}

/** Requests whose error bodies matter (409 with the newer notebook, 400 with skipped cells). */
async function rawJson<T>(method: string, path: string, body: unknown): Promise<T> {
  let res: Response;
  const linked = navigationSignal(method, path);
  try {
    try {
      res = await fetch(`/api/v1${path}`, {
        method,
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: linked.signal,
      });
    } catch (err) {
      if (linked.signal?.aborted) throw err;
      throw new ApiError(0, 'Network error: could not reach Opsvorn');
    }
    const data = (await res.json().catch(() => null)) as (Record<string, unknown> & { error?: string; message?: string; notebook?: Notebook }) | null;
    if (res.status === 409 && data?.notebook) throw new NotebookConflict(data.error ?? 'Someone else changed this notebook', data.notebook);
    if (!res.ok) throw new ApiError(res.status, data?.error ?? data?.message ?? res.statusText);
    return data as T;
  } finally { linked.cleanup(); }
}

export const notebooksApi = {
  list: (q: ListQuery) => http.get<NotebookSummary[]>('/notebooks', { ...q }),
  tags: () => http.get<Array<{ tag: string; count: number }>>('/notebooks/tags'),
  templates: () => http.get<NotebookTemplateInfo[]>('/notebooks/templates'),
  people: () => http.get<Person[]>('/notebooks/people'),
  mentions: () => http.get<NotebookMention[]>('/notebooks/mentions', { limit: 20 }),
  get: (id: string) => http.get<Notebook>(`/notebooks/${id}`),
  create: (body: Partial<NotebookDoc> & { title: string }) => http.post<Notebook>('/notebooks', { tags: [], time: { preset: '1h' }, variables: [], cells: [], ...body }),
  importJson: (body: unknown) => http.post<Notebook>('/notebooks/import', body),
  fromTemplate: (body: { template: string; title?: string; serviceId?: string; incident?: string }) => http.post<Notebook>('/notebooks/from-template', body),
  save: (id: string, doc: NotebookDoc, updatedAt: string, sessionId: string) => rawJson<Notebook>('PUT', `/notebooks/${id}`, { ...doc, updatedAt, sessionId }),
  links: (id: string, body: { serviceId?: string | null; incident?: string | null; alertId?: number | null }) => http.patch<Notebook>(`/notebooks/${id}/links`, body),
  remove: (id: string) => http.del(`/notebooks/${id}`),
  clone: (id: string) => http.post<Notebook>(`/notebooks/${id}/clone`, {}),
  saveAsTemplate: (id: string, body: { title?: string; description: string }) => http.post<Notebook>(`/notebooks/${id}/template`, body),
  favorite: (id: string, favorite: boolean) => http.put<{ favorite: boolean }>(`/notebooks/${id}/favorite`, { favorite }),
  versions: (id: string) => http.get<NotebookVersionSummary[]>(`/notebooks/${id}/versions`),
  version: (id: string, v: number) => http.get<NotebookVersion>(`/notebooks/${id}/versions/${v}`),
  restore: (id: string, v: number) => http.post<Notebook>(`/notebooks/${id}/versions/${v}/restore`, {}),
  snapshot: (id: string, body: { cellIds?: string[] | null; values?: VariableValues; updatedAt?: string; sessionId?: string }) =>
    rawJson<SnapshotResult>('POST', `/notebooks/${id}/snapshot`, body),
  comments: (id: string) => http.get<NotebookComment[]>(`/notebooks/${id}/comments`),
  addComment: (id: string, body: { cellId?: string | null; parentId?: string | null; body: string; mentions: string[] }) => http.post<NotebookComment>(`/notebooks/${id}/comments`, body),
  updateComment: (id: string, cid: string, body: { body?: string; resolved?: boolean }) => http.patch<NotebookComment>(`/notebooks/${id}/comments/${cid}`, body),
  deleteComment: (id: string, cid: string) => http.del(`/notebooks/${id}/comments/${cid}`),
  shares: (id: string) => http.get<NotebookShare[]>(`/notebooks/${id}/shares`),
  share: (id: string, body: { expiresIn: ShareExpiry; frozen: boolean; values?: VariableValues }) => http.post<NotebookShareCreated>(`/notebooks/${id}/shares`, body),
  revokeShare: (id: string, sid: string) => http.del(`/notebooks/${id}/shares/${sid}`),
  report: (id: string) => http.get<{ report: NotebookReport | null }>(`/notebooks/${id}/report`),
  saveReport: (id: string, body: NotebookReportInput) => http.put<{ report: NotebookReport }>(`/notebooks/${id}/report`, body),
  deleteReport: (id: string) => http.del(`/notebooks/${id}/report`),
  sendReport: (id: string) => http.post<ReportDelivery>(`/notebooks/${id}/report/send`, {}),
};

/** Where the browser downloads an export (an attachment response). */
export function exportUrl(id: string, format: 'json' | 'markdown', values?: VariableValues): string {
  const p = new URLSearchParams({ format });
  if (format === 'markdown' && values && Object.keys(values).length) p.set('values', JSON.stringify(values));
  return `/api/v1/notebooks/${id}/export?${p}`;
}

export const useNotebookList = (q: ListQuery) => useQuery({ queryKey: nbKeys.list(q), queryFn: () => notebooksApi.list(q), placeholderData: keepPreviousData });
export const useNotebookTags = () => useQuery({ queryKey: nbKeys.tags, queryFn: notebooksApi.tags, staleTime: 60_000 });
export const useNotebookTemplates = () => useQuery({ queryKey: nbKeys.templates, queryFn: notebooksApi.templates, staleTime: 60_000 });
export const usePeople = () => useQuery({ queryKey: nbKeys.people, queryFn: notebooksApi.people, staleTime: 5 * 60_000 });
export const useMentions = () => useQuery({ queryKey: nbKeys.mentions, queryFn: notebooksApi.mentions, staleTime: 30_000 });
export const useNotebook = (id: string) => useQuery({ queryKey: nbKeys.one(id), queryFn: () => notebooksApi.get(id), refetchOnWindowFocus: false });
export const useComments = (id: string) => useQuery({ queryKey: nbKeys.comments(id), queryFn: () => notebooksApi.comments(id) });

/** Rendered width buckets: resizing by a few pixels does not refetch. */
const widthBucket = (w: number) => Math.min(4000, Math.max(120, Math.ceil(w / 160) * 160));

/**
 * Live data for a cell: the server runs its query over the cell's window. Snapshot and static
 * cells are not fetched. Relative ranges refresh every minute.
 */
export function useCellRender(
  cell: Cell,
  ctx: { time: NotebookTime; variables: TemplateVariable[]; values: VariableValues; width: number; paused?: boolean },
) {
  const { snapshot: _snapshot, ...live } = cell;
  const time = cell.time ?? ctx.time;
  const enabled = !cell.snapshot && !isStaticCellType(cell.type) && ctx.width > 0;
  const width = widthBucket(ctx.width);
  return useQuery({
    queryKey: ['notebook-render', live, ctx.time, ctx.variables, ctx.values, width],
    queryFn: ({ signal }) => http.post<CellRenderResponse>('/notebooks/render', { cell: live, time: ctx.time, variables: ctx.variables, values: ctx.values, width }, signal),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 20_000,
    refetchInterval: !enabled || isFixedTime(time) || ctx.paused ? false : 60_000,
    retry: (n, err) => n < 1 && !(err instanceof ApiError && err.status < 500),
  });
}
