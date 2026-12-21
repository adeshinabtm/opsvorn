import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ImportedSetup, OncallPreview, OncallSetup, OncallSource } from '@shared/oncall-import';
import { request, type Query } from '../../lib/api';
import type { ScheduleDetail, ScheduleLayer, ScheduleOverride, Shift } from '../../lib/types';

// Types for the on-call API (apps/server/src/api/oncall.ts and the on-call parts of api/schedules.ts).
// They live here rather than in lib/types.ts because the on-call area owns them.

export interface Person {
  id: string;
  name: string;
}

export type OnCallLayer = ScheduleLayer & { shadow?: boolean };
/** A layer as sent to the server: new layers have no id yet. */
export type OcLayerInput = Omit<OnCallLayer, 'id'> & { id?: string };

/** The on-call settings every schedule row carries. */
export interface ScheduleSettings {
  ownerIds: string[];
  team: string | null;
  channelIds: string[];
  handoffReports: boolean;
  coverageAlerts: boolean;
  holidayCalendar: string | null;
  slackUserGroupId: string | null;
}

export type OnCallSchedule = Omit<ScheduleDetail, 'layers' | 'overrides'> &
  ScheduleSettings & {
    layers: OnCallLayer[];
    shadows: Person[];
    owners: Person[];
    overrides: Array<ScheduleOverride & { source: OverrideSource; swapId: string | null; createdBy: string | null; createdByName: string | null }>;
  };

export type OnCallScheduleSummary = Omit<OnCallSchedule, 'overrides' | 'participants'> & { gaps7d: number };

export type OverrideSource = 'manual' | 'drag' | 'cover' | 'swap' | 'time_off' | string;

export interface Gap {
  start: string;
  end: string;
}

export interface TimelineOverride {
  id: string;
  type: 'replace' | 'add' | 'remove';
  userId: string;
  userName: string | null;
  replacesUserId: string | null;
  replacesUserName: string | null;
  start: string;
  end: string;
  note: string;
  source: OverrideSource;
  swapId: string | null;
}

export interface Holiday {
  id?: string | null;
  date: string;
  name: string;
  calendar: string;
  custom?: boolean;
}

export interface TimelineTimeOff {
  id: string;
  userId: string;
  name: string;
  start: string;
  end: string;
  note: string;
}

export interface OnCallShifts {
  from: string;
  to: string;
  timezone: string;
  layers: Array<{ layerId: string; name: string; shadow?: boolean; shifts: Shift[] }>;
  final: Shift[];
  shadow: Shift[];
  gaps: Gap[];
  overrides: TimelineOverride[];
  swaps: SwapView[];
  holidays: Holiday[];
  timeOff: TimelineTimeOff[];
}

export type SwapKind = 'cover' | 'swap' | 'offer';
export type SwapStatus = 'requested' | 'accepted' | 'declined' | 'expired' | 'cancelled';

export interface SwapView {
  id: string;
  scheduleId: string;
  kind: SwapKind;
  status: SwapStatus;
  requesterId: string;
  startAt: string;
  endAt: string;
  counterStartAt: string | null;
  counterEndAt: string | null;
  targetUserId: string | null;
  candidateIds: string[];
  declinedBy: string[];
  acceptedBy: string | null;
  overrideIds: string[];
  note: string;
  expiresAt: string;
  respondedAt: string | null;
  createdAt: string;
  updatedAt: string;
  scheduleName: string | null;
  timezone: string;
  requesterName: string | null;
  targetName: string | null;
  acceptedByName: string | null;
  candidates: Array<{ id: string; name: string; declined: boolean }>;
}

export interface SwapInput {
  scheduleId: string;
  kind: SwapKind;
  startAt: string;
  endAt: string;
  counterStartAt?: string;
  counterEndAt?: string;
  targetUserId?: string;
  candidateIds?: string[];
  note?: string;
  expiresAt?: string;
  requesterId?: string;
}

export interface Candidate {
  id: string;
  name: string;
  loadHours: number;
  onTimeOff: boolean;
  busy: boolean;
  available: boolean;
}

export interface HandoffStats {
  alerts: number;
  pages: number;
  nightPages: number;
  acknowledged: number;
  resolved: number;
  stillOpen: number;
  incidents: number;
  mttaSeconds: number | null;
}

