import type {
  Alert,
  AlertDetail,
  AlertListItem,
  AlertStats,
  ApiKey,
  AuditEntry,
  AuthStatus,
  AuthUser,
  Channel,
  CheckResult,
  ContactMethod,
  EscalationPolicy,
  ImportResult,
  Incident,
  IncidentImpact,
  IncidentStatus,
  IntegrationKey,
  IntegrationType,
  Location,
  MaintenanceStrategy,
  MaintenanceWindow,
  Monitor,
  MonitorDetail,
  MonitorEvent,
  MonitorListItem,
  MonitorType,
  NotificationRule,
  OnCallEntry,
  Overview,
  OverrideType,
  ProviderInfo,
  PublicStatusPage,
  PublicUser,
  Role,
  Schedule,
  ScheduleDetail,
  ScheduleLayer,
  ServiceDetail,
  ServiceListItem,
  Service,
  Settings,
  Severity,
  ShiftsResponse,
  Slo,
  SloDetail,
  StatusComponent,
  StatusPage,
  StatusPageDetail,
  SystemInfo,
  TestOutcome,
  Timeseries,
} from './types';
import { readRequest } from '@shared/db-reads';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : 'Something went wrong';
}

type QueryValue = string | number | boolean | null | undefined;
export type Query = Record<string, QueryValue>;

let unauthorizedHandler: (() => void) | null = null;
let navigation = new AbortController();

/** Navigation and closing the tab stop old reads, never pending writes. */
export function abortReadRequests(): void {
  navigation.abort();
  navigation = new AbortController();
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', abortReadRequests);

export function navigationSignal(method: string, path: string, explicit?: AbortSignal): { signal?: AbortSignal; cleanup(): void } {
  if (!readRequest(method, path)) return { signal: explicit, cleanup: () => undefined };
  const current = navigation.signal;
  if (!explicit || explicit === current) return { signal: current, cleanup: () => undefined };
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (explicit.aborted || current.aborted) controller.abort();
  else {
    current.addEventListener('abort', abort, { once: true });
    explicit.addEventListener('abort', abort, { once: true });
  }
  return { signal: controller.signal, cleanup: () => { current.removeEventListener('abort', abort); explicit.removeEventListener('abort', abort); } };
}

/** Registers a callback for 401 responses (session expired / logged out). */
export function onUnauthorized(fn: () => void) {
  unauthorizedHandler = fn;
}

function buildUrl(path: string, query?: Query): string {
  let url = `/api/v1${path}`;
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    const s = qs.toString();
    if (s) url += `?${s}`;
  }
  return url;
}

/** A malformed id in a link, which to a person is the same as something that no longer exists. */
const BAD_ID = /^(?:\w+: )?(Invalid (?:[\w-]+ )*(?:id|hash|signature)\b.*)$/;

