// Mobile RUM and crash reporting types shared by the server and the web UI (no Node-only imports).

export const MOBILE_PLATFORMS = ['ios', 'android', 'react-native', 'flutter', 'kmp', 'unity', 'other'] as const;
export type MobilePlatform = (typeof MOBILE_PLATFORMS)[number];

export const MOBILE_PLATFORM_LABELS: Record<MobilePlatform, string> = {
  ios: 'iOS',
  android: 'Android',
  'react-native': 'React Native',
  flutter: 'Flutter',
  kmp: 'Kotlin Multiplatform',
  unity: 'Unity',
  other: 'Other',
};

/** Crash kinds: fatal crashes plus the freeze signals mobile SDKs report. */
export const CRASH_KINDS = ['crash', 'anr', 'app_hang', 'watchdog'] as const;
export type CrashKind = (typeof CRASH_KINDS)[number];

export const CRASH_KIND_LABELS: Record<CrashKind, string> = {
  crash: 'Crash',
  anr: 'ANR',
  app_hang: 'App hang',
  watchdog: 'Watchdog termination',
};

export const MOBILE_ISSUE_STATUSES = ['open', 'resolved', 'ignored'] as const;
export type MobileIssueStatus = (typeof MOBILE_ISSUE_STATUSES)[number];

export const SYMBOLICATION_STATES = ['full', 'partial', 'missing', 'not_needed'] as const;
export type SymbolicationState = (typeof SYMBOLICATION_STATES)[number];

export const SYMBOL_KINDS = ['sourcemap', 'r8', 'macho', 'elf'] as const;
export type SymbolKind = (typeof SYMBOL_KINDS)[number];

export const SYMBOL_KIND_LABELS: Record<SymbolKind, string> = {
  sourcemap: 'Source map',
  r8: 'R8 / ProGuard mapping',
  macho: 'dSYM (Mach-O)',
  elf: 'ELF symbols (NDK / Flutter)',
};

export const MOBILE_MONITOR_KINDS = ['crash_free_sessions', 'crash_free_users', 'new_issue', 'anr_rate', 'app_start_p90'] as const;
export type MobileMonitorKind = (typeof MOBILE_MONITOR_KINDS)[number];

export const MOBILE_MONITOR_LABELS: Record<MobileMonitorKind, string> = {
  crash_free_sessions: 'Crash-free sessions below',
  crash_free_users: 'Crash-free users below',
  new_issue: 'New crash issue',
  anr_rate: 'ANR / hang rate above',
  app_start_p90: 'Cold start p90 above',
};

export const MOBILE_VERSION_SCOPES = ['each', 'latest', 'all'] as const;
export type MobileVersionScope = (typeof MOBILE_VERSION_SCOPES)[number];

export const VITAL_BREAKDOWNS = ['version', 'device', 'os', 'country'] as const;
export type VitalBreakdown = (typeof VITAL_BREAKDOWNS)[number];

/** Release health thresholds (crash-free sessions, percent). */
export const HEALTH = { healthy: 99.5, degraded: 98, minSessions: 30 } as const;
export type HealthBadge = 'healthy' | 'degraded' | 'failing' | 'insufficient';

export function healthOf(crashFreeSessions: number | null, sessions: number): HealthBadge {
  if (crashFreeSessions === null || sessions < HEALTH.minSessions) return 'insufficient';
  if (crashFreeSessions >= HEALTH.healthy) return 'healthy';
  if (crashFreeSessions >= HEALTH.degraded) return 'degraded';
  return 'failing';
}

/** Crash-free percentage (null when there were no sessions). */
export function crashFreeRate(total: number, crashed: number): number | null {
  if (!(total > 0)) return null;
  return Math.max(0, Math.min(100, 100 * (1 - crashed / total)));
}