export interface HandoffSummary {
  id: string;
  scheduleId: string;
  scheduleName: string;
  timezone: string;
  boundaryAt: string;
  shiftStart: string;
  status: 'draft' | 'delivered';
  outgoing: Person[];
  incoming: Person[];
  notes: string;
  notesBy: string | null;
  stats: HandoffStats | null;
  deliveredAt: string | null;
  readAt: string | null;
  readBy: string | null;
  direction?: 'incoming' | 'outgoing';
}

export interface HandoffAlert {
  id: number;
  summary: string;
  severity: string;
  status: string;
  serviceId: string;
  service: string;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  paged: boolean;
  night: boolean;
}

export interface HandoffReport {
  preview?: boolean;
  window: { start: string; end: string };
  schedule: { id: string; name: string; timezone: string };
  outgoing: Person[];
  incoming: Person[];
  incomingUntil: string | null;
  stats: HandoffStats;
  alerts: HandoffAlert[];
  open: Array<Pick<HandoffAlert, 'id' | 'summary' | 'severity' | 'status' | 'service' | 'createdAt'>>;
  incidents: Array<{ id: string; key: string; title: string; severity: string; state: string; createdAt: string; resolvedAt: string | null; commander: string | null }>;
  upcoming: {
    gaps: Gap[];
    swaps: Array<{ id: string; kind: string; status: string; requester: string | null; acceptedBy: string | null; startAt: string; endAt: string }>;
  };
  notes: string;
  notesBy: string | null;
}

export type HandoffDetail = HandoffSummary & { report: HandoffReport; liveStatus: Record<string, string> };

export interface MyShift {
  scheduleId: string;
  scheduleName: string;
  timezone: string;
  start: string;
  end: string;
}

export interface MyOnCall {
  now: string;
  user: { id: string; name: string; timezone: string };
  status: 'on_call' | 'shadow' | 'off';
  current: Array<
    MyShift & { endsAtHorizon: boolean; via: 'override' | 'rotation'; layerName: string | null; overrideSource: OverrideSource | null; replacing: string | null }
  >;
  shadowing: MyShift[];
  upcoming: Array<MyShift & { shadow: boolean }>;
  nextShift: (MyShift & { shadow: boolean }) | null;
  schedules: Array<{ id: string; name: string; timezone: string; onCall: Person[]; participant: boolean; shadow: boolean }>;
  escalation: Array<{
    policyId: string;
    policyName: string;
    repeat: number;
    services: Person[];
    steps: Array<{
      position: number;
      delayMinutes: number;
      targets: Array<{ type: 'schedule' | 'user' | 'channel'; id: string; name: string; people: Array<Person & { me: boolean }> }>;
    }>;
  }>;
  alerts: Array<{
    id: number;
    summary: string;
    severity: string;
    status: string;
    serviceId: string;
    service: string;
    createdAt: string;
    acknowledgedBy: string | null;
    pagedMe: boolean;
  }>;
  incidents: Array<{ id: string; key: string; title: string; severity: string; state: string; role: 'commander' | 'responder' | 'service'; createdAt: string; commander: string | null }>;
  pages: Array<{ alertId: number; summary: string; severity: string; status: string; service: string | null; sentAt: string | null; shadow: boolean; night: boolean }>;
  stats: { hours30d: number; pages30d: number; nightPages30d: number; mttaSeconds: number | null };
  swaps: { inbox: SwapView[]; outbox: SwapView[]; recent: SwapView[] };
  handoffs: {
    items: HandoffSummary[];
    unread: number;
    drafts: Array<{ scheduleId: string; scheduleName: string; boundaryAt: string; notes: string; handoffId: string | null }>;
  };
  timeOff: Array<{ id: string; startAt: string; endAt: string; note: string; appliedAt: string | null }>;
  warnings: Array<{ kind: string; level: 'info' | 'warning' | 'critical'; text: string; url: string | null }>;
  devices: { push: number; contactMethods: number };
  takeable: Array<{ scheduleId: string; scheduleName: string; timezone: string; userId: string; userName: string | null; start: string; end: string }>;
}

export interface BurdenRow {
  userId: string;
  name: string;
  email: string;
  timezone: string;
  /** null for pages that did not come through a schedule (direct pages). */
  scheduleId: string | null;
  scheduleName: string;
  hours: number;
  business: number;
  offHours: number;
  weekend: number;
  holiday: number;
  night: number;
  shifts: number;
  pages: number;
  nightPages: number;
  offHoursPages: number;
  acknowledged: number;
  mttaSeconds: number | null;
  score: number;
}

