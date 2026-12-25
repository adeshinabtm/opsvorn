// Real User Monitoring types and helpers shared by the server and the web UI (no Node-only imports).

export const RUM_EVENT_TYPES = ['view', 'action', 'error', 'resource', 'long_task'] as const;
export type RumEventType = (typeof RUM_EVENT_TYPES)[number];

export const RUM_ERROR_SOURCES = ['source', 'network', 'console', 'custom'] as const;
export type RumErrorSource = (typeof RUM_ERROR_SOURCES)[number];

export const RUM_RESOURCE_KINDS = ['fetch', 'xhr', 'document', 'script', 'css', 'image', 'font', 'media', 'other'] as const;
export type RumResourceKind = (typeof RUM_RESOURCE_KINDS)[number];

export const RUM_DEVICES = ['desktop', 'mobile', 'tablet', 'bot', 'other'] as const;
export type RumDevice = (typeof RUM_DEVICES)[number];

export const RUM_FRUSTRATIONS = ['rage_click', 'error_click'] as const;
export type RumFrustration = (typeof RUM_FRUSTRATIONS)[number];

export const RUM_ISSUE_STATUSES = ['open', 'resolved', 'ignored'] as const;
export type RumIssueStatus = (typeof RUM_ISSUE_STATUSES)[number];

/** Dimensions the performance pages break results down by. */
export const RUM_BREAKDOWNS = ['view', 'browser', 'os', 'device', 'country', 'version', 'env'] as const;
export type RumBreakdown = (typeof RUM_BREAKDOWNS)[number];

export const RUM_LIMITS = {
  /** Events in one intake request. */
  batchEvents: 500,
  /** Intake request body, as sent (usually uncompressed). */
  bodyBytes: 1024 * 1024,
  /** Events older than this (after clock-skew correction) are dropped. */
  maxEventAgeMs: 6 * 3600_000,
  /** Distinct view routes per app used as metric tag values; later routes are tagged "other". */
  viewRoutes: 200,
  /** Distinct resource hosts per app used as metric tag values. */
  resourceHosts: 100,
  /** Events returned for one session timeline. */
  timelineEvents: 2000,
} as const;

/** Sessions are considered active while events keep arriving within this window. */
export const RUM_SESSION_TIMEOUT_MS = 15 * 60_000;
export const RUM_SESSION_MAX_MS = 4 * 3600_000;

// ---------------------------------------------------------------- web vitals

export type VitalKey = 'lcp' | 'inp' | 'cls' | 'fcp' | 'ttfb';
export type VitalRating = 'good' | 'needs_improvement' | 'poor';

export interface VitalDef {
  key: VitalKey;
  label: string;
  title: string;
  /** Upper bound of a good value (inclusive). */
  good: number;
  /** Values above this are poor. */
  poor: number;
  unit: 'ms' | 'score';
  /** Derived distribution metric. */
  metric: string;
  description: string;
}

/** Core Web Vitals and the other page vitals, with Google's thresholds. */
export const VITALS: readonly VitalDef[] = [
  {
    key: 'lcp',
    label: 'LCP',
    title: 'Largest Contentful Paint',
    good: 2500,
    poor: 4000,
    unit: 'ms',
    metric: 'rum.view.lcp',
    description: 'Time until the largest image or text block is painted: perceived load speed.',
  },
  {
    key: 'inp',
    label: 'INP',
    title: 'Interaction to Next Paint',
    good: 200,
    poor: 500,
    unit: 'ms',
    metric: 'rum.view.inp',
    description: 'Delay between the slowest interaction and the next frame: responsiveness.',
  },
  {
    key: 'cls',
    label: 'CLS',
    title: 'Cumulative Layout Shift',
    good: 0.1,
    poor: 0.25,
    unit: 'score',
    metric: 'rum.view.cls',
    description: 'Largest burst of unexpected layout shifts: visual stability.',
  },
  {
    key: 'fcp',
    label: 'FCP',
    title: 'First Contentful Paint',
    good: 1800,
    poor: 3000,
    unit: 'ms',
    metric: 'rum.view.fcp',
    description: 'Time until the first text or image is painted.',
  },
  {
    key: 'ttfb',
    label: 'TTFB',
    title: 'Time to First Byte',
    good: 800,
    poor: 1800,
    unit: 'ms',
    metric: 'rum.view.ttfb',
    description: 'Time until the first byte of the page arrives: server and network latency.',
  },
];

export const VITAL_BY_KEY = Object.fromEntries(VITALS.map((v) => [v.key, v])) as Record<VitalKey, VitalDef>;
export const VITAL_KEYS = VITALS.map((v) => v.key);

export function vitalRating(key: VitalKey, value: number | null | undefined): VitalRating | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const def = VITAL_BY_KEY[key];
  if (value <= def.good) return 'good';
  return value <= def.poor ? 'needs_improvement' : 'poor';
}

