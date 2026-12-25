// API client for status pages: admin settings, subscribers and delivery log, and the public page.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  ComponentAudience,
  DeliveryStatus,
  DomainStatus,
  ExternalSource,
  MaintenanceStatus,
  PublicHistoryPayload,
  PublicIncidentView,
  PublicMetricsPayload,
  PublicStatusPayload,
  StatusEventKind,
  StatusLocale,
  StatusPageAccess,
  StatusPageOptions,
  StatusPageSubscriptions,
  StatusPageTheme,
  SubscriberStatus,
  SubscriberType,
} from '@shared/statuspages';
import { ApiError, http } from '../../lib/api';
import type { Incident, IncidentImpact, MaintenanceStrategy } from '../../lib/types';

// ------------------------------------------------------------------ admin: pages

export interface AdminComponent {
  id: string;
  name: string;
  description?: string;
  monitorIds: string[];
  group?: string;
  audience?: ComponentAudience;
  external?: ExternalSource | null;
}

export interface DomainInfo {
  domain: string;
  status: DomainStatus;
  cname: { name: string; value: string };
  txt: { name: string; value: string };
  checkedAt: string | null;
  verifiedAt: string | null;
  error: string | null;
  /** When the TXT record of a verified domain was first found missing. */
  lostAt: string | null;
  /** When the domain stops answering unless the record comes back. */
  revokesAt: string | null;
}

export interface AdminPage {
  id: string;
  slug: string;
  title: string;
  description: string;
  published: boolean;
  components: AdminComponent[];
  footer: string;
  createdAt: string;
  updatedAt: string;
  access: StatusPageAccess;
  hasPassword: boolean;
  ipAllowlist: string[];
  customDomain: string | null;
  domainStatus: DomainStatus;
  theme: StatusPageTheme;
  locale: StatusLocale;
  strings: Record<string, string>;
  subscriptions: Partial<StatusPageSubscriptions>;
  options: Partial<StatusPageOptions>;
  /** Public address: the verified custom domain, else /status/:slug on Opsvorn's base URL. */
  url: string;
  path: string;
  domain: DomainInfo | null;
}

export interface AdminPageListItem extends AdminPage {
  openIncidents: number;
  subscribers: number;
}

export interface AdminPageDetail extends AdminPage {
  incidents: Incident[];
}

export interface ComponentInput {
  id?: string;
  name: string;
  description?: string;
  monitorIds: string[];
  group?: string;
  audience?: ComponentAudience;
  external?: ExternalSource | null;
}

export interface PageInput {
  slug: string;
  title: string;
  description?: string;
  published: boolean;
  components: ComponentInput[];
  footer?: string;
  access?: StatusPageAccess;
  accessPassword?: string;
  ipAllowlist?: string[];
  customDomain?: string | null;
  theme?: StatusPageTheme;
  locale?: StatusLocale;
  strings?: Record<string, string>;
  subscriptions?: Partial<StatusPageSubscriptions>;
  options?: Partial<StatusPageOptions>;
}

export interface AnalyticsDay {
  day: string;
  views: number;
  visitors: number;
  apiCalls: number;
  subscribes: number;
  unsubscribes: number;
}

export interface PageAnalytics {
  days: AnalyticsDay[];
  totals: Omit<AnalyticsDay, 'day'>;
  referrers: Array<{ host: string; views: number }>;
  activeSubscribers: number;
}

export interface ExternalPreview {
  url: string;
  name: string | null;
  indicator: string | null;
  description: string | null;
  components: Array<{ name: string; status: string }>;
}

// ------------------------------------------------------------------ admin: subscribers

export interface Subscriber {
  id: string;
  type: SubscriberType;
  target: string;
  componentIds: string[];
  status: SubscriberStatus;
  source: string;
  internal: boolean;
  locale: string | null;
  failureCount: number;
  lastError: string | null;
  lastNotifiedAt: string | null;
  confirmedAt: string | null;
  unsubscribedAt: string | null;
  createdAt: string;
}

export interface SubscriberList {
  subscribers: Subscriber[];
  total: number;
  counts: { byStatus: Partial<Record<SubscriberStatus, number>>; byType: Partial<Record<SubscriberType, number>> };
}

export interface SubscriberFilters {
  type?: SubscriberType | '';
  status?: SubscriberStatus | '';
  q?: string;
  limit?: number;
  offset?: number;
}

export interface NewSubscriber {
  type: SubscriberType;
  target: string;
  componentIds?: string[];
  internal?: boolean;
  locale?: string | null;
  skipConfirmation?: boolean;
}

export interface CreatedSubscriber extends Subscriber {
  secret: string | null;
  manageUrl: string;
}

export interface ImportResult {
  created: number;
  pending: number;
  skipped: number;
  errors: Array<{ line: number; target: string; error: string }>;
  dryRun?: boolean;
}

export interface Delivery {
  id: number;
  subscriberId: string | null;
  eventId: string | null;
  kind: 'event' | 'confirm' | 'test';
  eventKind: StatusEventKind | null;
  channel: SubscriberType;
  target: string;
  subject: string;
  status: DeliveryStatus;
  attempts: number;
  error: string | null;
  responseCode: number | null;
  createdAt: string;
  sentAt: string | null;
  nextAttemptAt: string | null;
}