export interface BurdenReport {
  from: string;
  to: string;
  weights: { offHour: number; weekendHour: number; page: number; nightPage: number };
  rows: BurdenRow[];
  users: Array<Omit<BurdenRow, 'scheduleId' | 'scheduleName'> & { scheduleIds: string[]; share: number }>;
  schedules: Array<{
    id: string;
    name: string;
    timezone: string;
    participants: number;
    hours: number;
    offHours: number;
    pages: number;
    nightPages: number;
    gapHours: number;
    fairness: number | null;
    fairnessHours: number | null;
  }>;
  fairness: number | null;
  totals: { hours: number; offHours: number; pages: number; nightPages: number; mttaSeconds: number | null };
  byDay: Array<{ date: string; pages: number; nightPages: number }>;
}

export interface BurdenQuery {
  from: string;
  to: string;
  scheduleIds?: string;
  userIds?: string;
  tz?: string;
}

export interface CoverageView {
  from: string;
  days: number;
  schedules: Array<{
    id: string;
    name: string;
    timezone: string;
    coverageAlerts: boolean;
    gaps: Array<{ start: string; end: string; hours: number; notifiedAt: string | null }>;
  }>;
  total: number;
}

export type TemplateId = 'weekly' | 'daily' | 'business-hours' | 'follow-the-sun' | 'day-night' | 'shadow';

export interface TemplateInfo {
  id: TemplateId;
  name: string;
  description: string;
  inputs: Array<'participants' | 'secondary' | 'regions'>;
  labels: { participants?: string; secondary?: string };
  /** Set when the template fixes the zone (follow the sun runs in UTC). */
  timezone?: string;
}

export interface TemplateParams {
  timezone: string;
  participants: string[];
  secondary?: string[];
  regions?: Array<{ name: string; participants: string[] }>;
  handoffTime?: string;
  handoffDay?: number;
  startAt?: string;
}

export interface TemplatePreview {
  timezone: string;
  layers: OnCallLayer[];
  from: string;
  to: string;
  gaps: Gap[];
  hours: Record<string, number>;
  coveragePct: number;
}

export interface CalendarInfo {
  id: string;
  name: string;
  builtin: boolean;
}

export interface TimeOff {
  id: string;
  userId: string;
  userName: string | null;
  startAt: string;
  endAt: string;
  note: string;
  createdBy: string | null;
  appliedAt: string | null;
  createdAt: string;
}

export interface Proposal {
  scheduleId: string;
  scheduleName: string;
  timezone: string;
  start: string;
  end: string;
  hours: number;
  covered: boolean;
  replacement: { id: string; name: string; loadHours: number } | null;
  alternatives: Array<{ id: string; name: string; loadHours: number; available: boolean }>;
}

export interface PushSubscriptionRow {
  id: string;
  name: string;
  endpointHost: string;
  enabled: boolean;
  createdAt: string;
}

export interface SlackStatus {
  configured: boolean;
  /** Masked, e.g. "xoxb-…1234". */
  token: string | null;
  apiBase: string | null;
  schedules: Array<{ scheduleId: string; scheduleName: string; userGroupId: string; members: string[]; syncedAt: string | null; error: string | null }>;
}

export interface SlackSyncResult {
  scheduleId: string;
  scheduleName: string;
  userGroupId: string;
  members: string[];
  changed: boolean;
  error: string | null;
}

const get = <T>(path: string, query?: Query) => request<T>('GET', path, undefined, query);