/** Compares app versions numerically segment by segment (`4.12.10` > `4.12.9`; build suffixes compare as text). */
export function compareVersions(a: string, b: string): number {
  const pa = String(a).split(/[.+\-_ ]/);
  const pb = String(b).split(/[.+\-_ ]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : NaN;
    const ny = /^\d+$/.test(y) ? Number(y) : NaN;
    if (!Number.isNaN(nx) && !Number.isNaN(ny)) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export interface MobileFrame {
  /** Function or method, symbolicated when symbols were available. */
  function: string | null;
  file: string | null;
  line: number | null;
  column: number | null;
  /** Binary image, library, Java package or JS bundle. */
  module: string | null;
  /** Instruction address (native frames). */
  address?: string | null;
  /** Offset from the image load address (native frames). */
  offset?: number | null;
  inApp: boolean;
  /** Opsvorn resolved this frame from uploaded symbols. */
  symbolicated?: boolean;
  /** Expanded from an inlined call (R8, DWARF). */
  inlined?: boolean;
  /** Source around the line, from the source map's `sourcesContent`. */
  context?: { startLine: number; pre: string[]; line: string; post: string[] } | null;
  raw?: string;
}

export interface MobileThread {
  name: string;
  crashed: boolean;
  state?: string | null;
  frames: MobileFrame[];
}

export interface BinaryImage {
  name: string;
  uuid: string | null;
  arch: string | null;
  loadAddress: string | null;
  maxAddress: string | null;
  isSystem: boolean;
  /** Symbols for this image were found. */
  symbolicated?: boolean;
}

/** Symbols a crash needed but that were not uploaded. */
export interface MissingSymbol {
  kind: SymbolKind;
  /** Image, library or bundle name. */
  name: string | null;
  debugId: string | null;
  arch: string | null;
  version: string | null;
  build: string | null;
}

export interface Breadcrumb {
  ts: string;
  type: 'view' | 'action' | 'resource' | 'error' | 'long_task' | 'log';
  title: string;
  detail: string | null;
  level?: string | null;
}

export interface MobileApp {
  id: string;
  name: string;
  service: string;
  env: string | null;
  platform: MobilePlatform;
  bundleId: string | null;
  clientToken: string;
  ddApplicationIds: string[];
  requireToken: boolean;
  serviceId: string | null;
  createdAt: string;
  lastEventAt: string | null;
  latestVersion: string | null;
  stats: { sessions: number; crashFreeSessions: number | null; crashes: number; openIssues: number };
}

export interface MobileIssue {
  id: string;
  appId: string;
  fingerprint: string;
  kind: CrashKind;
  errorType: string;
  message: string;
  culprit: string | null;
  status: MobileIssueStatus;
  count: number;
  users: number;
  sessions: number;
  firstSeenAt: string;
  lastSeenAt: string;
  firstVersion: string | null;
  lastVersion: string | null;
  resolvedAt: string | null;
  resolvedInVersion: string | null;
  regressedAt: string | null;
  regressedVersion: string | null;
  isNew: boolean;
  symbolication: SymbolicationState;
}

export interface MobileCrash {
  id: string;
  appId: string;
  issueId: string;
  eventId: string | null;
  sessionId: string;
  viewId: string | null;
  viewName: string | null;
  ts: string;
  kind: CrashKind;
  fatal: boolean;
  platform: string;
  errorType: string;
  message: string;
  frames: MobileFrame[];
  threads: MobileThread[];
  binaryImages: BinaryImage[];
  symbolication: SymbolicationState;
  missingSymbols: MissingSymbol[];
  env: string | null;
  version: string | null;
  buildVersion: string | null;
  os: string | null;
  osVersion: string | null;
  deviceModel: string | null;
  deviceBrand: string | null;
  deviceType: string | null;
  arch: string | null;
  country: string | null;
  userId: string | null;
  state: Record<string, unknown>;
  meta: Record<string, unknown>;
  /** The crashed thread's stack trace, symbolicated where symbols were available. */
  stack: string;
  /** The stack trace as the SDK reported it. */
  rawStack: string;
  service: string | null;
  buildId: string | null;
  /** What the user did before the crash (views, actions, requests, errors), oldest first. */
  breadcrumbs: Breadcrumb[];
}

export interface CrashFreeStats {
  sessions: number;
  crashedSessions: number;
  users: number;
  crashedUsers: number;
  crashFreeSessions: number | null;
  crashFreeUsers: number | null;
  anrSessions: number;
  hangSessions: number;
}

export interface MobileRelease {
  version: string;
  firstSeenAt: string;
  lastSeenAt: string;
  builds: string[];
  adoption: number;
  stats: CrashFreeStats;
  health: HealthBadge;
  crashes: number;
  newIssues: number;
  coldStartP50: number | null;
  coldStartP90: number | null;
}

export interface VitalRow {
  key: string;
  sessions: number;
  views: number;
  coldStartP50: number | null;
  coldStartP90: number | null;
  warmStartP50: number | null;
  warmStartP90: number | null;
  frozenFramesPerHour: number | null;
  slowFramesPerHour: number | null;
  refreshRateAvg: number | null;
  cpuTicksPerSec: number | null;
  memoryAvgMb: number | null;
  anrRate: number | null;
  hangRate: number | null;
  crashFreeSessions: number | null;
}

export interface SymbolFile {
  id: string;
  kind: SymbolKind;
  platform: string | null;
  service: string | null;
  version: string | null;
  build: string | null;
  debugId: string | null;
  arch: string | null;
  name: string | null;
  sizeBytes: number;
  storedBytes: number;
  summary: Record<string, unknown>;
  source: string;
  uploadedBy: string | null;
  uploadedAt: string;
}

export interface MobileMonitor {
  id: string;
  appId: string;
  name: string;
  kind: MobileMonitorKind;
  threshold: number;
  minSessions: number;
  windowMinutes: number;
  versionScope: MobileVersionScope;
  severity: string;
  action: 'page' | 'notify';
  serviceId: string | null;
  channelIds: string[];
  enabled: boolean;
  state: 'ok' | 'alert' | 'no_data';
  lastResult: Record<string, unknown> | null;
  lastEvaluatedAt: string | null;
  lastTriggeredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Shape the unified error inbox consumes (see `listMobileCrashEvents`). */
export interface MobileCrashEvent {
  ts: string;
  source: 'mobile';
  service: string;
  app: { id: string; name: string };
  env: string | null;
  version: string | null;
  platform: string;
  errorType: string;
  message: string;
  frames: Array<{ function: string | null; file: string | null; line: number | null; column: number | null; module: string | null; inApp: boolean }>;
  handled: false;
  fatal: boolean;
  kind: CrashKind;
  userId: string | null;
  sessionId: string;
  issueId: string;
  fingerprint: string;
  crashId: string;
  url: string;
}

// ---------------------------------------------------------------------------- query results

export interface MobileSeriesPoint {
  t: number;
  sessions: number;
  crashedSessions: number;
  crashFreeSessions: number | null;
  crashes: number;
  anrs: number;
}

export interface MobileVersionShare {
  version: string;
  sessions: number;
  share: number;
  crashFreeSessions: number | null;
  health: HealthBadge;
}

export interface MobileIssueListItem extends MobileIssue {
  /** Crashes in the requested range. */
  rangeCount: number;
  /** Crashes per bucket across the range (sparkline). */
  trend: number[];
}

export interface MobileOverview {
  app: MobileApp;
  from: string;
  to: string;
  bucketMs: number;
  stats: CrashFreeStats;
  /** The same stats for the preceding range of equal length. */
  previous: CrashFreeStats;
  series: MobileSeriesPoint[];
  topIssues: MobileIssueListItem[];
  versions: MobileVersionShare[];
  vitals: VitalRow;
  symbolication: Record<SymbolicationState, number>;
}

export interface MobileCrashSummary {
  id: string;
  ts: string;
  kind: CrashKind;
  version: string | null;
  buildVersion: string | null;
  os: string | null;
  osVersion: string | null;
  deviceModel: string | null;
  userId: string | null;
  sessionId: string;
  symbolication: SymbolicationState;
}

export interface CountByKey {
  key: string;
  count: number;
}

export interface MobileIssueDetail {
  issue: MobileIssue;
  bucketMs: number;
  trend: Array<{ t: number; count: number }>;
  versions: CountByKey[];
  os: CountByKey[];
  devices: CountByKey[];
  latest: MobileCrash | null;
  crashes: MobileCrashSummary[];
}

export interface MobileVitals {
  by: VitalBreakdown;
  bucketMs: number;
  summary: VitalRow;
  rows: VitalRow[];
  series: Array<{ t: number; coldStartP90: number | null; frozenFramesPerHour: number | null; memoryAvgMb: number | null; anrRate: number | null }>;
}

export interface MobileReleases {
  releases: MobileRelease[];
  adoption: { bucketMs: number; buckets: number[]; series: Array<{ version: string; values: number[] }> };
}

export interface MobileReleaseCompare {
  base: MobileRelease;
  target: MobileRelease;
  issues: Array<{ issue: MobileIssue; baseCount: number; targetCount: number; change: 'new' | 'gone' | 'ongoing' }>;
}

/** Where SDKs and tools send data (Datadog-compatible custom endpoints). */
export interface MobileEndpoints {
  rum: string;
  logs: string;
  traces: string;
  /** datadog-ci / Gradle plugin symbol uploads (DATADOG_SOURCEMAP_INTAKE_URL, DATADOG_DSYM_INTAKE_URL…). */
  symbolIntake: string;
  /** Opsvorn's own upload API (raw body or multipart). */
  symbols: string;
}

export interface MobileAppsResponse {
  apps: MobileApp[];
  baseUrl: string;
  endpoints: MobileEndpoints;
  symbolMaxBytes: number;
}

export interface SymbolUploadResult {
  files: SymbolFile[];
  /** Files that replaced an earlier upload of the same symbols. */
  replaced: number;
  resymbolication: { matched: number; updated: number; regrouped: number; pending: boolean };
}

export interface MobileMonitorEvaluation {
  monitor: MobileMonitor;
  triggered: string[];
  recovered: string[];
}

export function formatPercent(v: number | null | undefined, digits = 2): string {
  return v === null || v === undefined ? '—' : `${v.toFixed(digits)}%`;
}