export interface DeliveryList {
  deliveries: Delivery[];
  last7Days: { pending: number; sent: number; failed: number; skipped: number };
}

export interface StatusEvent {
  id: string;
  kind: StatusEventKind;
  title: string;
  message: string;
  status: string;
  impact: IncidentImpact;
  componentIds: string[];
  incidentId: string | null;
  maintenanceId: string | null;
  startsAt: string | null;
  endsAt: string | null;
  recipients: number;
  delivered: { sent: number; failed: number; skipped: number; pending: number };
  createdAt: string;
}

// ------------------------------------------------------------------ admin: maintenance announcements

export interface AnnouncementLink {
  title: string;
  description: string;
  componentIds: string[];
  notifySchedule: boolean;
  notifyBeforeMinutes: number | null;
  notifyStart: boolean;
  notifyEnd: boolean;
  notifyEveryOccurrence: boolean;
}

export interface PageMaintenance {
  window: {
    id: string;
    title: string;
    description: string;
    strategy: MaintenanceStrategy;
    active: boolean;
    monitorIds: string[];
    startsAt: string | null;
    endsAt: string | null;
    durationMinutes: number | null;
  };
  announced: boolean;
  link: AnnouncementLink | null;
  componentIds: string[];
  next: { status: MaintenanceStatus; startsAt: string | null; endsAt: string | null } | null;
}

export type AnnouncementInput = Partial<AnnouncementLink>;

// ------------------------------------------------------------------ public

/** What a gated page answers instead of its status. */
export interface AccessDenial {
  error: string;
  access: StatusPageAccess;
  title: string;
  slug: string;
}

export interface ManageView {
  type: SubscriberType;
  target: string;
  status: SubscriberStatus;
  componentIds: string[];
  locale: string | null;
  page: { slug: string; title: string; url: string };
  components: Array<{ id: string; name: string; group: string }>;
}

export type SubscribeResult =
  | { status: 'pending'; type: SubscriberType }
  | { status: 'active'; type: SubscriberType; token: string; secret: string | null; manageUrl: string };

/** An error from a public endpoint, with its JSON body (for example the access gate). */
export class PublicError extends ApiError {
  constructor(
    status: number,
    message: string,
    public body: Record<string, unknown> | null,
  ) {
    super(status, message);
  }
  get denial(): AccessDenial | null {
    const b = this.body;
    return (this.status === 401 || this.status === 403) && b && typeof b.access === 'string' ? (b as unknown as AccessDenial) : null;
  }
}

/**
 * Public endpoints do their own fetch: a 401 here means "this page is private", not "your session
 * expired", so it must not sign the app out the way lib/api does.
 */
