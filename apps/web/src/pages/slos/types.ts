// Shapes of the SLO v2 API (apps/server/src/api/slos.ts). The pre-v2 `Slo` type in lib/types stays
// valid for older consumers (dashboard widgets): these extend it with the v2 fields.
import type {
  CalendarUnit,
  SliSpec,
  SliType,
  SloAlertPolicy,
  SloBudgetPolicy,
  SloCorrection,
  SloFreeze,
  SloReportData,
  SloReportScope,
  SloState,
  SloStatusInfo,
  WindowType,
} from '@shared/slo';
import type { MonitorStatus } from '../../lib/types';

export interface SloItem {
  id: string;
  name: string;
  description: string;
  sliType: SliType;
  sli: SliSpec;
  monitorIds: string[];
  target: number;
  warningTarget: number | null;
  windowType: WindowType;
  windowDays: number;
  calendarUnit: CalendarUnit | null;
  timezone: string;
  groupBy: string[];
  groupLimit: number;
  tags: string[];
  team: string | null;
  serviceId: string | null;
  serviceName?: string | null;
  burnAlert: boolean;
  alertPolicies: SloAlertPolicy[];
  budgetPolicies: SloBudgetPolicy[];
  enabled: boolean;
  pointsThrough: string | null;
  backfilledAt: string | null;
  createdAt: string;
  updatedAt: string;
  status: SloStatusInfo;
  pageBurnRate: number;
  /** List only: a release freeze of this SLO is active. */
  frozen?: boolean;
}

export interface SloPolicyState {
  policyId: string;
  grp: string;
  state: string;
  since: number;
  alertId: number | null;
  incidentId: string | null;
}

export interface SloCorrectionItem extends SloCorrection {
  createdBy: string | null;
  maintenanceWindowTitle?: string | null;
}

export interface SloAlertRef {
  id: number;
  summary: string;
  status: string;
  severity: string;
  createdAt: number;
  resolvedAt: number | null;
  policyId: string | null;
}

export interface SloIncidentRef {
  id: string;
  ref: string;
  title: string;
  severity: string;
  state: string;
  createdAt: number;
  resolvedAt: number | null;
  declaredBySlo: boolean;
}

export interface SloDetailData extends SloItem {
  series: Array<{ day: string; t: number; total: number; up: number; good: number; sli: number | null; windowSli: number | null; budgetRemaining: number | null }>;
  monitors: Array<{ id: string; name: string; status: MonitorStatus }>;
  freezes: SloFreeze[];
  policyStates: SloPolicyState[];
  corrections: SloCorrectionItem[];
  alerts: SloAlertRef[];
  incidents: SloIncidentRef[];
}

export interface HistoryPoint {
  t: number;
  day?: string;
  good: number;
  total: number;
  sli: number | null;
  windowSli: number | null;
  budgetRemaining: number | null;
}

export interface SloHistory {
  from: number;
  to: number;
  bucket: 'hour' | 'day';
  group: string;
  points: HistoryPoint[];
}

export interface SloPreview {
  from: number;
  to: number;
  sli: number | null;
  good: number;
  total: number;
  budgetRemaining: number | null;
  state: SloState;
  series: Array<{ t: number; sli: number | null; good: number; total: number }>;
  groups: Array<{ grp: string; label: string; sli: number | null; good: number; total: number }>;
  warnings: string[];
  sliceMinutes: number | null;
}

/** POST /slos and PUT /slos/:id (PUT merges a partial body onto the SLO). */
export interface SloBody {
  name: string;
  description?: string;
  sliType: SliType;
  sli?: SliSpec;
  monitorIds?: string[];
  target: number;
  warningTarget?: number | null;
  windowType?: WindowType;
  windowDays?: number;
  calendarUnit?: CalendarUnit | null;
  timezone?: string;
  groupBy?: string[];
  groupLimit?: number;
  tags?: string[];
  team?: string | null;
  serviceId?: string | null;
  burnAlert?: boolean;
  alertPolicies?: SloAlertPolicy[];
  budgetPolicies?: SloBudgetPolicy[];
  enabled?: boolean;
}

export interface CorrectionBody {
  description: string;
  category: string;
  kind: 'once' | 'recurring' | 'maintenance';
  startsAt?: string | null;
  endsAt?: string | null;
  cron?: string | null;
  durationMinutes?: number | null;
  timezone: string;
  maintenanceWindowId?: string | null;
}

export interface FreezeItem extends SloFreeze {
  active: boolean;
}

export interface FreezeBody {
  serviceId?: string | null;
  services: string[];
  reason: string;
  durationMinutes?: number | null;
  sloId?: string | null;
}

export interface ImportResponse {
  format: 'openslo' | 'sloth' | 'unknown';
  dryRun: boolean;
  warnings: string[];
  errors: string[];
  slos: Array<{ name: string; action: 'create' | 'update' | 'skip'; id: string | null; error: string | null; warnings: string[] }>;
}

export type ReportSchedule = 'weekly' | 'monthly' | 'quarterly';

export interface ReportRunSummary {
  id: string;
  periodFrom: string;
  periodTo: string;
  createdAt: string;
  summary: SloReportData['summary'];
  label: string;
}

export interface SloReport {
  id: string;
  name: string;
  scope: SloReportScope;
  schedule: ReportSchedule;
  channelIds: string[];
  timezone: string;
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  createdAt: string;
  lastRun?: ReportRunSummary | null;
}

export interface SloReportDetail extends SloReport {
  runs: ReportRunSummary[];
}

export interface ReportRun {
  id: string;
  reportId: string;
  periodFrom: string;
  periodTo: string;
  createdAt: string;
  data: SloReportData;
  reportName?: string;
  reportTimezone?: string;
}

export interface ReportBody {
  name: string;
  scope: SloReportScope;
  schedule: ReportSchedule;
  channelIds: string[];
  timezone: string;
  enabled: boolean;
}