/** Calls the REST API under /api/v1 and throws ApiError on failure. */
export async function request<T>(method: string, path: string, body?: unknown, query?: Query, explicit?: AbortSignal): Promise<T> {
  const { signal, cleanup } = navigationSignal(method, path, explicit);
  try {
    let res: Response;
    try {
      res = await fetch(buildUrl(path, query), {
        method,
        credentials: 'same-origin',
        headers: body !== undefined ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ApiError(0, 'Network error: could not reach Opsvorn');
    }
    if (!res.ok) {
      let message = `Request failed (${res.status})`;
      try {
        const data = (await res.json()) as { error?: string; message?: string };
        message = data.error ?? data.message ?? message;
      } catch {
        /* non-JSON error body */
      }
      if (res.status === 401 && !path.startsWith('/auth/')) unauthorizedHandler?.();
      const badId = method === 'GET' && res.status === 400 ? BAD_ID.exec(message)?.[1] : undefined;
      if (badId) throw new ApiError(404, badId === 'Invalid id' ? 'Not found' : badId);
      throw new ApiError(res.status, message);
    }
    if (res.status === 204) return undefined as T;
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('application/json')) return (await res.json()) as T;
    return (await res.text()) as unknown as T;
  } finally { cleanup(); }
}

const get = <T>(path: string, query?: Query, signal?: AbortSignal) => request<T>('GET', path, undefined, query, signal);
const post = <T>(path: string, body?: unknown, signal?: AbortSignal) => request<T>('POST', path, body, undefined, signal);
const put = <T>(path: string, body?: unknown) => request<T>('PUT', path, body);
const patch = <T>(path: string, body?: unknown) => request<T>('PATCH', path, body);
const del = <T = { ok: boolean }>(path: string) => request<T>('DELETE', path);

/** Request helpers for API clients that live next to their pages (e.g. the telemetry areas). */
export const http = { get, post, put, patch, del };

export type MonitorInput = Partial<
  Pick<
    Monitor,
    | 'name'
    | 'description'
    | 'enabled'
    | 'intervalSeconds'
    | 'timeoutMs'
    | 'config'
    | 'locations'
    | 'failureThreshold'
    | 'recoveryThreshold'
    | 'minFailingLocations'
    | 'retryIntervalSeconds'
    | 'degradedThresholdMs'
    | 'serviceId'
    | 'severity'
    | 'channelIds'
    | 'renotifyMinutes'
    | 'dependsOn'
    | 'tags'
    | 'runbookUrl'
    | 'autoResolve'
  >
> & { type?: MonitorType };

export interface LayerInput extends Omit<ScheduleLayer, 'id'> {
  id?: string;
}

export interface MaintenanceInput {
  title: string;
  description?: string;
  monitorIds: string[];
  strategy: MaintenanceStrategy;
  startsAt?: string | null;
  endsAt?: string | null;
  cron?: string | null;
  durationMinutes?: number | null;
  timezone: string;
  active: boolean;
}

export interface SloInput {
  name: string;
  description?: string;
  monitorIds: string[];
  target: number;
  windowDays: number;
  serviceId?: string | null;
  burnAlert: boolean;
}

export interface StatusPageInput {
  slug: string;
  title: string;
  description?: string;
  published: boolean;
  components: Array<Omit<StatusComponent, 'id'> & { id?: string }>;
  footer?: string;
}

export const api = {
  // auth
  status: () => get<AuthStatus>('/auth/status'),
  login: (email: string, password: string) => post<{ user: PublicUser }>('/auth/login', { email, password }),
  setup: (body: { name: string; email: string; password: string; orgName?: string; timezone?: string }) => post<{ user: PublicUser }>('/auth/setup', body),
  logout: () => post<{ ok: boolean }>('/auth/logout'),
  me: () => get<AuthUser>('/auth/me'),
  updateMe: (body: { name?: string; timezone?: string; currentPassword?: string; newPassword?: string }) => patch<{ user: PublicUser }>('/auth/me', body),

  // users
  users: () => get<PublicUser[]>('/users'),
  createUser: (body: { email: string; name: string; role: Role; timezone?: string; password?: string }) =>
    post<{ user: PublicUser; temporaryPassword: string | null }>('/users', body),
  updateUser: (id: string, body: { name?: string; role?: Role; timezone?: string; password?: string }) => patch<PublicUser>(`/users/${id}`, body),
  deleteUser: (id: string) => del(`/users/${id}`),
  contactMethods: (userId: string) => get<ContactMethod[]>(`/users/${userId}/contact-methods`),
  createContactMethod: (userId: string, body: { name: string; type: string; config: Record<string, unknown>; enabled?: boolean; statusUpdates?: boolean }) =>
    post<ContactMethod>(`/users/${userId}/contact-methods`, body),
  updateContactMethod: (id: string, body: { name?: string; config?: Record<string, unknown>; enabled?: boolean; statusUpdates?: boolean }) =>
    patch<ContactMethod>(`/contact-methods/${id}`, body),
  deleteContactMethod: (id: string) => del(`/contact-methods/${id}`),
  testContactMethod: (id: string) => post<{ ok: boolean; error?: string }>(`/contact-methods/${id}/test`),
  notificationRules: (userId: string) => get<NotificationRule[]>(`/users/${userId}/notification-rules`),
  createNotificationRule: (userId: string, body: { contactMethodId: string; delayMinutes: number }) =>
    post<NotificationRule>(`/users/${userId}/notification-rules`, body),
  deleteNotificationRule: (id: string) => del(`/notification-rules/${id}`),
  apiKeys: () => get<ApiKey[]>('/api-keys'),
  createApiKey: (body: { name: string; role: Role }) => post<{ apiKey: ApiKey; token: string }>('/api-keys', body),
  deleteApiKey: (id: string) => del(`/api-keys/${id}`),

  // monitors
  monitors: () => get<MonitorListItem[]>('/monitors'),
  monitor: (id: string) => get<MonitorDetail>(`/monitors/${id}`),
  createMonitor: (body: MonitorInput) => post<Monitor>('/monitors', body),
  updateMonitor: (id: string, body: MonitorInput) => patch<Monitor>(`/monitors/${id}`, body),
  deleteMonitor: (id: string) => del(`/monitors/${id}`),
  pauseMonitor: (id: string) => post<Monitor>(`/monitors/${id}/pause`),
  resumeMonitor: (id: string) => post<Monitor>(`/monitors/${id}/resume`),
  runMonitor: (id: string) => post<{ dispatched: number | boolean }>(`/monitors/${id}/run`),
  rotateMonitorToken: (id: string) => post<Monitor>(`/monitors/${id}/rotate-token`),
  testMonitor: (body: { type: MonitorType; config: Record<string, unknown>; timeoutMs?: number; monitorId?: string; locationId?: string | null }) =>
    post<TestOutcome>('/monitors/test', body),
  bulkMonitors: (ids: string[], action: 'pause' | 'resume' | 'delete' | 'run') => post<{ affected: number }>('/monitors/bulk', { ids, action }),
  exportMonitors: (ids?: string[]) => get<string>('/monitors/export', { ids: ids?.length ? ids.join(',') : undefined }),
  importMonitors: (yaml: string, dryRun: boolean) => post<ImportResult>('/monitors/import', { yaml, dryRun }),
  monitorResults: (id: string, q: { limit?: number; before?: string; location?: string; status?: string } = {}) =>
    get<CheckResult[]>(`/monitors/${id}/results`, q),
  monitorEvents: (id: string, limit = 50) => get<MonitorEvent[]>(`/monitors/${id}/events`, { limit }),
  monitorTimeseries: (id: string, range: string) => get<Timeseries>(`/monitors/${id}/timeseries`, { range }),

  // alerts
  alerts: (q: { status?: string; serviceId?: string; monitorId?: string; severity?: string; q?: string; limit?: number; offset?: number }) =>
    get<{ items: AlertListItem[]; total: number }>('/alerts', q),
  alertStats: (days = 30) => get<AlertStats>('/alerts/stats', { days }),
  alert: (id: number | string) => get<AlertDetail>(`/alerts/${id}`),
  createAlert: (body: { serviceId: string; summary: string; details?: string; severity?: Severity; dedupKey?: string }) =>
    post<Alert & { created: boolean }>('/alerts', body),
  ackAlert: (id: number) => post<Alert>(`/alerts/${id}/ack`),
  resolveAlert: (id: number) => post<Alert>(`/alerts/${id}/resolve`),
  escalateAlert: (id: number) => post<Alert>(`/alerts/${id}/escalate`),
  snoozeAlert: (id: number, minutes: number) => post<Alert & { snoozedUntil: string | null }>(`/alerts/${id}/snooze`, { minutes }),
  unsnoozeAlert: (id: number) => post<Alert & { snoozedUntil: string | null }>(`/alerts/${id}/unsnooze`),
  noteAlert: (id: number, message: string) => post<{ ok: boolean }>(`/alerts/${id}/note`, { message }),
  bulkAlerts: (ids: number[], action: 'ack' | 'resolve') => post<{ changed: number }>('/alerts/bulk', { ids, action }),

  // services
  services: () => get<ServiceListItem[]>('/services'),
  service: (id: string) => get<ServiceDetail>(`/services/${id}`),
  createService: (body: { name: string; description?: string; escalationPolicyId?: string | null }) => post<Service>('/services', body),
  updateService: (id: string, body: { name?: string; description?: string; escalationPolicyId?: string | null }) => patch<Service>(`/services/${id}`, body),
  deleteService: (id: string) => del(`/services/${id}`),
  createIntegrationKey: (serviceId: string, body: { name: string; type: IntegrationType }) =>
    post<IntegrationKey>(`/services/${serviceId}/integration-keys`, body),
  deleteIntegrationKey: (id: string) => del(`/integration-keys/${id}`),
  serviceMaintenance: (id: string, minutes: number | null) => post<Service>(`/services/${id}/maintenance`, { minutes }),

  // escalation policies
  policies: () => get<EscalationPolicy[]>('/escalation-policies'),
  policy: (id: string) => get<EscalationPolicy>(`/escalation-policies/${id}`),
  createPolicy: (body: PolicyInput) => post<EscalationPolicy>('/escalation-policies', body),
  updatePolicy: (id: string, body: PolicyInput) => put<EscalationPolicy>(`/escalation-policies/${id}`, body),
  deletePolicy: (id: string) => del(`/escalation-policies/${id}`),

  // schedules
  schedules: () => get<Schedule[]>('/schedules'),
  oncall: () => get<OnCallEntry[]>('/oncall'),
  schedule: (id: string) => get<ScheduleDetail>(`/schedules/${id}`),
  createSchedule: (body: { name: string; description?: string; timezone: string; layers?: LayerInput[] }) => post<Schedule>('/schedules', body),
  updateSchedule: (id: string, body: { name?: string; description?: string; timezone?: string; layers?: LayerInput[] }) =>
    patch<Schedule>(`/schedules/${id}`, body),
  deleteSchedule: (id: string) => del(`/schedules/${id}`),
  shifts: (id: string, from: string, to: string) => get<ShiftsResponse>(`/schedules/${id}/shifts`, { from, to }),
  createOverride: (
    id: string,
    body: { type: OverrideType; userId: string; replacesUserId?: string | null; startAt: string; endAt: string; note?: string },
  ) => post<unknown>(`/schedules/${id}/overrides`, body),
  deleteOverride: (id: string) => del(`/overrides/${id}`),
  icalUrl: (id: string, onlyMe: boolean) => post<{ url: string }>(`/schedules/${id}/ical-url`, { onlyMe }),

  // channels
  providers: () => get<ProviderInfo[]>('/providers'),
  channels: () => get<Channel[]>('/channels'),
  createChannel: (body: { name: string; type: string; config: Record<string, unknown>; enabled?: boolean }) => post<Channel>('/channels', body),
  updateChannel: (id: string, body: { name?: string; config?: Record<string, unknown>; enabled?: boolean }) => patch<Channel>(`/channels/${id}`, body),
  deleteChannel: (id: string) => del(`/channels/${id}`),
  testChannel: (id: string) => post<{ ok: boolean; error?: string }>(`/channels/${id}/test`),

  // maintenance
  maintenance: () => get<MaintenanceWindow[]>('/maintenance'),
  createMaintenance: (body: MaintenanceInput) => post<MaintenanceWindow>('/maintenance', body),
  updateMaintenance: (id: string, body: MaintenanceInput) => put<MaintenanceWindow>(`/maintenance/${id}`, body),
  endMaintenance: (id: string) => post<MaintenanceWindow>(`/maintenance/${id}/end`),
  deleteMaintenance: (id: string) => del(`/maintenance/${id}`),

  // SLOs
  slos: () => get<Slo[]>('/slos'),
  slo: (id: string) => get<SloDetail>(`/slos/${id}`),
  createSlo: (body: SloInput) => post<Slo>('/slos', body),
  updateSlo: (id: string, body: SloInput) => put<Slo>(`/slos/${id}`, body),
  deleteSlo: (id: string) => del(`/slos/${id}`),

  // status pages + incidents
  statusPages: () => get<StatusPage[]>('/status-pages'),
  statusPage: (id: string) => get<StatusPageDetail>(`/status-pages/${id}`),
  createStatusPage: (body: StatusPageInput) => post<StatusPage>('/status-pages', body),
  updateStatusPage: (id: string, body: StatusPageInput) => put<StatusPage>(`/status-pages/${id}`, body),
  deleteStatusPage: (id: string) => del(`/status-pages/${id}`),
  publicStatusPage: (slug: string) => get<PublicStatusPage>(`/public/status-pages/${encodeURIComponent(slug)}`),
  incidents: (q: { statusPageId?: string; status?: 'open' | 'resolved'; limit?: number } = {}) => get<Incident[]>('/incidents', q),
  createIncident: (body: {
    statusPageId?: string | null;
    title: string;
    status: IncidentStatus;
    impact: IncidentImpact;
    componentIds: string[];
    alertId?: number;
    message: string;
  }) => post<Incident>('/incidents', body),
  postIncidentUpdate: (id: string, body: { status: IncidentStatus; message: string }) => post<Incident>(`/incidents/${id}/updates`, body),
  updateIncident: (id: string, body: { title?: string; impact?: IncidentImpact; componentIds?: string[] }) => patch<Incident>(`/incidents/${id}`, body),
  deleteIncident: (id: string) => del(`/incidents/${id}`),

  // locations
  locations: () => get<Location[]>('/locations'),
  createLocation: (body: { id: string; name: string; region: string }) => post<{ location: Location; token: string }>('/locations', body),
  updateLocation: (id: string, body: { name?: string; region?: string }) => patch<Location>(`/locations/${id}`, body),
  rotateLocationToken: (id: string) => post<{ token: string }>(`/locations/${id}/rotate-token`),
  deleteLocation: (id: string) => del(`/locations/${id}`),

  // system
  overview: () => get<Overview>('/overview'),
  settings: () => get<Settings>('/settings'),
  saveSettings: (body: Partial<Pick<Settings, 'general' | 'smtp' | 'twilio'>>) => put<{ ok: boolean }>('/settings', body),
  testEmail: (to: string) => post<{ ok: boolean; error?: string }>('/settings/test-email', { to }),
  system: () => get<SystemInfo>('/system'),
  audit: (q: { limit?: number; before?: number; entityType?: string }) =>
    get<{ entries: AuditEntry[]; nextCursor: number | null }>('/audit', q),
};

export interface PolicyInput {
  name: string;
  description?: string;
  repeat: number;
  steps: Array<{ delayMinutes: number; targets: Array<{ type: 'user' | 'schedule' | 'channel'; id: string }> }>;
}