/** "1.24 s", "180 ms" or "0.08" (CLS). */
export function formatVital(key: VitalKey, value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (VITAL_BY_KEY[key].unit === 'score') return value < 0.01 && value > 0 ? '<0.01' : value.toFixed(2);
  return formatDuration(value);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1) return `${ms.toFixed(1)} ms`;
  if (ms < 999.5) return `${Math.round(ms)} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(ms < 9_995 ? 2 : 1)} s`;
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  return m < 60 ? `${m}m ${total % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

// ---------------------------------------------------------------- routes

const UUID_SEG = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const HEX_SEG = /^(?=.*\d)[0-9a-f]{8,}$/i;
/** Numbers, and slugs with three or more digits (order-12345, a1b2c3). */
const DIGITS_SEG = /^[-+]?\d+([.,]\d+)?$|\d\D*\d\D*\d/;
/** Long tokens mixing letters and digits: hashes, base64, JWTs. */
const TOKEN_SEG = /^(?=.*\d)(?=.*[a-z])[\w.~+=-]{16,}$/i;
/** User content rather than a route: whitespace, emails, encoded slashes. */
const CONTENT_SEG = /[\s@/\\]/;
/** A file extension, and the parts of a file name kept around an id or hash in it. */
const FILE_EXT = /^[a-z][a-z0-9]{0,4}$/i;
const FILE_WORD = /^[a-z_-]{1,32}$/i;

const isIdSegment = (seg: string) => seg.length > 48 || UUID_SEG.test(seg) || HEX_SEG.test(seg) || DIGITS_SEG.test(seg) || TOKEN_SEG.test(seg) || CONTENT_SEG.test(seg);

/** An id-like segment becomes "?"; a file name keeps its words and extension (`app.3f2a9b1c.css` -> `app.?.css`). */
function maskSegment(seg: string): string {
  const parts = seg.split('.');
  if (parts.length < 2 || parts.length > 5 || seg.length > 120 || CONTENT_SEG.test(seg) || !FILE_EXT.test(parts[parts.length - 1]!)) return '?';
  return parts.map((p, i) => (i === parts.length - 1 || FILE_WORD.test(p) ? p : '?')).join('.');
}

/**
 * Turns a URL path into a low-cardinality route: id-like segments (numbers, uuids, hex, tokens,
 * slugs with three or more digits) become "?", e.g. `/product/123/reviews` -> `/product/?/reviews`,
 * and hashed file names keep their name, e.g. `/assets/vendor.5e8a10c4.js` -> `/assets/vendor.?.js`.
 * Query, hash, empty segments and trailing slashes are dropped.
 */
export function normalizeRoute(input: string): string {
  let path = String(input ?? '');
  const cut = path.search(/[?#]/);
  if (cut >= 0) path = path.slice(0, cut);
  const out: string[] = [];
  for (const raw of path.split('/')) {
    if (!raw) continue;
    if (out.length >= 12) {
      out.push('…');
      break;
    }
    let seg = raw;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      // keep the raw segment
    }
    out.push(isIdSegment(seg) ? maskSegment(seg) : seg);
  }
  const route = `/${out.join('/')}`;
  return route.length > 200 ? `${route.slice(0, 199)}…` : route;
}

// ---------------------------------------------------------------- apps

export interface RumApp {
  id: string;
  name: string;
  service: string;
  env: string;
  /** Public, write-only token embedded in the page. */
  clientToken: string;
  allowedOrigins: string[];
  traceOrigins: string[];
  sessionSampleRate: number;
  lastEventAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Last 24 hours. */
  stats: { sessions: number; views: number; errors: number };
}

export interface RumAppInput {
  name: string;
  service: string;
  env?: string;
  allowedOrigins?: string[];
  traceOrigins?: string[];
  sessionSampleRate?: number;
}

export interface RumAppsResponse {
  apps: RumApp[];
  /** Public URL of this Opsvorn server, for the setup snippet. */
  baseUrl: string;
  sdk: { version: string; url: string; moduleUrl: string; bytes: number };
}

/** The copy-paste setup snippet for an app. */
export function rumSnippet(baseUrl: string, app: Pick<RumApp, 'clientToken' | 'service' | 'env' | 'traceOrigins' | 'sessionSampleRate'>, version = '1.0.0'): string {
  const base = baseUrl.replace(/\/+$/, '');
  const opts = [
    `token: '${app.clientToken}'`,
    `service: '${app.service}'`,
    `env: '${app.env}'`,
    `version: '${version}'`,
    `traceOrigins: [${app.traceOrigins.map((o) => `'${o}'`).join(', ')}]`,
    `sessionSampleRate: ${app.sessionSampleRate}`,
  ];
  return [
    `<script src="${base}/rum/v1/sdk.js"></script>`,
    '<script>',
    '  OpsvornRum.init({',
    ...opts.map((o, i) => `    ${o}${i < opts.length - 1 ? ',' : ''}`),
    '  });',
    '</script>',
  ].join('\n');
}

// ---------------------------------------------------------------- queries

/** Filters accepted by every read endpoint (all optional). */
export interface RumFilters {
  app?: string;
  env?: string;
  version?: string;
  /** Normalized view route. */
  view?: string;
  browser?: string;
  os?: string;
  device?: string;
  country?: string;
  /** Synthetic (Opsvorn browser check) sessions: excluded by default. */
  synthetics?: 'exclude' | 'include' | 'only';
}

export interface RumPercentiles {
  p50: number | null;
  p75: number | null;
  p90: number | null;
  p99: number | null;
  count: number;
}

export interface RumVitalSummary {
  key: VitalKey;
  p75: number | null;
  count: number;
  /** Shares of measured views (0-1). */
  good: number;
  needsImprovement: number;
  poor: number;
}

export interface RumTrendPoint {
  t: number;
  views: number;
  errors: number;
  sessions: number;
  loading: number | null;
  lcp: number | null;
  inp: number | null;
  cls: number | null;
  fcp: number | null;
  ttfb: number | null;
}

export interface RumPerformance {
  vitals: RumVitalSummary[];
  loading: RumPercentiles;
  sessions: number;
  views: number;
  errors: number;
  actions: number;
  frustrations: number;
  /** Share of sessions with at least one error (0-1). */
  errorSessionRate: number;
  step: number;
  trend: RumTrendPoint[];
  slowestViews: RumViewRow[];
}

export interface RumViewRow {
  route: string;
  views: number;
  sessions: number;
  errors: number;
  avgTimeSpent: number | null;
  loading: RumPercentiles;
  vitals: Record<VitalKey, RumVitalSummary>;
}

export interface RumBreakdownRow {
  value: string;
  views: number;
  sessions: number;
  errors: number;
  loadingP75: number | null;
  lcpP75: number | null;
  inpP75: number | null;
  clsP75: number | null;
}

export interface RumFacetValue {
  value: string;
  count: number;
}

export type RumFacets = Record<'env' | 'version' | 'view' | 'browser' | 'os' | 'device' | 'country', RumFacetValue[]>;

export interface RumIssue {
  id: string;
  appId: string;
  appName: string;
  fingerprint: string;
  type: string;
  message: string;
  source: RumErrorSource;
  culprit: string | null;
  status: RumIssueStatus;
  /** All-time occurrences. */
  totalCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  firstVersion: string | null;
  lastVersion: string | null;
  /** Occurrences and distinct sessions within the requested range. */
  count: number;
  sessions: number;
  /** Occurrences per bucket over the requested range. */
  sparkline: number[];
}

export interface RumIssueDetail extends RumIssue {
  sample: Record<string, unknown>;
  step: number;
  occurrences: Array<{ t: number; count: number }>;
  breakdowns: Record<'browser' | 'os' | 'device' | 'version' | 'view', RumFacetValue[]>;
  recent: RumEvent[];
}

export interface RumSession {
  id: string;
  appId: string;
  appName: string;
  startedAt: string;
  lastSeenAt: string;
  durationMs: number;
  active: boolean;
  service: string | null;
  env: string | null;
  version: string | null;
  user: { id: string | null; name: string | null; email: string | null };
  browser: string | null;
  browserVersion: string | null;
  os: string | null;
  osVersion: string | null;
  device: string | null;
  country: string | null;
  synthetic: boolean;
  viewCount: number;
  errorCount: number;
  actionCount: number;
  frustrationCount: number;
  resourceCount: number;
  longTaskCount: number;
  firstUrl: string | null;
  lastUrl: string | null;
}

export interface RumEvent {
  id: number;
  appId: string;
  sessionId: string;
  viewId: string | null;
  type: RumEventType;
  kind: string | null;
  ts: string;
  name: string | null;
  url: string | null;
  host: string | null;
  path: string | null;
  route: string | null;
  durationMs: number | null;
  status: number | null;
  sizeBytes: number | null;
  fingerprint: string | null;
  traceId: string | null;
  frustration: string | null;
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  version: string | null;
  vitals: Partial<Record<VitalKey | 'loading', number>>;
  attributes: Record<string, unknown>;
}

export interface RumSessionList {
  sessions: RumSession[];
  /** Sessions matching the filters. */
  total: number;
}

export interface RumSessionDetail {
  session: RumSession & { context: Record<string, unknown> };
  events: RumEvent[];
  /** More events exist than were returned. */
  truncated: boolean;
  /** Error issue id by fingerprint, for the session's errors. */
  issues: Record<string, string>;
}

/** A browser request that started a backend trace: links an APM trace back to its RUM session. */
export interface RumTraceEvent extends RumEvent {
  appName: string;
}

export interface RumResourceRow {
  host: string;
  /** `GET /api/products/?` for API calls, the normalized path for static assets. */
  name: string;
  kind: string;
  count: number;
  errors: number;
  errorRate: number;
  p50: number | null;
  p75: number | null;
  p95: number | null;
  p99: number | null;
  avgSize: number | null;
  /** Calls that carried a trace id (linked to a backend trace). */
  traced: number;
  sampleTraceId: string | null;
}