export const oc = {
  me: () => get<MyOnCall>('/oncall/me'),
  previewImport: (source: OncallSource, setup: OncallSetup) => request<OncallPreview>('POST', '/oncall/import/preview', { source, setup }),
  applyImport: (source: OncallSource, setup: OncallSetup, token: string) => request<ImportedSetup>('POST', '/oncall/import/apply', { source, setup, token }),

  schedules: () => get<OnCallScheduleSummary[]>('/schedules'),
  schedule: (id: string) => get<OnCallSchedule>(`/schedules/${id}`),
  shifts: (id: string, from: string, to: string) => get<OnCallShifts>(`/schedules/${id}/shifts`, { from, to }),
  updateSchedule: (id: string, body: Partial<ScheduleSettings> & { name?: string; description?: string; timezone?: string; layers?: OcLayerInput[] }) =>
    request<OnCallSchedule>('PATCH', `/schedules/${id}`, body),
  createSchedule: (body: Partial<ScheduleSettings> & { name: string; description?: string; timezone: string; layers?: OcLayerInput[] }) =>
    request<OnCallSchedule>('POST', '/schedules', body),
  createOverride: (
    scheduleId: string,
    body: { type: 'replace' | 'add' | 'remove'; userId: string; replacesUserId?: string | null; startAt: string; endAt: string; note?: string; source?: 'manual' | 'drag' },
  ) => request<{ id: string }>('POST', `/schedules/${scheduleId}/overrides`, body),

  swaps: (query: { scope?: 'mine' | 'all'; scheduleId?: string; status?: string; limit?: number } = {}) => get<SwapView[]>('/oncall/swaps', query),
  candidates: (query: { scheduleId: string; startAt: string; endAt: string; exclude?: string }) => get<Candidate[]>('/oncall/swaps/candidates', query),
  createSwap: (body: SwapInput) => request<SwapView>('POST', '/oncall/swaps', body),
  swapAction: (id: string, action: 'accept' | 'decline' | 'cancel') => request<SwapView>('POST', `/oncall/swaps/${id}/${action}`),

  handoffs: (query: { scope?: 'mine' | 'all'; scheduleId?: string; limit?: number } = {}) => get<HandoffSummary[]>('/oncall/handoffs', query),
  handoff: (id: string) => get<HandoffDetail>(`/oncall/handoffs/${id}`),
  handoffPreview: (scheduleId: string) => get<{ boundaryAt: string; draftId: string | null; report: HandoffReport }>('/oncall/handoffs/preview', { scheduleId }),
  saveDraft: (scheduleId: string, notes: string) => request<{ id: string; boundaryAt: string }>('PUT', '/oncall/handoffs/draft', { scheduleId, notes }),
  markRead: (id: string) => request<{ ok: boolean }>('POST', `/oncall/handoffs/${id}/read`),

  burden: (query: BurdenQuery) => get<BurdenReport>('/oncall/burden', { ...query }),
  burdenCsvUrl: (query: BurdenQuery) => {
    const params = new URLSearchParams({ format: 'csv' });
    for (const [k, v] of Object.entries(query)) if (v) params.set(k, String(v));
    return `/api/v1/oncall/burden?${params.toString()}`;
  },
  coverage: (days = 14) => get<CoverageView>('/oncall/coverage', { days }),

  templates: () => get<{ templates: TemplateInfo[]; regions: Record<string, Array<{ name: string; window: [string, string] }>> }>('/oncall/templates'),
  previewTemplate: (id: TemplateId, params: TemplateParams) => request<TemplatePreview>('POST', '/oncall/templates/preview', { id, params }),

  calendars: () => get<CalendarInfo[]>('/oncall/holidays/calendars'),
  holidays: (calendar: string, from: string, to: string) => get<Holiday[]>('/oncall/holidays', { calendar, from, to }),
  addHoliday: (body: { calendar: string; date: string; name: string }) => request<Holiday>('POST', '/oncall/holidays', body),
  deleteHoliday: (id: string) => request<{ ok: boolean }>('DELETE', `/oncall/holidays/${id}`),

  timeOff: (query: { scope?: 'mine' | 'all'; userId?: string; from?: string; to?: string } = {}) => get<TimeOff[]>('/oncall/time-off', query),
  createTimeOff: (body: { userId?: string; startAt: string; endAt: string; note?: string }) => request<TimeOff>('POST', '/oncall/time-off', body),
  deleteTimeOff: (id: string) => request<{ ok: boolean }>('DELETE', `/oncall/time-off/${id}`),
  proposals: (id: string) => get<{ timeOff: TimeOff; proposals: Proposal[] }>(`/oncall/time-off/${id}/proposals`),
  applyTimeOff: (id: string, body: { mode: 'overrides' | 'requests'; picks?: Array<{ scheduleId: string; start: string; end: string; userId: string }> }) =>
    request<{ timeOff: TimeOff; created: Array<{ kind: 'override' | 'swap'; id: string; scheduleId: string; userId: string }> }>('POST', `/oncall/time-off/${id}/apply`, body),

  pushConfig: () => get<{ publicKey: string; subject: string }>('/oncall/push/config'),
  pushSubscriptions: () => get<PushSubscriptionRow[]>('/oncall/push/subscriptions'),
  subscribePush: (body: { endpoint: string; keys: { p256dh: string; auth: string }; name?: string }) =>
    request<{ id: string; name: string; created: boolean }>('POST', '/oncall/push/subscriptions', body),
  unsubscribePush: (endpoint: string) => request<{ ok: boolean }>('DELETE', '/oncall/push/subscriptions', { endpoint }),
  testPush: (endpoint?: string) =>
    request<{ ok: boolean; results: Array<{ id: string; name: string; ok: boolean; error: string | null }> }>('POST', '/oncall/push/test', endpoint ? { endpoint } : {}),

  slack: () => get<SlackStatus>('/oncall/slack'),
  saveSlack: (body: { botToken?: string | null; apiBase?: string | null }) => request<SlackStatus>('PUT', '/oncall/slack', body),
  syncSlack: (scheduleIds?: string[]) => request<{ results: SlackSyncResult[] }>('POST', '/oncall/slack/sync', scheduleIds ? { scheduleIds } : {}),
};

