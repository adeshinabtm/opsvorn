// Client for the audit explorer: filtered pages of events, facet counts and exports.
import { http, type Query } from '../../lib/api';

export interface AuditEvent {
  id: number;
  userId: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  meta: Record<string, unknown> | null;
  createdAt: string;
  ip: string | null;
  userAgent: string | null;
  /** 'session', 'api_key', 'scim' or null for the system. */
  via: string | null;
  userName: string | null;
  userEmail: string | null;
  /** Current name of the target when the event recorded none. */
  entityName?: string | null;
}

export interface AuditFacets {
  actions: Array<{ value: string; count: number }>;
  entityTypes: Array<{ value: string; count: number }>;
  actors: Array<{ id: string; name: string; email: string | null; count: number }>;
  via: Array<{ value: string; count: number }>;
}

export interface AuditFilters {
  actor?: string;
  action?: string[];
  entityType?: string[];
  entityId?: string;
  via?: string[];
  q?: string;
  from?: string;
  to?: string;
}

/** Query-string form of the filters (lists are comma-separated). */
export function auditQuery(f: AuditFilters): Query {
  return {
    actor: f.actor,
    action: f.action?.length ? f.action.join(',') : undefined,
    entityType: f.entityType?.length ? f.entityType.join(',') : undefined,
    entityId: f.entityId,
    via: f.via?.length ? f.via.join(',') : undefined,
    q: f.q,
    from: f.from,
    to: f.to,
  };
}

export const auditApi = {
  events: (f: AuditFilters, page: { before?: number | null; limit?: number }) =>
    http.get<{ entries: AuditEvent[]; nextCursor: number | null }>('/audit', { ...auditQuery(f), before: page.before ?? undefined, limit: page.limit }),
  facets: (range: { from?: string; to?: string }) => http.get<AuditFacets>('/audit/facets', range),
};

/** Download URL for the current filters (the browser handles the attachment). */
export function auditExportUrl(f: AuditFilters, format: 'csv' | 'json'): string {
  const qs = new URLSearchParams();
  const params: Record<string, string | number | null | undefined> = { ...auditQuery(f), format };
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  return `/api/v1/audit/export?${qs.toString()}`;
}