async function pub<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, query?: Record<string, string | number | undefined>): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== '') qs.set(k, String(v));
  const q = qs.toString();
  const url = `/api/v1/public${path}${q ? `?${q}` : ''}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new PublicError(0, 'Network error: could not reach the server', null);
  }
  if (!res.ok) {
    let data: Record<string, unknown> | null = null;
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      /* not JSON */
    }
    const message = typeof data?.error === 'string' ? data.error : typeof data?.message === 'string' ? data.message : `Request failed (${res.status})`;
    throw new PublicError(res.status, message, data);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

export const spApi = {
  pages: () => http.get<AdminPageListItem[]>('/status-pages'),
  page: (id: string) => http.get<AdminPageDetail>(`/status-pages/${id}`),
  create: (body: PageInput) => http.post<AdminPage>('/status-pages', body),
  update: (id: string, body: PageInput) => http.put<AdminPage>(`/status-pages/${id}`, body),
  remove: (id: string) => http.del(`/status-pages/${id}`),
  verifyDomain: (id: string) => http.post<DomainInfo>(`/status-pages/${id}/domain/verify`),
  analytics: (id: string, days: number) => http.get<PageAnalytics>(`/status-pages/${id}/analytics`, { days }),
  externalPreview: (id: string, url: string) => http.get<ExternalPreview>(`/status-pages/${id}/external/preview`, { url }),

  subscribers: (id: string, f: SubscriberFilters) => http.get<SubscriberList>(`/status-pages/${id}/subscribers`, { ...f }),
  addSubscriber: (id: string, body: NewSubscriber) => http.post<CreatedSubscriber>(`/status-pages/${id}/subscribers`, body),
  updateSubscriber: (id: string, sid: string, body: { componentIds?: string[]; internal?: boolean; locale?: string | null; status?: 'active' | 'unsubscribed' }) =>
    http.patch<Subscriber>(`/status-pages/${id}/subscribers/${sid}`, body),
  removeSubscriber: (id: string, sid: string) => http.del(`/status-pages/${id}/subscribers/${sid}`),
  resendConfirmation: (id: string, sid: string) => http.post<{ ok: boolean }>(`/status-pages/${id}/subscribers/${sid}/resend`),
  testSubscribers: (id: string, subscriberIds?: string[]) => http.post<{ queued: number }>(`/status-pages/${id}/subscribers/test`, { subscriberIds }),
  importSubscribers: (id: string, body: { csv: string; skipConfirmation?: boolean; internal?: boolean; dryRun?: boolean }) =>
    http.post<ImportResult>(`/status-pages/${id}/subscribers/import`, body),
  exportUrl: (id: string) => `/api/v1/status-pages/${id}/subscribers/export.csv`,

  deliveries: (id: string, f: { status?: string; subscriber?: string; event?: string; limit?: number }) =>
    http.get<DeliveryList>(`/status-pages/${id}/deliveries`, { ...f }),
  retryDelivery: (id: string, did: number) => http.post<{ ok: boolean }>(`/status-pages/${id}/deliveries/${did}/retry`),
  events: (id: string, limit = 50) => http.get<StatusEvent[]>(`/status-pages/${id}/events`, { limit }),

  maintenance: (id: string) => http.get<PageMaintenance[]>(`/status-pages/${id}/maintenance`),
  announce: (id: string, mid: string, body: AnnouncementInput) => http.put<AnnouncementLink>(`/status-pages/${id}/maintenance/${mid}`, body),
  unannounce: (id: string, mid: string) => http.del(`/status-pages/${id}/maintenance/${mid}`),

  // public
  status: (slug: string, audience?: 'public') => pub<PublicStatusPayload>('GET', `/status-pages/${enc(slug)}`, undefined, { audience }),
  unlock: (slug: string, password: string) => pub<{ ok: boolean }>('POST', `/status-pages/${enc(slug)}/unlock`, { password }),
  history: (slug: string, page: number, audience?: 'public') => pub<PublicHistoryPayload>('GET', `/status-pages/${enc(slug)}/history`, undefined, { page, audience }),
  incident: (slug: string, id: string, audience?: 'public') => pub<PublicIncidentView>('GET', `/status-pages/${enc(slug)}/incidents/${enc(id)}`, undefined, { audience }),
  metrics: (slug: string, component: string, range: PublicMetricsPayload['range'], audience?: 'public') =>
    pub<PublicMetricsPayload>('GET', `/status-pages/${enc(slug)}/metrics`, undefined, { component, range, audience }),
  subscribe: (slug: string, body: { type: SubscriberType; target: string; componentIds: string[]; locale?: string | null }) =>
    pub<SubscribeResult>('POST', `/status-pages/${enc(slug)}/subscribe`, body),
  confirm: (token: string) => pub<ManageView>('POST', '/subscriptions/confirm', { token }),
  subscription: (token: string) => pub<ManageView>('GET', `/subscriptions/${enc(token)}`),
  saveSubscription: (token: string, body: { componentIds?: string[]; locale?: string | null }) => pub<ManageView>('PUT', `/subscriptions/${enc(token)}`, body),
  unsubscribe: (token: string) => pub<ManageView>('POST', `/subscriptions/${enc(token)}/unsubscribe`, {}),
  resubscribe: (token: string) => pub<ManageView>('POST', `/subscriptions/${enc(token)}/resubscribe`, {}),
  /** Counts a page view; fire and forget. */
  view: (slug: string) => {
    void fetch(`/api/v1/public/status-pages/${enc(slug)}/view`, {
      method: 'POST',
      keepalive: true,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ referrer: document.referrer || undefined }),
    }).catch(() => undefined);
  },
};

/** Query keys other areas already invalidate ('status-pages', 'status-page', 'public-status'). */
export const SP_INVALIDATE = ['status-pages', 'status-page', 'public-status', 'sp-subscribers', 'sp-deliveries', 'sp-events', 'sp-maintenance'];

export const useAdminStatusPages = () => useQuery({ queryKey: ['status-pages'], queryFn: spApi.pages });
export const useAdminStatusPage = (id: string | undefined) =>
  useQuery({ queryKey: ['status-page', id], queryFn: () => spApi.page(id!), enabled: Boolean(id) });
export const useSubscribers = (id: string, f: SubscriberFilters) =>
  useQuery({ queryKey: ['sp-subscribers', id, f], queryFn: () => spApi.subscribers(id, f), placeholderData: keepPreviousData });
export const useDeliveries = (id: string, f: { status?: string; subscriber?: string; event?: string; limit?: number }) =>
  useQuery({ queryKey: ['sp-deliveries', id, f], queryFn: () => spApi.deliveries(id, f), placeholderData: keepPreviousData, refetchInterval: 15_000 });
export const useStatusEvents = (id: string) => useQuery({ queryKey: ['sp-events', id], queryFn: () => spApi.events(id), refetchInterval: 30_000 });
export const usePageMaintenance = (id: string) => useQuery({ queryKey: ['sp-maintenance', id], queryFn: () => spApi.maintenance(id) });
export const usePageAnalytics = (id: string, days: number) =>
  useQuery({ queryKey: ['sp-analytics', id, days], queryFn: () => spApi.analytics(id, days), placeholderData: keepPreviousData, refetchInterval: 60_000 });