// ------------------------------------------------------------------ queries

/** Query keys: everything on-call lives under ['oncall-x'] so one invalidation refreshes the area. */
export const OC = 'oncall-x';

export const useMyOnCall = () => useQuery({ queryKey: [OC, 'me'], queryFn: oc.me, refetchInterval: 60_000 });
export const useOcSchedules = () => useQuery({ queryKey: ['schedules'], queryFn: oc.schedules });
export const useOcSchedule = (id: string | undefined) => useQuery({ queryKey: ['schedule', id], queryFn: () => oc.schedule(id!), enabled: Boolean(id) });
export const useOcShifts = (id: string, from: string, to: string) =>
  useQuery({ queryKey: ['schedule', id, 'shifts', from, to], queryFn: () => oc.shifts(id, from, to), placeholderData: keepPreviousData });
export const useSwaps = (query: Parameters<typeof oc.swaps>[0]) =>
  useQuery({ queryKey: [OC, 'swaps', query], queryFn: () => oc.swaps(query), placeholderData: keepPreviousData });
export const useCandidates = (query: { scheduleId: string; startAt: string; endAt: string; exclude?: string } | null) =>
  useQuery({ queryKey: [OC, 'candidates', query], queryFn: () => oc.candidates(query!), enabled: Boolean(query), placeholderData: keepPreviousData });
export const useHandoffs = (query: Parameters<typeof oc.handoffs>[0]) =>
  useQuery({ queryKey: [OC, 'handoffs', query], queryFn: () => oc.handoffs(query), placeholderData: keepPreviousData });
export const useHandoff = (id: string | undefined) => useQuery({ queryKey: [OC, 'handoff', id], queryFn: () => oc.handoff(id!), enabled: Boolean(id) });
export const useHandoffPreview = (scheduleId: string | null) =>
  useQuery({ queryKey: [OC, 'handoff-preview', scheduleId], queryFn: () => oc.handoffPreview(scheduleId!), enabled: Boolean(scheduleId) });
export const useBurden = (query: BurdenQuery) => useQuery({ queryKey: [OC, 'burden', query], queryFn: () => oc.burden(query), placeholderData: keepPreviousData });
export const useCoverage = (days: number) => useQuery({ queryKey: [OC, 'coverage', days], queryFn: () => oc.coverage(days), placeholderData: keepPreviousData });
export const useTemplates = () => useQuery({ queryKey: [OC, 'templates'], queryFn: oc.templates, staleTime: Infinity });
export const useCalendars = () => useQuery({ queryKey: [OC, 'calendars'], queryFn: oc.calendars, staleTime: 5 * 60_000 });
export const useHolidays = (calendar: string | null, from: string, to: string) =>
  useQuery({ queryKey: [OC, 'holidays', calendar, from, to], queryFn: () => oc.holidays(calendar!, from, to), enabled: Boolean(calendar), placeholderData: keepPreviousData });
export const useTimeOff = (query: Parameters<typeof oc.timeOff>[0]) =>
  useQuery({ queryKey: [OC, 'time-off', query], queryFn: () => oc.timeOff(query), placeholderData: keepPreviousData });
export const useProposals = (id: string | null) => useQuery({ queryKey: [OC, 'proposals', id], queryFn: () => oc.proposals(id!), enabled: Boolean(id) });
export const usePushSubscriptions = () => useQuery({ queryKey: [OC, 'push'], queryFn: oc.pushSubscriptions });
export const useSlack = (enabled: boolean) => useQuery({ queryKey: [OC, 'slack'], queryFn: oc.slack, enabled });
